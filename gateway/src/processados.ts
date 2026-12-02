// "Caixa de entrada": registra os eventos já tratados por cada consumidor, para a entrega
// pelo menos uma vez não virar efeito duplicado. A chave é (consumidor, id do envelope).
//
// A versão do PostgreSQL grava o registro na MESMA transação das mudanças do tratamento:
// ou as duas coisas acontecem, ou nenhuma. Se o tratamento falhar, o registro desfaz junto
// e a nova tentativa funciona.

import type { Tx } from "./tipos.ts";

export interface RegistroProcessados {
  processarUmaVez(
    consumidor: string,
    id: string,
    tratar: (tx?: Tx) => Promise<void>,
  ): Promise<"processado" | "duplicado">;
}

/** Só para testes e para rodar sem banco. Não é transacional e não divide estado entre processos. */
export function criarRegistroMemoria(): RegistroProcessados {
  const vistos = new Set<string>();
  const emAndamento = new Map<string, Promise<unknown>>();
  return {
    async processarUmaVez(consumidor, id, tratar) {
      const chave = `${consumidor}\u0000${id}`;
      for (;;) {
        if (vistos.has(chave)) return "duplicado";
        const outro = emAndamento.get(chave);
        if (!outro) break;
        await outro.catch(() => {}); // se o outro falhar, esta chamada assume
      }
      const exec = tratar();
      emAndamento.set(chave, exec);
      try {
        await exec;
        vistos.add(chave);
        return "processado";
      } finally {
        emAndamento.delete(chave);
      }
    },
  };
}

interface PoolLike {
  connect(): Promise<Tx & { release(): void }>;
}

/** Versão do PostgreSQL. Exige a tabela de sql/02_inbox.sql. */
export function criarRegistroPg(pool: PoolLike): RegistroProcessados {
  return {
    async processarUmaVez(consumidor, id, tratar) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const r = await c.query(
          "INSERT INTO eventos_processados (consumidor, evento_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [consumidor, id],
        );
        if (r.rowCount === 0) {
          await c.query("ROLLBACK");
          return "duplicado";
        }
        await tratar(c);
        await c.query("COMMIT");
        return "processado";
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
  };
}
