// Servidor Node independente (para rodar o gateway fora do app, ou para testar localmente).
// node --experimental-strip-types src/servidor-node.ts
//
// Variáveis de ambiente:
//   SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY   (obrigatórias)
//   SUPABASE_JWT_SECRET   (só se o projeto usa segredo HS256; senão usa JWKS)
//   STEP_UP_SECRET        (mesmo valor das funções de servidor da etapa 2; mínimo de 32 caracteres)
//   REDIS_URL             (opcional; rediss://... em produção. Sem ele, tudo fica na memória)
//   REDIS_OBRIGATORIO     (true = o servidor se recusa a subir sem REDIS_URL quando a IA está ligada)
//   IA_SESSAO_CHAVE       (opcional; 32 bytes em base64. Sem ela, a IA fica DESLIGADA.
//                          Gere com: openssl rand -base64 32)
//   IA_LIMITE_POR_MIN     (padrão 60: limite de requisições por sessão da IA)
//   IA_RECURSOS_BLOQUEADOS (recursos que a IA não lê.
//                          Ausente OU vazia = padrão seguro (financeiro, auditoria e texto livre).
//                          Para liberar tudo, escreva exatamente: nenhum.  Veja src/ia-politica.ts)
//   MAX_CORPO_BYTES       (padrão 65536: corpo maior que isso recebe 413)
//   KEEP_ALIVE_MS         (padrão 65000: precisa ser MAIOR que o tempo ocioso do balanceador da hospedagem)
//   PORT (padrão 8787)
//
// Endpoints de saúde (sem login, fora do /v1):
//   GET /healthz  -> 200 enquanto o processo responde. NÃO consulta Redis nem banco, de propósito:
//                    reiniciar o container porque o Redis caiu só pioraria (o gateway já degrada sozinho).
//   GET /readyz   -> 200 com o estado do Redis ("ok", "degradado" ou "nao_configurado");
//                    503 só quando o servidor está encerrando.

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { criarCacheMemoria } from "./cache.ts";
import { criarCacheRedis } from "./cache-redis.ts";
import { criarFonteSupabase } from "./dados-supabase.ts";
import { agenteDoAmbiente, comAgente } from "./agente-http.ts";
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
 * Confere TODAS as variáveis obrigatórias de uma vez (o exigir() para na primeira).
 * Só roda ao iniciar o servidor de verdade, não ao montar o gateway nos testes.
 */
export function validarAmbiente(env: NodeJS.ProcessEnv = process.env): { faltando: string[]; avisos: string[] } {
  const obrigatorias = ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "STEP_UP_SECRET"];
  const faltando = obrigatorias.filter((n) => !env[n]);
  const avisos: string[] = [];
  const stepUp = env.STEP_UP_SECRET;
  if (stepUp && stepUp.length < 32) {
    avisos.push("STEP_UP_SECRET tem menos de 32 caracteres: gere outro (openssl rand -hex 32).");
  }
  if (env.IA_SESSAO_CHAVE && !env.REDIS_URL) {
    if (env.REDIS_OBRIGATORIO === "true") {
      faltando.push("REDIS_URL (REDIS_OBRIGATORIO=true)");
    } else {
      avisos.push(
        "A IA está ligada sem REDIS_URL: as sessões somem a cada reinício e não valem entre instâncias. " +
          "Defina REDIS_OBRIGATORIO=true para recusar a partida nesse caso.",
      );
    }
  }
  if (env.IA_RECURSOS_BLOQUEADOS !== undefined && env.IA_RECURSOS_BLOQUEADOS.trim() === "") {
    avisos.push("IA_RECURSOS_BLOQUEADOS vazia agora usa o padrão seguro. Para liberar tudo, escreva: nenhum.");
  }
  return { faltando, avisos };
}

/**
 * Lê IA_RECURSOS_BLOQUEADOS sem o risco de "vazio = libera tudo".
 *   ausente ou vazia -> undefined (padrão seguro)
 *   "nenhum"         -> "" (libera tudo, de propósito)
 *   outro valor      -> o próprio valor
 */
export function lerRecursosBloqueados(valor: string | undefined): string | undefined {
  if (valor === undefined || valor.trim() === "") return undefined;
  if (valor.trim().toLowerCase() === "nenhum") return "";
  return valor;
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
  log({ evento: "jwt", issuer_esperado: issuer, verificacao: segredo ? "segredo HS256 (SUPABASE_JWT_SECRET)" : "chaves públicas (JWKS)" });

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
  const bloqueadosIa = recursosBloqueadosDoAmbiente(lerRecursosBloqueados(process.env.IA_RECURSOS_BLOQUEADOS));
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

interface OpcoesServidor {
  gateway: (req: Request) => Promise<Response>;
  /** Consulta rápida ao cache, só para o /readyz. Pode falhar ou demorar sem derrubar nada. */
  pingCache?: () => Promise<unknown>;
  redisConfigurado: boolean;
  maxCorpoBytes?: number;
  keepAliveMs?: number;
  log?: (r: Record<string, unknown>) => void;
}

function enviarJson(res: ServerResponse, status: number, tipo: string, corpo: unknown, extra: Record<string, string> = {}, semCorpo = false): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": tipo, "Cache-Control": "no-store", ...extra });
  if (semCorpo) res.end();
  else res.end(JSON.stringify(corpo));
}

function problema(res: ServerResponse, status: number, code: string, titulo: string, extra: Record<string, string> = {}): void {
  enviarJson(res, status, "application/problem+json; charset=utf-8", { type: "about:blank", title: titulo, status, code }, extra);
}

/**
 * Monta a URL do mesmo jeito de antes (http://host + req.url), sem reinterpretar o caminho.
 * Um Host inválido cai em "localhost" em vez de lançar erro; se ainda assim não der, lança TypeError.
 */
function montarUrl(req: IncomingMessage): string {
  const caminho = req.url ?? "/";
  for (const host of [req.headers.host ?? "localhost", "localhost"]) {
    try {
      return new URL(`http://${host}${caminho}`).toString();
    } catch {
      /* tenta o próximo */
    }
  }
  throw new TypeError("URL inválida");
}

/**
 * Lê o corpo com teto de tamanho. Devolve null quando a resposta já foi enviada
 * (413 por tamanho, ou cliente que desistiu no meio). A conexão só é derrubada
 * depois que a resposta 413 terminou de sair.
 */
function lerCorpo(req: IncomingMessage, res: ServerResponse, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const partes: Buffer[] = [];
    let total = 0;
    let recusado = false;

    const recusar = (): void => {
      if (recusado) return;
      recusado = true;
      partes.length = 0;
      problema(res, 413, "CORPO_GRANDE_DEMAIS", "Corpo da requisição grande demais.", { Connection: "close" });
      res.once("finish", () => req.destroy());
      resolve(null);
    };

    const declarado = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declarado) && declarado > max) {
      recusar();
      return;
    }
    req.on("data", (pedaco: Buffer) => {
      if (recusado) return;
      total += pedaco.length;
      if (total > max) {
        recusar();
        return;
      }
      partes.push(pedaco);
    });
    req.on("end", () => {
      if (!recusado) resolve(Buffer.concat(partes));
    });
    req.on("error", (e) => {
      if (!recusado) reject(e);
    });
    req.on("close", () => {
      // Cliente que desistiu antes de terminar de enviar: não há a quem responder.
      if (!recusado) resolve(req.complete ? Buffer.concat(partes) : null);
    });
  });
}

export function criarServidorHttp(op: OpcoesServidor): { servidor: Server; encerrar: () => Promise<void> } {
  const max = op.maxCorpoBytes ?? 65_536;
  const keepAlive = op.keepAliveMs ?? 65_000;
  const log = op.log ?? ((r: Record<string, unknown>) => console.log(JSON.stringify(r)));
  const inicio = Date.now();
  let encerrando = false;

  async function responderSaude(req: IncomingMessage, res: ServerResponse, caminho: string): Promise<void> {
    const semCorpo = req.method === "HEAD";
    const tipo = "application/json; charset=utf-8";
    if (caminho === "/healthz") {
      enviarJson(res, 200, tipo, { status: "ok", uptime_s: Math.round((Date.now() - inicio) / 1000) }, {}, semCorpo);
      return;
    }
    let redis: "ok" | "degradado" | "nao_configurado" = "nao_configurado";
    if (op.redisConfigurado && op.pingCache) {
      try {
        await Promise.race([
          op.pingCache(),
          new Promise((_, rejeitar) => setTimeout(() => rejeitar(new Error("tempo esgotado")), 250).unref()),
        ]);
        redis = "ok";
      } catch {
        redis = "degradado";
      }
    }
    enviarJson(res, encerrando ? 503 : 200, tipo, { status: encerrando ? "encerrando" : "ok", redis }, {}, semCorpo);
  }

  async function tratar(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const caminho = (req.url ?? "/").split("?")[0] ?? "/";

      // Saúde: antes do gateway, sem login, e o /healthz sem Redis.
      if ((req.method === "GET" || req.method === "HEAD") && (caminho === "/healthz" || caminho === "/readyz")) {
        await responderSaude(req, res, caminho);
        return;
      }

      const corpo = await lerCorpo(req, res, max);
      if (corpo === null) return;

      let pedido: Request;
      try {
        const cabecalhos = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) cabecalhos.set(k, Array.isArray(v) ? v.join(", ") : v);
        pedido = new Request(montarUrl(req), {
          method: req.method,
          headers: cabecalhos,
          ...(corpo.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? { body: new Uint8Array(corpo) } : {}),
        });
      } catch {
        problema(res, 400, "REQUISICAO_INVALIDA", "Não foi possível ler a requisição.");
        return;
      }

      const r = await op.gateway(pedido);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      // Detalhes só no log; quem chama recebe uma resposta genérica. O processo continua de pé.
      log({ nivel: "erro", evento: "servidor_http", erro: e instanceof Error ? e.message : String(e) });
      problema(res, 500, "ERRO_INTERNO", "Erro interno.");
    }
  }

  const servidor = createServer(
    // headersTimeout precisa ser maior que keepAliveTimeout; requestTimeout, maior que headersTimeout.
    { keepAliveTimeout: keepAlive, headersTimeout: keepAlive + 1_000, requestTimeout: 120_000 },
    (req, res) => {
      void tratar(req, res);
    },
  );

  const encerrar = (): Promise<void> =>
    new Promise((resolve) => {
      encerrando = true;
      // Se alguma conexão não largar, a hospedagem mataria o processo à força: sai antes, de forma limpa.
      setTimeout(() => resolve(), 10_000).unref();
      servidor.close(() => resolve());
      servidor.closeIdleConnections();
    });

  return { servidor, encerrar };
}

if (process.argv[1]?.endsWith("servidor-node.ts")) {
  const { faltando, avisos } = validarAmbiente();
  for (const a of avisos) console.log(JSON.stringify({ nivel: "aviso", evento: "ambiente", situacao: a }));
  if (faltando.length > 0) {
    console.error(JSON.stringify({ nivel: "erro", evento: "ambiente", situacao: `Faltam variáveis de ambiente: ${faltando.join(", ")}` }));
    process.exit(1);
  }

  const { gateway: gatewayBase, cache, encerrar: encerrarRedis } = await montarGatewayDoAmbiente();
  // Agente da "Minha IA" (Nemotron). Sem NVIDIA_API_KEY fica desligado; o resto do gateway não muda.
  const agente = agenteDoAmbiente(process.env);
  console.log(JSON.stringify({ evento: "agente", situacao: agente ? `ligado (modelo ${agente.modelo})` : "DESLIGADO: defina NVIDIA_API_KEY para ligar" }));
  const gateway = comAgente({
    gateway: gatewayBase,
    ...(agente ? { agente } : {}),
    limitador: criarLimitador({ limite: agente?.limitePorMin ?? 10 }),
    log: (r) => console.log(JSON.stringify(r)),
  });
  const porta = Number(process.env.PORT ?? 8787);
  const { servidor, encerrar: encerrarHttp } = criarServidorHttp({
    gateway,
    pingCache: () => cache.obter("saude:ping"),
    redisConfigurado: Boolean(process.env.REDIS_URL),
    ...(process.env.MAX_CORPO_BYTES ? { maxCorpoBytes: Number(process.env.MAX_CORPO_BYTES) } : {}),
    ...(process.env.KEEP_ALIVE_MS ? { keepAliveMs: Number(process.env.KEEP_ALIVE_MS) } : {}),
  });
  servidor.listen(porta, () => console.log(`Gateway em http://localhost:${porta}/v1 (saúde em /healthz e /readyz)`));
  const sair = () => void encerrarHttp().then(() => encerrarRedis()).then(() => process.exit(0));
  process.on("SIGTERM", sair);
  process.on("SIGINT", sair);
}
