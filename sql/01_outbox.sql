-- ETAPA 5 · PASSO 1 · Caixa de saída (outbox) de eventos
--
-- Problema que resolve: gravar no banco e avisar o RabbitMQ são duas operações. Se o sistema
-- gravar e cair antes de avisar, o evento se perde; se avisar e a gravação falhar, o evento é falso.
-- Solução: o evento é gravado NA MESMA TRANSAÇÃO da mudança. Um processo à parte (o relay)
-- lê a tabela e publica no RabbitMQ.
--
-- Como usar nas funções de negócio, dentro da mesma transação:
--   PERFORM public.emitir_evento('cronograma.sequencia_salva', v_titular, auth.uid(), jsonb_build_object(...));
--
-- Faça cópia de segurança e teste primeiro numa cópia. Para desfazer: 99_desfazer.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.outbox_eventos (
  seq            bigint      GENERATED ALWAYS AS IDENTITY, -- ordem de criação (o relógio tem pouca precisão; a sequência não)
  id             uuid        PRIMARY KEY,                 -- o mesmo id do envelope (chave de idempotência)
  tipo           text        NOT NULL,
  envelope       jsonb       NOT NULL,
  criado_em      timestamptz NOT NULL DEFAULT now(),
  reservado_ate  timestamptz,                             -- um relay trabalha nesta linha até este momento
  tentativas     integer     NOT NULL DEFAULT 0,
  ultimo_erro    text,
  enviado_em     timestamptz,
  parado_em      timestamptz                              -- desistiu: precisa de olho humano
);

CREATE INDEX IF NOT EXISTS outbox_pendentes
  ON public.outbox_eventos (seq)
  WHERE enviado_em IS NULL AND parado_em IS NULL;

ALTER TABLE public.outbox_eventos ENABLE ROW LEVEL SECURITY;  -- sem políticas: ninguém logado enxerga

-- Quem pode o quê: só o dono do banco e a chave de serviço. Ninguém logado forja evento.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.outbox_eventos FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- Grava o evento. Chame de dentro da função de negócio, na mesma transação.
CREATE OR REPLACE FUNCTION public.emitir_evento(_tipo text, _tenant uuid, _ator uuid, _data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid := gen_random_uuid();
BEGIN
  IF _tipo IS NULL OR _tipo !~ '^[a-z]+\.[a-z_]+$' THEN
    RAISE EXCEPTION 'tipo de evento inválido: %', _tipo USING ERRCODE = '22023';
  END IF;
  IF _data IS NULL OR jsonb_typeof(_data) <> 'object' THEN
    RAISE EXCEPTION 'data deve ser um objeto' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.outbox_eventos (id, tipo, envelope)
  VALUES (
    v_id, _tipo,
    jsonb_build_object(
      'id', v_id,
      'type', _tipo,
      'occurred_at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'tenant_id', _tenant,
      'actor_id', _ator,
      'data', _data,
      'version', 1
    )
  );
  RETURN v_id;
END
$$;

-- Reserva um lote para um relay. Dois relays nunca recebem a mesma linha (SKIP LOCKED).
-- Se o relay cair, a reserva vence sozinha e outro assume.
-- ORDEM: segue a sequência de criação. Não é garantida entre transações concorrentes: uma que
-- criou o evento antes mas só fez COMMIT depois pode sair depois de outra. Os consumidores
-- não podem depender de ordem estrita (o contrato diz: pelo menos uma vez, sem ordem garantida).
CREATE OR REPLACE FUNCTION public.outbox_reservar(_limite integer DEFAULT 50, _lease_seg integer DEFAULT 30)
RETURNS TABLE (seq bigint, id uuid, tipo text, envelope jsonb, tentativas integer, criado_em timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE public.outbox_eventos o
     SET reservado_ate = now() + make_interval(secs => _lease_seg)
   WHERE o.id IN (
           SELECT x.id
             FROM public.outbox_eventos x
            WHERE x.enviado_em IS NULL
              AND x.parado_em IS NULL
              AND (x.reservado_ate IS NULL OR x.reservado_ate < now())
            ORDER BY x.seq
            LIMIT _limite
              FOR UPDATE SKIP LOCKED)
  RETURNING o.seq, o.id, o.tipo, o.envelope, o.tentativas, o.criado_em;
$$;

CREATE OR REPLACE FUNCTION public.outbox_confirmar(_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  UPDATE public.outbox_eventos
     SET enviado_em = now(), reservado_ate = NULL
   WHERE id = ANY (_ids) AND enviado_em IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

-- Devolve linhas reservadas sem contar como falha (ex.: o RabbitMQ estava fora do ar).
CREATE OR REPLACE FUNCTION public.outbox_liberar(_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  UPDATE public.outbox_eventos SET reservado_ate = NULL
   WHERE id = ANY (_ids) AND enviado_em IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

-- Registra uma falha: espera crescente (5 s, 10 s, 20 s... até 1 hora) e, ao chegar no máximo
-- de tentativas (ou se for definitiva, como evento fora do contrato), PARA a linha.
CREATE OR REPLACE FUNCTION public.outbox_falhou(
  _id uuid, _erro text, _max integer DEFAULT 10, _definitivo boolean DEFAULT false)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE public.outbox_eventos
     SET tentativas    = tentativas + 1,
         ultimo_erro   = left(_erro, 1000),
         parado_em     = CASE WHEN _definitivo OR tentativas + 1 >= _max THEN now() ELSE NULL END,
         reservado_ate = now() + least(interval '1 hour', make_interval(secs => 5 * power(2, tentativas)))
   WHERE id = _id AND enviado_em IS NULL;
$$;

-- Apaga o que já foi enviado há mais de N dias.
CREATE OR REPLACE FUNCTION public.outbox_limpar(_dias integer DEFAULT 7)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.outbox_eventos
   WHERE enviado_em IS NOT NULL AND enviado_em < now() - make_interval(days => _dias);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

-- Para monitorar: quantos esperam, quantos estão parados e há quanto tempo o mais antigo espera.
CREATE OR REPLACE FUNCTION public.outbox_resumo()
RETURNS TABLE (pendentes bigint, parados bigint, mais_antigo_seg numeric)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*) FILTER (WHERE enviado_em IS NULL AND parado_em IS NULL),
         count(*) FILTER (WHERE parado_em IS NOT NULL AND enviado_em IS NULL),
         extract(epoch FROM now() - min(criado_em) FILTER (WHERE enviado_em IS NULL AND parado_em IS NULL))
    FROM public.outbox_eventos;
$$;

-- Só a chave de serviço executa (e o dono do banco, que roda as funções de negócio).
DO $$
DECLARE
  f text;
  r text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.emitir_evento(text, uuid, uuid, jsonb)',
    'public.outbox_reservar(integer, integer)',
    'public.outbox_confirmar(uuid[])',
    'public.outbox_liberar(uuid[])',
    'public.outbox_falhou(uuid, text, integer, boolean)',
    'public.outbox_limpar(integer)',
    'public.outbox_resumo()'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    END IF;
  END LOOP;
END
$$;

COMMIT;
