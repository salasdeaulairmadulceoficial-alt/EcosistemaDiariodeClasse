-- ETAPA 2 · DESFAZER os passos 1 e 2
--
-- ATENÇÃO: só use antes de trocar as checagens por e-mail pela função is_master().
-- Se alguma função ou política já usa is_master(), apagá-la quebra essa função ou política.
-- Nesse caso, volte primeiro a checagem antiga nelas.

BEGIN;

DROP FUNCTION IF EXISTS public.step_up_registrar(uuid, boolean);
DROP FUNCTION IF EXISTS public.step_up_bloqueado(uuid);
DROP TABLE    IF EXISTS public.step_up_tentativas;

DROP FUNCTION IF EXISTS public.auth_me();
DROP FUNCTION IF EXISTS public.is_master();
DROP TABLE    IF EXISTS public.user_roles;

COMMIT;
