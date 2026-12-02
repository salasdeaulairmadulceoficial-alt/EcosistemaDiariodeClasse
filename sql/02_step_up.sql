-- ETAPA 2 · PASSO 2 · Controle de tentativas do step-up (5 tentativas a cada 15 minutos)
-- Rode depois do 01_tabela_papeis.sql.
--
-- IMPORTANTE: estas duas funções só podem ser chamadas pelo SERVIDOR, com a chave de serviço.
-- Se o usuário logado pudesse chamá-las, quem roubasse uma sessão zeraria o contador
-- e testaria senhas à vontade.

BEGIN;

CREATE TABLE IF NOT EXISTS public.step_up_tentativas (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  ok         boolean     NOT NULL,
  tentou_em  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS step_up_tentativas_user_tempo
  ON public.step_up_tentativas (user_id, tentou_em DESC);

ALTER TABLE public.step_up_tentativas ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.step_up_tentativas FROM PUBLIC, anon, authenticated;

-- Está bloqueado? (5 ou mais falhas nos últimos 15 minutos)
CREATE OR REPLACE FUNCTION public.step_up_bloqueado(_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*) >= 5
  FROM public.step_up_tentativas
  WHERE user_id = _user
    AND ok = false
    AND tentou_em > now() - interval '15 minutes';
$$;

-- Registra o resultado de uma tentativa e grava na trilha de auditoria.
CREATE OR REPLACE FUNCTION public.step_up_registrar(_user uuid, _ok boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user AND papel = 'master') THEN
    RAISE EXCEPTION 'apenas o master usa o step-up' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.step_up_tentativas (user_id, ok) VALUES (_user, _ok);

  -- Limpeza: some o que tem mais de um dia. Acertar a senha zera as falhas anteriores.
  DELETE FROM public.step_up_tentativas WHERE tentou_em < now() - interval '1 day';
  IF _ok THEN
    DELETE FROM public.step_up_tentativas WHERE user_id = _user AND ok = false;
  END IF;

  SELECT u.email INTO v_email FROM auth.users u WHERE u.id = _user;

  -- A falha na auditoria não pode travar o step-up, mas deixa aviso no log do banco.
  BEGIN
    INSERT INTO public.audit_trail (user_id, usuario_responsavel, acao, tabela_afetada, valor_novo)
    VALUES (_user, coalesce(v_email, ''),
            CASE WHEN _ok THEN 'STEP_UP_OK' ELSE 'STEP_UP_FALHA' END,
            'auth',
            jsonb_build_object('ok', _ok));
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'auditoria do step-up não gravada: %', SQLERRM;
  END;
END
$$;

-- Só a chave de serviço executa.
REVOKE EXECUTE ON FUNCTION public.step_up_bloqueado(uuid)        FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.step_up_registrar(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.step_up_bloqueado(uuid)        TO service_role;
GRANT  EXECUTE ON FUNCTION public.step_up_registrar(uuid, boolean) TO service_role;

COMMIT;
