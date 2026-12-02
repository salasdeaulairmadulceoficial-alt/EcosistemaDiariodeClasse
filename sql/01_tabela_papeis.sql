-- ETAPA 2 · PASSO 1 · Tabela protegida de papéis, is_master() e auth_me()
--
-- ANTES DE RODAR: troque COLOQUE_AQUI_O_EMAIL_DO_MASTER pelo e-mail do master (uma vez só, na linha do INSERT).
-- Se o e-mail não existir, a transação inteira é desfeita.
-- Faça cópia de segurança e teste primeiro em uma cópia do sistema.
-- Para desfazer: 99_desfazer.sql

BEGIN;

-- 1) Tabela de papéis. Só o master fica aqui; os delegados continuam em acessos_delegados.
CREATE TABLE IF NOT EXISTS public.user_roles (
  user_id    uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  papel      text NOT NULL CHECK (papel = 'master'),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_roles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.user_roles TO authenticated;

DROP POLICY IF EXISTS user_roles_ler_proprio ON public.user_roles;
CREATE POLICY user_roles_ler_proprio ON public.user_roles
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
-- Não há política de INSERT, UPDATE nem DELETE: ninguém logado consegue se promover a master.
-- Só o dono do banco (editor SQL) ou a chave de serviço escrevem nesta tabela.

-- 2) Quem é master? Sem argumento, para ninguém conseguir perguntar sobre outro usuário.
CREATE OR REPLACE FUNCTION public.is_master()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = auth.uid() AND papel = 'master'
  );
$$;

REVOKE EXECUTE ON FUNCTION public.is_master() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.is_master() TO authenticated;

-- 3) Cadastra o master atual. TROQUE O E-MAIL.
DO $$
DECLARE
  inseridos int;
BEGIN
  INSERT INTO public.user_roles (user_id, papel)
  SELECT id, 'master'
  FROM auth.users
  WHERE lower(email) = lower('COLOQUE_AQUI_O_EMAIL_DO_MASTER')
  ON CONFLICT (user_id) DO NOTHING;

  GET DIAGNOSTICS inseridos = ROW_COUNT;

  IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE papel = 'master') THEN
    RAISE EXCEPTION 'Nenhum master cadastrado: confira o e-mail na linha do INSERT.';
  END IF;
END
$$;

-- 4) Contexto do usuário logado: é o que GET /auth/me devolve no contrato v1.
CREATE OR REPLACE FUNCTION public.auth_me()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  uid        uuid := auth.uid();
  v_email    text;
  v_papel    text;
  v_titular  uuid;
  v_prof     uuid;
  v_modulos  text[];
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'não autenticado' USING ERRCODE = '28000';
  END IF;

  SELECT u.email INTO v_email FROM auth.users u WHERE u.id = uid;

  IF public.is_master() THEN
    v_papel   := 'master';
    v_titular := uid;
  ELSE
    -- Se o usuário tiver mais de um papel, vale o mais amplo.
    SELECT CASE d.papel WHEN 'notas_presenca' THEN 'delegado' ELSE d.papel END,
           d.titular_id
      INTO v_papel, v_titular
    FROM public.acessos_delegados d
    WHERE d.delegado_id = uid
    ORDER BY CASE d.papel WHEN 'administrativo' THEN 1 WHEN 'professor' THEN 2 ELSE 3 END,
             d.created_at
    LIMIT 1;

    IF v_papel IS NULL THEN
      RAISE EXCEPTION 'sem acesso liberado' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT p.id INTO v_prof FROM public.cad_professores p WHERE p.auth_user_id = uid LIMIT 1;

  -- AJUSTE os nomes dos módulos aos que a tela usa hoje.
  v_modulos := CASE v_papel
    WHEN 'master'         THEN ARRAY['*']
    WHEN 'administrativo' THEN ARRAY['Notas','Professores','Estudantes','Disciplinas e Contratos',
                                     'Envio de E-mails','Diplomas','Visualizar Cronograma']
    ELSE                       ARRAY['Notas','Presença']
  END;

  RETURN jsonb_build_object(
    'user_id',      uid,
    'email',        v_email,
    'papel',        v_papel,
    'titular_id',   v_titular,
    'professor_id', v_prof,
    'modulos',      to_jsonb(v_modulos)
  );
END
$$;

REVOKE EXECUTE ON FUNCTION public.auth_me() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.auth_me() TO authenticated;

COMMIT;

-- PRÓXIMO PASSO (manual): trocar as checagens por e-mail pelo papel.
-- Use a lista do 00_diagnostico.sql. Em cada função ou política que compara o e-mail do master:
--   antes:  (auth.jwt() ->> 'email') = 'master@exemplo.com'
--   depois: public.is_master()
-- Faça uma por vez, com CREATE OR REPLACE, e teste a tela correspondente.
