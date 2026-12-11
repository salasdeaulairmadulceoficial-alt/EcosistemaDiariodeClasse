import { Redis } from "ioredis";

/**
 * Erro tipado: o Redis está fora do ar, não está pronto ou não respondeu a tempo.
 * Quem chama decide: ignorar o cache (degradar) ou devolver 503.
 */
export class ErroRedisIndisponivel extends Error {
  constructor(mensagem: string, causa?: unknown) {
    super(mensagem, causa === undefined ? undefined : { cause: causa });
    this.name = "ErroRedisIndisponivel";
  }
}

export interface OpcoesRedis {
  /** Tempo limite de cada comando. Padrão: 250 ms. */
  comandoMs?: number;
  /** Tempo limite para abrir a conexão. Padrão: 2000 ms. */
  conexaoMs?: number;
}

function log(nivel: "info" | "aviso", evento: string, erro?: string): void {
  console.log(JSON.stringify(erro ? { nivel, evento, erro } : { nivel, evento }));
}

function registrarEventos(redis: Redis): void {
  let ultimoErro = 0;
  // Sem este "on('error')" um erro de conexão derruba o processo. Mas engolir o erro em silêncio
  // esconde a causa (URL errada, TLS, senha). Aqui ele é registrado, no máximo 1 vez a cada 10 s.
  redis.on("error", (e: Error) => {
    const agora = Date.now();
    if (agora - ultimoErro < 10_000) return;
    ultimoErro = agora;
    log("aviso", "redis_erro", e.message);
  });
  redis.on("ready", () => log("info", "redis_pronto"));
  redis.on("end", () => log("aviso", "redis_encerrado"));
}

/**
 * Conexão única e reutilizável com o Redis. Crie UMA vez na partida e passe a mesma instância
 * para o cache, o limitador e o armazém de sessões. O ioredis multiplexa todos os comandos
 * numa só conexão, então um pool de conexões não traz ganho para GET/SET/INCR.
 * Use `rediss://` (com TLS) em produção.
 */
export function criarRedis(url: string, opcoes: OpcoesRedis = {}): Redis {
  // Com URL vazia o ioredis cai em 127.0.0.1:6379 sem avisar: melhor falhar na hora.
  if (!url || !url.trim()) throw new Error("URL do Redis não definida (REDIS_URL).");
  const redis = new Redis(url, {
    commandTimeout: opcoes.comandoMs ?? 250,
    connectTimeout: opcoes.conexaoMs ?? 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (tentativa) => Math.min(tentativa * 200, 2000),
  });
  registrarEventos(redis);
  return redis;
}

/**
 * Conexão separada, só para comandos que bloqueiam (BLPOP, XREAD BLOCK, SUBSCRIBE).
 * Sem tempo limite por comando e com fila, para não travar nem ser derrubada pelo timeout de 250 ms.
 * Só é necessária se o projeto usar esses comandos (fila, outbox, consumidor).
 */
export function duplicarParaBloqueio(redis: Redis): Redis {
  const copia = redis.duplicate({
    commandTimeout: undefined,
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
  });
  registrarEventos(copia);
  return copia;
}

/** Espera a conexão ficar pronta (para chamar na partida do servidor). */
export async function aguardarRedis(redis: Redis, limiteMs = 3000): Promise<boolean> {
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    if (redis.status === "ready") return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return redis.status === "ready";
}

/** Fecha a conexão com educação (QUIT) e, se demorar, corta. Chame no SIGTERM e no fim dos testes. */
export async function fecharRedis(redis: Redis, limiteMs = 1000): Promise<void> {
  if (redis.status === "end") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      redis.quit(),
      new Promise((_, rejeitar) => {
        timer = setTimeout(() => rejeitar(new Error("QUIT demorou")), limiteMs);
      }),
    ]);
  } catch {
    redis.disconnect();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- Falha rápida com disjuntor ------------------------------------------------------------

const FALHAS_PARA_ABRIR = 3;
const PAUSA_MS = 5000;

interface Estado {
  falhas: number;
  abertoAte: number;
}
// Um estado por conexão: cache, limitador e sessões compartilham o mesmo disjuntor.
const estados = new WeakMap<Redis, Estado>();

/**
 * Executa uma operação no Redis falhando rápido:
 *  - Redis não está "ready" → erro na hora, sem tentar.
 *  - 3 falhas seguidas de conexão ou tempo limite → "circuito aberto" por 5 s: as chamadas
 *    seguintes falham em 0 ms em vez de esperar 250 ms cada uma.
 *  - Erro de resposta do servidor (ReplyError, ex.: WRONGTYPE) não abre o circuito: o Redis está vivo.
 */
export async function comRedis<T>(redis: Redis, operacao: () => Promise<T>): Promise<T> {
  let estado = estados.get(redis);
  if (!estado) {
    estado = { falhas: 0, abertoAte: 0 };
    estados.set(redis, estado);
  }
  if (Date.now() < estado.abertoAte) {
    throw new ErroRedisIndisponivel("Redis indisponível (circuito aberto)");
  }
  if (redis.status !== "ready") {
    throw new ErroRedisIndisponivel(`Redis não está pronto (status: ${redis.status})`);
  }
  try {
    const resultado = await operacao();
    estado.falhas = 0;
    return resultado;
  } catch (erro) {
    if ((erro as Error)?.name === "ReplyError") throw erro;
    estado.falhas += 1;
    if (estado.falhas >= FALHAS_PARA_ABRIR) estado.abertoAte = Date.now() + PAUSA_MS;
    throw new ErroRedisIndisponivel(`Falha ao falar com o Redis: ${(erro as Error)?.message}`, erro);
  }
}
