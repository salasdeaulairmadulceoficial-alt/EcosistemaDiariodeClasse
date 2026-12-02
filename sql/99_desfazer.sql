-- ETAPA 5 · DESFAZER os passos 1 e 2.
-- ATENÇÃO: apaga a caixa de saída e a de entrada, inclusive eventos ainda não enviados.
-- Confira com  SELECT * FROM public.outbox_resumo();  antes de rodar.

BEGIN;
DROP FUNCTION IF EXISTS public.inbox_limpar(integer);
DROP TABLE    IF EXISTS public.eventos_processados;

DROP FUNCTION IF EXISTS public.outbox_resumo();
DROP FUNCTION IF EXISTS public.outbox_limpar(integer);
DROP FUNCTION IF EXISTS public.outbox_falhou(uuid, text, integer, boolean);
DROP FUNCTION IF EXISTS public.outbox_liberar(uuid[]);
DROP FUNCTION IF EXISTS public.outbox_confirmar(uuid[]);
DROP FUNCTION IF EXISTS public.outbox_reservar(integer, integer);
DROP FUNCTION IF EXISTS public.emitir_evento(text, uuid, uuid, jsonb);
DROP TABLE    IF EXISTS public.outbox_eventos;
COMMIT;
