-- ETAPA 1 · DESFAZER o passo 1 (volta ao estado anterior: funções executáveis por qualquer papel)
-- Use só se alguma tela deixar de funcionar depois do 01_revogar_anonimo.sql.

BEGIN;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS assinatura
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (ARRAY[
        'salvar_sequencia_atomica','estado_sequencia_turma','aplicar_reposicao_cronograma',
        'desfazer_reposicao_cronograma','aceitar_contrato_professor','aceitar_aulas_professor',
        'editar_aceite_master','finalizar_envio_contrato','master_pode_editar_aceite',
        'professor_pode_aceitar','contrato_grupo_turno','estado_itens','normalizar_disciplina_valor'])
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC, anon, authenticated', r.assinatura);
    RAISE NOTICE 'Restaurada: %', r.assinatura;
  END LOOP;
END
$$;

COMMIT;
