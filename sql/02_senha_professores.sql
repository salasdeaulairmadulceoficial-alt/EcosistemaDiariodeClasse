-- ETAPA 1 · PASSO 2 · Campo senha de professores
-- Hoje a coluna cad_professores.senha pode ser lida por quem tem acesso à tabela, inclusive delegados.
-- O contrato v1 não tem esse campo.
--
-- ATENÇÃO: a PARTE B pode quebrar telas que fazem SELECT * em cad_professores.
-- Rode a PARTE A, ajuste o app para usar a visão e só então rode a PARTE B.
-- Confira antes, com o 00_diagnostico.sql, se as colunas abaixo batem com as reais.

------------------------------------------------------------------
-- PARTE A · visão sem a coluna senha (não quebra nada)
------------------------------------------------------------------
-- security_invoker faz a visão respeitar as regras de linha (RLS) de quem consulta. Exige PostgreSQL 15 ou superior.
CREATE OR REPLACE VIEW public.cad_professores_seguro
WITH (security_invoker = true) AS
SELECT id, user_id, nome, email, telefone, valor_hora, especialidade, status,
       created_at, updated_at, rg, cpf, data_nascimento, endereco, telefone2,
       formacao, indicacao, funcao, experiencia, coren, disciplinas_lecionar,
       turnos_disponiveis, auth_user_id
FROM public.cad_professores;

GRANT SELECT ON public.cad_professores_seguro TO authenticated;

------------------------------------------------------------------
-- PARTE B · retirar a leitura da coluna senha (pode quebrar o app)
-- Só rode depois de o app ler professores pela visão ou listando as colunas.
------------------------------------------------------------------
-- BEGIN;
-- REVOKE SELECT ON public.cad_professores FROM anon, authenticated;
-- GRANT SELECT (id, user_id, nome, email, telefone, valor_hora, especialidade, status,
--               created_at, updated_at, rg, cpf, data_nascimento, endereco, telefone2,
--               formacao, indicacao, funcao, experiencia, coren, disciplinas_lecionar,
--               turnos_disponiveis, auth_user_id)
--   ON public.cad_professores TO authenticated;
-- COMMIT;
--
-- Depois disso, SELECT * e INSERT ... RETURNING * em cad_professores passam a falhar
-- com "permission denied". Funções de servidor com chave de serviço não são afetadas.

------------------------------------------------------------------
-- DESFAZER a PARTE B
------------------------------------------------------------------
-- GRANT SELECT ON public.cad_professores TO authenticated;

------------------------------------------------------------------
-- PRÓXIMO PASSO (depois): parar de guardar a senha em texto.
-- Zerar a coluna só depois de confirmar que nenhuma função (como enviarAcessoProfessor)
-- ainda precisa lê-la para mandar o acesso ao professor.
------------------------------------------------------------------
