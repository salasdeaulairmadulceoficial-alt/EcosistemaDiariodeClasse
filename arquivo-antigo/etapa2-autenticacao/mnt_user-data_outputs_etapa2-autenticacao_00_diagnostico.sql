-- ETAPA 2 · PASSO 0 · DIAGNÓSTICO (somente leitura, não altera nada)
-- Mostra onde o e-mail fixo do master está espalhado hoje, para trocar por papel.

-- 1) Funções do schema public com um e-mail escrito no código.
SELECT p.oid::regprocedure AS funcao
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prosrc ~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
ORDER BY 1;

-- 2) Políticas de segurança (RLS) com um e-mail escrito na regra.
SELECT schemaname, tablename, policyname
FROM pg_policies
WHERE schemaname = 'public'
  AND (coalesce(qual, '') ~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    OR coalesce(with_check, '') ~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}')
ORDER BY 1, 2, 3;

-- 3) Funções e políticas que leem o e-mail do token de login (outra forma de checar o master).
SELECT 'funcao' AS tipo, p.oid::regprocedure::text AS nome
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.prosrc ~* 'jwt.*email'
UNION ALL
SELECT 'politica', tablename || '.' || policyname
FROM pg_policies
WHERE schemaname = 'public'
  AND (coalesce(qual, '') ~* 'jwt.*email' OR coalesce(with_check, '') ~* 'jwt.*email')
ORDER BY 1, 2;

-- 4) Quais papéis existem hoje em acessos_delegados e quantos usuários em cada um.
SELECT papel, count(*) AS usuarios
FROM public.acessos_delegados
GROUP BY papel
ORDER BY papel;

-- 5) Usuários de login e professores ligados a um login.
SELECT (SELECT count(*) FROM auth.users)                                        AS usuarios_de_login,
       (SELECT count(*) FROM public.cad_professores WHERE auth_user_id IS NOT NULL) AS professores_com_login;
