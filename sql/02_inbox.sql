-- ETAPA 5 · PASSO 2 · Caixa de entrada: eventos já tratados por cada consumidor
--
-- A entrega do RabbitMQ é "pelo menos uma vez": o mesmo evento pode chegar duas vezes.
-- O consumidor grava (consumidor, id do evento) NA MESMA TRANSAÇÃO do tratamento, então o
-- efeito acontece uma só vez. Se o tratamento falhar, o registro desfaz junto.
--
-- Guarde por mais tempo do que uma fila morta leva para ser reprocessada (padrão: 30 dias).

BEGIN;

CREATE TABLE IF NOT EXISTS public.eventos_processados (
  consumidor    text        NOT NULL,
  evento_id     text        NOT NULL,   -- texto, porque comandos usam chaves como 'compensar:<uuid>'
  processado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumidor, evento_id)
);

CREATE INDEX IF NOT EXISTS eventos_processados_antigos ON public.eventos_processados (processado_em);

ALTER TABLE public.eventos_processados ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.eventos_processados FROM %I', r);
    END IF;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.inbox_limpar(_dias integer DEFAULT 30)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.eventos_processados WHERE processado_em < now() - make_interval(days => _dias);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

REVOKE EXECUTE ON FUNCTION public.inbox_limpar(integer) FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION public.inbox_limpar(integer) FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.inbox_limpar(integer) TO service_role;
  END IF;
END
$$;

COMMIT;
