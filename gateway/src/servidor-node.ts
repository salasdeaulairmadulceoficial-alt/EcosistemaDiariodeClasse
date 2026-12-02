// Servidor Node independente (para rodar o gateway fora do app, ou para testar localmente).
//   node --experimental-strip-types src/servidor-node.ts
//
// Variáveis de ambiente:
//   SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY   (obrigatórias)
//   SUPABASE_JWT_SECRET                      (só se o projeto usa segredo HS256; senão usa JWKS)
//   STEP_UP_SECRET                           (mesmo valor das funções de servidor da etapa 2)
//   REDIS_URL                                (opcional; rediss://... em produção. Sem ele, tudo fica na memória)
//   IA_SESSAO_CHAVE                          (opcional; 32 bytes em base64. Sem ela, a IA fica DESLIGADA.
//                                             Gere com: openssl rand -base64 32)
//   IA_LIMITE_POR_MIN                        (padrão 60: limite de requisições por sessão da IA)
//   IA_RECURSOS_BLOQUEADOS                   (recursos que a IA não lê. Ausente = financeiro, auditoria e texto
//                                             livre. Vazia = nenhum. Veja src/ia-politica.ts)
//   PORT                                     (padrão 8787)

import { createServer } from "node:http";
import { criarCacheMemoria } from "./cache.ts";
import { criarCacheRedis } from "./cache-redis.ts";
import { criarFonteSupabase } from "./dados-supabase.ts";
import { recursosBloqueadosDoAmbiente } from "./ia-politica.ts";
import { chaveDeBase64, criarArmazemMemoria, criarArmazemRedis, criarServicoSessoesIa } from "./ia-sessoes.ts";
import { criarGateway } from "./gateway.ts";
import { comJwks, comSegredo } from "./jwt.ts";
import { criarLimitador } from "./limite.ts";
import { criarLimitadorRedis } from "./limite-redis.ts";
import { aguardarRedis, criarRedis } from "./redis-cliente.ts";
import { ROTAS_PADRAO } from "./rotas.ts";
import { validarTokenStepUp } from "./step-up.ts";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável de ambiente ausente: ${nome}`);
  return v;
}

/**
 * Recursos de referência, que mudam pouco, cujas leituras podem ser guardadas (validade em segundos).
 * Enquanto o app antigo ainda grava direto no banco, sem passar pelo gateway, o cache não sabe
 * dessas gravações: por isso a validade é curta. NÃO coloque aqui dados de pagamento, notas ou presença.
 */
export const CACHE_LEITURA_PADRAO: Record<string, number> = {
  "/feriados": 120,
  "/catalogo-disciplinas": 120,
  "/periodos-letivos": 120,
  "/padroes-disciplinas": 120,
};

export async function montarGatewayDoAmbiente(prefixo = "/v1") {
  const log = (r: Record<string, unknown>) => console.log(JSON.stringify(r));
  const url = exigir("SUPABASE_URL").replace(/\/$/, "");
  const issuer = `${url}/auth/v1`;
  const segredo = process.env.SUPABASE_JWT_SECRET;

  let cache = criarCacheMemoria();
  let limitador = criarLimitador();
  const limiteIa = Number(process.env.IA_LIMITE_POR_MIN ?? 60);
  let limitadorIa = criarLimitador({ limite: limiteIa });
  let armazemIa = criarArmazemMemoria();
  let encerrar = async () => {};
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    const redis = criarRedis(redisUrl);
    const pronto = await aguardarRedis(redis);
    log({ evento: "redis", situacao: pronto ? "conectado" : "indisponivel na partida; segue com reserva em memória e reconecta sozinho" });
    cache = criarCacheRedis(redis);
    limitador = criarLimitadorRedis(redis, { log });
    limitadorIa = criarLimitadorRedis(redis, { log, limite: limiteIa, prefixo: "diario:ia-" });
    armazemIa = criarArmazemRedis(redis);
    encerrar = async () => {
      await redis.quit().catch(() => {});
    };
  } else {
    log({ evento: "redis", situacao: "REDIS_URL ausente: cache e limite na memória, sem compartilhar entre instâncias" });
  }

  // A IA só liga se houver a chave que cifra o login guardado em cada sessão.
  const chaveIa = process.env.IA_SESSAO_CHAVE;
  const sessoesIa = chaveIa ? criarServicoSessoesIa({ armazem: armazemIa, chave: chaveDeBase64(chaveIa) }) : undefined;
  const bloqueadosIa = recursosBloqueadosDoAmbiente(process.env.IA_RECURSOS_BLOQUEADOS);
  if (sessoesIa) log({ evento: "ia_recursos_bloqueados", recursos: bloqueadosIa });
  log({ evento: "ia", situacao: sessoesIa ? `ligada (limite de ${limiteIa} requisições por minuto por sessão)` : "DESLIGADA: defina IA_SESSAO_CHAVE para ligar" });
  if (sessoesIa && !redisUrl) log({ nivel: "aviso", evento: "ia", situacao: "sessões da IA na memória: somem se o processo reiniciar e não valem entre instâncias" });

  const gateway = criarGateway({
    rotas: ROTAS_PADRAO,
    fonte: criarFonteSupabase({ url, chavePublica: exigir("SUPABASE_PUBLISHABLE_KEY") }),
    verificarJwt: segredo ? comSegredo(segredo, issuer) : comJwks(`${issuer}/.well-known/jwks.json`, issuer),
    limitador,
    ...(sessoesIa ? { sessoesIa, limitadorIa, recursosBloqueadosIa: bloqueadosIa } : {}),
    cache,
    cacheLeitura: CACHE_LEITURA_PADRAO,
    validarStepUp: validarTokenStepUp,
    prefixo,
    log,
  });
  return { gateway, cache, encerrar };
}

if (process.argv[1]?.endsWith("servidor-node.ts")) {
  const { gateway, encerrar } = await montarGatewayDoAmbiente();
  const porta = Number(process.env.PORT ?? 8787);
  const servidor = createServer(async (req, res) => {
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
  });
  servidor.listen(porta, () => console.log(`Gateway em http://localhost:${porta}/v1`));
  const sair = () => servidor.close(() => void encerrar().then(() => process.exit(0)));
  process.on("SIGTERM", sair);
  process.on("SIGINT", sair);
}
