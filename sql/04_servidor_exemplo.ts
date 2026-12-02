// ETAPA 2 · PASSO 4 · Funções de servidor (MODELO)
//
// Não vi o código do projeto, então este arquivo é um modelo. Adapte:
//   - os imports (middleware de login, cliente com chave de serviço);
//   - o método de validação de entrada da sua versão do TanStack Start
//     (.validator ou .inputValidator);
//   - o formato do contexto (aqui: context.supabase, context.userId, context.claims).
// Siga o padrão das funções que já existem, como listarContasAdministrativas.

import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
// ADAPTAR: caminhos reais do projeto
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { emitirTokenStepUp, validarTokenStepUp } from "./03_token_step_up";

// ---------------------------------------------------------------------------
// 1) Exigir master pelo PAPEL, no lugar do e-mail fixo.
//    Substitui o assertMaster(email) da etapa 1.
// ---------------------------------------------------------------------------
export async function exigirMaster(supabase: {
  rpc: (n: string) => PromiseLike<{ data: unknown; error: unknown }>;
}): Promise<void> {
  const { data, error } = await supabase.rpc("is_master");
  if (error || data !== true) throw new Error("Acesso negado: operação exclusiva do master.");
}

// ---------------------------------------------------------------------------
// 2) GET /auth/me: quem sou eu, papel, titular e módulos.
//    O app passa a usar isto no lugar de ler acessos_delegados direto.
// ---------------------------------------------------------------------------
export const getAuthMe = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase.rpc("auth_me");
    if (error) throw new Error("Sem acesso liberado.");
    return data; // { user_id, email, papel, titular_id, professor_id, modulos }
  });

// ---------------------------------------------------------------------------
// 3) POST /auth/step-up: confere a senha e devolve um token de 5 minutos.
// ---------------------------------------------------------------------------
export const stepUp = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => z.object({ senha: z.string().min(1).max(200) }).parse(d))
  .handler(async ({ data, context }) => {
    await exigirMaster(context.supabase);

    const { data: bloqueado } = await supabaseAdmin.rpc("step_up_bloqueado", {
      _user: context.userId,
    });
    if (bloqueado === true) {
      throw new Error("Muitas tentativas. Aguarde 15 minutos.");
    }

    // Cliente separado, sem guardar sessão, só para conferir a senha.
    const conferidor = createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_PUBLISHABLE_KEY!, // ADAPTAR: nome da variável da chave pública
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { error } = await conferidor.auth.signInWithPassword({
      email: String(context.claims?.email ?? ""),
      password: data.senha,
    });

    await supabaseAdmin.rpc("step_up_registrar", { _user: context.userId, _ok: !error });
    if (error) throw new Error("Senha incorreta.");

    return emitirTokenStepUp(context.userId); // { token, expires_at }
  });

// ---------------------------------------------------------------------------
// 4) Como exigir o step-up numa operação sensível (backup, contas administrativas...).
//    Hoje o token vai junto com a entrada da função. Com o gateway (etapa 3)
//    passa a ir no cabeçalho X-Step-Up-Token.
// ---------------------------------------------------------------------------
//   .validator((d) => z.object({ path: z.string(), stepUpToken: z.string() }).parse(d))
//   .handler(async ({ data, context }) => {
//     await exigirMaster(context.supabase);
//     validarTokenStepUp(data.stepUpToken, context.userId);
//     ...
//   })
//
// Operações que podem exigir step-up JÁ, por serem funções de servidor:
//   createBackupNow, getBackupDownloadUrl, restoreBackupNow,
//   criarContaAdministrativa, removerContaAdministrativa.
//
// Operações feitas direto pelo navegador na Data API (destravar nota, folha, exclusões)
// só passam a exigir step-up quando existir o gateway da etapa 3.
export { validarTokenStepUp };
