import type { Cache } from "./tipos.ts";

const SETE_DIAS_MS = 7 * 24 * 3600 * 1000;

/** Cache na memória do processo: para testes e para rodar sem Redis. Não é compartilhado entre instâncias. */
export function criarCacheMemoria(opcoes: { agora?: () => number; maxEntradas?: number } = {}): Cache {
  const agora = opcoes.agora ?? Date.now;
  const max = opcoes.maxEntradas ?? 10_000;
  const mapa = new Map<string, { v: string; ate: number }>();

  const vivo = (chave: string) => {
    const e = mapa.get(chave);
    if (!e) return undefined;
    if (e.ate <= agora()) {
      mapa.delete(chave);
      return undefined;
    }
    return e;
  };

  return {
    async obter(chave) {
      return vivo(chave)?.v ?? null;
    },
    async guardar(chave, valor, ttlSeg) {
      if (mapa.size >= max && !mapa.has(chave)) {
        const primeira = mapa.keys().next().value;
        if (primeira !== undefined) mapa.delete(primeira);
      }
      mapa.set(chave, { v: valor, ate: agora() + ttlSeg * 1000 });
    },
    async apagar(chave) {
      mapa.delete(chave);
    },
    async incrementar(chave) {
      const n = Number(vivo(chave)?.v ?? 0) + 1;
      mapa.set(chave, { v: String(n), ate: agora() + SETE_DIAS_MS });
      return n;
    },
  };
}

/**
 * Invalida as leituras guardadas de uma tabela de um titular, de uma vez.
 * Toda operação de escrita que passar pelo gateway deve chamar isto depois de gravar.
 * O cache usa o contador como parte da chave: ao somar 1, as chaves antigas deixam de ser lidas.
 */
export async function invalidarTabela(cache: Cache, titularId: string, tabela: string): Promise<void> {
  await cache.incrementar(`ver:${titularId}:${tabela}`);
}
