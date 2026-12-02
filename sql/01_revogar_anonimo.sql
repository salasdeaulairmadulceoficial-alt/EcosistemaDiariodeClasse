-- ETAPA 1 · PASSO 1 · Tirar do anônimo a execução das 13 funções do banco
-- Faça cópia de segurança e teste em ambiente de teste ANTES de rodar em produção.
-- Tudo roda numa transação: se a conferência final falhar, nada é aplicado.
-- Para desfazer: 01_desfazer.sql

BEGIN;

DO $$
DECLARE
  r record;
  nomes text[] := ARRAY[
    'salvar_sequencia_atomica',
    'estado_sequencia_turma',
    'aplicar_reposicao_cronograma',
    'desfazer_reposicao_cronograma',
    'aceitar_contrato_professor',
    'aceitar_aulas_professor',
    'editar_aceite_master',
    'finalizar_envio_contrato',
    'master_pode_editar_aceite',
    'professor_pode_aceitar',
    'contrato_grupo_turno',
    'estado_itens',
    'normalizar_disciplina_valor'
  ];
BEGIN
  -- Percorre todas as versões (sobrecargas) de cada nome, sem depender dos tipos dos argumentos.
  FOR r IN
    SELECT p.oid::regprocedure AS assinatura
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (nomes)
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', r.assinatura);
    EXECUTE format('GRANT  EXECUTE ON FUNCTION %s TO authenticated', r.assinatura);
    RAISE NOTICE 'Ajustada: %', r.assinatura;
  END LOOP;
END
$$;

-- Conferência: se alguma ainda estiver executável por anônimo, aborta tudo.
DO $$
DECLARE
  restantes int;
BEGIN
  SELECT count(*) INTO restantes
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = ANY (ARRAY[
      'salvar_sequencia_atomica','estado_sequencia_turma','aplicar_reposicao_cronograma',
      'desfazer_reposicao_cronograma','aceitar_contrato_professor','aceitar_aulas_professor',
      'editar_aceite_master','finalizar_envio_contrato','master_pode_editar_aceite',
      'professor_pode_aceitar','contrato_grupo_turno','estado_itens','normalizar_disciplina_valor'])
    AND has_function_privilege('anon', p.oid, 'EXECUTE');

  IF restantes > 0 THEN
    RAISE EXCEPTION 'Ainda há % função(ões) executável(is) por anônimo; nada foi aplicado.', restantes;
  END IF;
END
$$;

COMMIT;

-- REGRA PARA FUNÇÕES FUTURAS: toda função nova no schema public nasce executável por PUBLIC.
-- Depois de criar, rode:
--   REVOKE EXECUTE ON FUNCTION public.nome(args) FROM PUBLIC, anon;
--   GRANT  EXECUTE ON FUNCTION public.nome(args) TO authenticated;
