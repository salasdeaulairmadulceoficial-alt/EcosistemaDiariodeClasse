-- ETAPA 1 · PASSO 0 · DIAGNÓSTICO (somente leitura, não altera nada)
-- Rode no editor SQL do backend e guarde o resultado antes de aplicar qualquer correção.

-- 1) Funções do schema public que o papel anônimo consegue executar hoje.
--    Esperado: pelo menos as 13 funções do inventário (openapi-atual.yaml).
--    Funções de gatilho (trigger) que apareçam aqui podem ser ignoradas.
SELECT p.oid::regprocedure AS funcao,
       p.prosecdef         AS security_definer
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind = 'f'
  AND has_function_privilege('anon', p.oid, 'EXECUTE')
ORDER BY 1;

-- 2) Funções SECURITY DEFINER sem search_path fixo (risco de desvio de schema).
SELECT p.oid::regprocedure AS funcao
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prosecdef
  AND NOT EXISTS (
        SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
        WHERE c LIKE 'search_path=%')
ORDER BY 1;

-- 3) Colunas reais de cad_professores (conferir contra a lista do passo 02).
SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'cad_professores'
ORDER BY ordinal_position;

-- 4) Quantos professores têm senha gravada em texto na tabela.
SELECT count(*) FILTER (WHERE senha IS NOT NULL AND senha <> '') AS com_senha,
       count(*)                                                  AS total
FROM public.cad_professores;

-- 5) Quem tem permissão de leitura sobre a coluna senha.
SELECT grantee, privilege_type
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND table_name = 'cad_professores'
  AND column_name = 'senha'
ORDER BY 1, 2;
