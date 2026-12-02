import { createHash } from "node:crypto";
import type { Cache } from "./tipos.ts";

/** JSON com as chaves em ordem fixa, para a mesma entrada sempre gerar o mesmo texto. */
export function jsonEstavel(valor: unknown): string {
  const ordenar = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(ordenar);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, ordenar(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(ordenar(valor));
}

const emVoo = new Map<string, Promise<unknown>>();
const TAMANHO_MAXIMO = 1_000_000;

/**
 * Guarda o resultado de uma chamada à IA (extração de matrículas, diplomas, conteúdo...) para
 * não pagar de novo pelo mesmo pedido: reduz as chamadas repetidas e o consumo de tokens.
 *
 *  - A chave inclui o titular da escola: ninguém reaproveita resultado de outra escola.
 *  - Só guarda sucesso, e só resultados de até 1 MB.
 *  - Duas chamadas iguais ao mesmo tempo, no mesmo processo, viram uma só.
 *  - Se o cache falhar, chama a IA normalmente.
 *
 * ATENÇÃO (LGPD): o resultado costuma ter dados pessoais de alunos (nome, CPF). Ele fica no
 * Redis até a validade acabar. Use validade curta e Redis com senha e TLS.
 */
export async function comCacheDeExtracao<T>(
  cache: Cache,
  titularId: string,
  nome: string,
  entrada: unknown,
  executar: () => Promise<T>,
  opcoes: { ttlSeg?: number; log?: (r: Record<string, unknown>) => void } = {},
): Promise<{ valor: T; deCache: boolean }> {
  const ttl = opcoes.ttlSeg ?? 3600;
  const hash = createHash("sha256").update(jsonEstavel(entrada)).digest("base64url");
  const chave = `ia:${titularId}:${nome}:${hash}`;

  try {
    const guardado = await cache.obter(chave);
    if (guardado !== null) return { valor: JSON.parse(guardado) as T, deCache: true };
  } catch (e) {
    opcoes.log?.({ nivel: "aviso", evento: "cache_ia_indisponivel", erro: e instanceof Error ? e.message : String(e) });
  }

  let voo = emVoo.get(chave) as Promise<T> | undefined;
  const novo = voo === undefined;
  if (!voo) {
    voo = (async () => {
      const valor = await executar();
      const texto = JSON.stringify(valor);
      if (texto !== undefined && texto.length <= TAMANHO_MAXIMO) {
        try {
          await cache.guardar(chave, texto, ttl);
        } catch (e) {
          opcoes.log?.({ nivel: "aviso", evento: "cache_ia_indisponivel", erro: e instanceof Error ? e.message : String(e) });
        }
      }
      return valor;
    })().finally(() => emVoo.delete(chave));
    emVoo.set(chave, voo);
  }
  return { valor: await voo, deCache: !novo };
}
