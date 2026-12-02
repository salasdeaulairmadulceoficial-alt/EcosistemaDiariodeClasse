import { Redis } from "ioredis";

/**
 * Conexão com o Redis, pensada para o gateway nunca ficar preso esperando por ele:
 * comandos têm tempo limite curto e, com o Redis fora do ar, falham na hora em vez de enfileirar.
 * Use `rediss://` (com TLS) em produção.
 */
export function criarRedis(url: string): Redis {
  const redis = new Redis(url, {
    commandTimeout: 250,
    connectTimeout: 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (tentativa) => Math.min(tentativa * 200, 2000),
  });
  // Sem isto, um erro de conexão derruba o processo. O efeito aparece nas chamadas (e vira "ignorar o cache").
  redis.on("error", () => {});
  return redis;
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
