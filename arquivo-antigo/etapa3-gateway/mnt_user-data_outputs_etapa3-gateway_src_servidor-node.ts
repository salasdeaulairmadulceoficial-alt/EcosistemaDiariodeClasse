// Servidor Node independente (para rodar o gateway fora do app, ou para testar localmente).
//   node --experimental-strip-types src/servidor-node.ts
//
// Variáveis de ambiente:
//   SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY   (obrigatórias)
//   SUPABASE_JWT_SECRET                      (só se o projeto usa segredo HS256; senão usa JWKS)
//   STEP_UP_SECRET                           (mesmo valor das funções de servidor da etapa 2)
//   PORT                                     (padrão 8787)

import { createServer } from "node:http";
import { criarFonteSupabase } from "./dados-supabase.ts";
import { criarGateway } from "./gateway.ts";
import { comJwks, comSegredo } from "./jwt.ts";
import { criarLimitador } from "./limite.ts";
import { ROTAS_PADRAO } from "./rotas.ts";
import { validarTokenStepUp } from "./step-up.ts";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável de ambiente ausente: ${nome}`);
  return v;
}

export function montarGatewayDoAmbiente(prefixo = "/v1") {
  const url = exigir("SUPABASE_URL").replace(/\/$/, "");
  const issuer = `${url}/auth/v1`;
  const segredo = process.env.SUPABASE_JWT_SECRET;
  return criarGateway({
    rotas: ROTAS_PADRAO,
    fonte: criarFonteSupabase({ url, chavePublica: exigir("SUPABASE_PUBLISHABLE_KEY") }),
    verificarJwt: segredo ? comSegredo(segredo, issuer) : comJwks(`${issuer}/.well-known/jwks.json`, issuer),
    limitador: criarLimitador(),
    validarStepUp: validarTokenStepUp,
    prefixo,
    log: (r) => console.log(JSON.stringify(r)),
  });
}

if (process.argv[1]?.endsWith("servidor-node.ts")) {
  const gateway = montarGatewayDoAmbiente();
  const porta = Number(process.env.PORT ?? 8787);
  createServer(async (req, res) => {
    const partes: Buffer[] = [];
    for await (const p of req) partes.push(p as Buffer);
    const corpo = Buffer.concat(partes);
    const cabecalhos = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) cabecalhos.set(k, Array.isArray(v) ? v.join(", ") : v);
    const r = await gateway(
      new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
        method: req.method,
        headers: cabecalhos,
        ...(corpo.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? { body: corpo } : {}),
      }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  }).listen(porta, () => console.log(`Gateway em http://localhost:${porta}/v1`));
}
