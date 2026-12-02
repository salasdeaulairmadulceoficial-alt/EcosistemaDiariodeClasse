import type { Redis } from "ioredis";
import type { Cache } from "./tipos.ts";

const SETE_DIAS_S = 7 * 24 * 3600;

/** Cache no Redis. Todas as chaves levam o prefixo, para o Redis poder ser compartilhado com outros usos. */
export function criarCacheRedis(redis: Redis, prefixo = "diario:"): Cache {
  return {
    async obter(chave) {
      return redis.get(prefixo + chave);
    },
    async guardar(chave, valor, ttlSeg) {
      await redis.set(prefixo + chave, valor, "EX", Math.max(1, Math.floor(ttlSeg)));
    },
    async apagar(chave) {
      await redis.del(prefixo + chave);
    },
    async incrementar(chave) {
      const k = prefixo + chave;
      const resultado = await redis.multi().incr(k).expire(k, SETE_DIAS_S).exec();
      const n = resultado?.[0]?.[1];
      if (typeof n !== "number") throw new Error("Redis não confirmou o incremento");
      return n;
    },
  };
}
