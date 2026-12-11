import type { Redis } from "ioredis";
import type { Cache } from "./tipos.ts";
import { comRedis } from "./redis-cliente.ts";

const SETE_DIAS_S = 7 * 24 * 3600;

/**
 * Cache no Redis. Todas as chaves levam o prefixo, para o Redis poder ser compartilhado com outros usos.
 * Se o Redis estiver fora do ar, as operações lançam `ErroRedisIndisponivel` na hora (sem fila e sem espera).
 */
export function criarCacheRedis(redis: Redis, prefixo = "diario:"): Cache {
  return {
    async obter(chave) {
      return comRedis(redis, () => redis.get(prefixo + chave));
    },
    async guardar(chave, valor, ttlSeg) {
      const ttl = Number.isFinite(ttlSeg) ? Math.max(1, Math.floor(ttlSeg)) : 1;
      await comRedis(redis, () => redis.set(prefixo + chave, valor, "EX", ttl));
    },
    async apagar(chave) {
      await comRedis(redis, () => redis.del(prefixo + chave));
    },
    async incrementar(chave) {
      const k = prefixo + chave;
      const resultado = await comRedis(redis, () => redis.multi().incr(k).expire(k, SETE_DIAS_S).exec());
      const incr = resultado?.[0];
      // Em transação, o erro do comando vem dentro do resultado, não como exceção.
      if (incr?.[0]) throw incr[0];
      const n = incr?.[1];
      if (typeof n !== "number") throw new Error("Redis não confirmou o incremento");
      return n;
    },
  };
}
