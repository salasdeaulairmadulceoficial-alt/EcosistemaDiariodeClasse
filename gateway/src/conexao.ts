// Gerente de conexão com o RabbitMQ: abre sozinho, reabre se cair e avisa quem precisa recomeçar.
// A amqplib não reconecta por conta própria.

import amqp from "amqplib";
import type { Log } from "./tipos.ts";

type Conexao = Awaited<ReturnType<typeof amqp.connect>>;
export type CanalConfirmado = Awaited<ReturnType<Conexao["createConfirmChannel"]>>;

export interface Gerente {
  /** Canal compartilhado para publicar (com confirmação do broker). */
  canalPublicacao(): Promise<CanalConfirmado>;
  /** Canal novo e exclusivo (um por consumidor). */
  novoCanal(): Promise<CanalConfirmado>;
  /** Chamado depois de cada reconexão. Devolve a função que cancela o aviso. */
  aoReconectar(cb: () => void | Promise<void>): () => void;
  fechar(): Promise<void>;
}

export interface OpcoesGerente {
  /** Quanto esperar por uma conexão antes de desistir de UMA operação. Padrão: 5000 ms. */
  esperaMaxMs?: number;
  atrasoInicialMs?: number;
  atrasoMaxMs?: number;
  nome?: string;
  log?: Log;
}

const dorme = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function criarGerente(url: string, opcoes: OpcoesGerente = {}): Gerente {
  const esperaMax = opcoes.esperaMaxMs ?? 5000;
  const atrasoIni = opcoes.atrasoInicialMs ?? 250;
  const atrasoMax = opcoes.atrasoMaxMs ?? 10_000;
  const log = opcoes.log ?? (() => {});

  let conexao: Conexao | null = null;
  let conectando: Promise<Conexao> | null = null;
  let canalPub: CanalConfirmado | null = null;
  let fechado = false;
  let jaConectouUmaVez = false;
  const ouvintes = new Set<() => void | Promise<void>>();

  async function conectar(): Promise<Conexao> {
    let atraso = atrasoIni;
    for (;;) {
      if (fechado) throw new Error("gerente de conexão fechado");
      try {
        const c = await amqp.connect(url, { clientProperties: { connection_name: opcoes.nome ?? "diario" } });
        c.on("error", (e: Error) => log({ nivel: "aviso", evento: "amqp_erro", erro: e.message }));
        c.on("close", () => {
          if (conexao === c) {
            conexao = null;
            canalPub = null;
            if (!fechado) {
              log({ nivel: "aviso", evento: "amqp_conexao_caiu" });
              void reconectar();
            }
          }
        });
        conexao = c;
        return c;
      } catch (e) {
        log({ nivel: "aviso", evento: "amqp_conectar_falhou", erro: e instanceof Error ? e.message : String(e), proximaTentativaMs: atraso });
        await dorme(atraso);
        atraso = Math.min(atraso * 2, atrasoMax);
      }
    }
  }

  function garantir(): Promise<Conexao> {
    if (conexao) return Promise.resolve(conexao);
    if (!conectando) {
      conectando = conectar().finally(() => {
        conectando = null;
      });
    }
    return conectando;
  }

  async function reconectar(): Promise<void> {
    try {
      await garantir();
      if (!jaConectouUmaVez) return;
      log({ nivel: "info", evento: "amqp_reconectado" });
      for (const cb of [...ouvintes]) {
        try {
          await cb();
        } catch (e) {
          log({ nivel: "erro", evento: "amqp_ouvinte_falhou", erro: e instanceof Error ? e.message : String(e) });
        }
      }
    } catch {
      /* gerente fechado */
    }
  }

  /** Espera a conexão por no máximo `esperaMax`: quem publica falha logo, em vez de ficar preso. */
  async function conexaoComLimite(): Promise<Conexao> {
    let temporizador: NodeJS.Timeout | undefined;
    const limite = new Promise<never>((_, rej) => {
      temporizador = setTimeout(() => rej(new Error("RabbitMQ indisponível (tempo esgotado)")), esperaMax);
    });
    try {
      const c = await Promise.race([garantir(), limite]);
      jaConectouUmaVez = true;
      return c;
    } finally {
      clearTimeout(temporizador);
    }
  }

  return {
    async canalPublicacao() {
      if (canalPub) return canalPub;
      const c = await conexaoComLimite();
      const canal = await c.createConfirmChannel();
      canal.on("error", (e: Error) => {
        log({ nivel: "aviso", evento: "amqp_canal_erro", erro: e.message });
        if (canalPub === canal) canalPub = null;
      });
      canal.on("close", () => {
        if (canalPub === canal) canalPub = null;
      });
      canalPub = canal;
      return canal;
    },
    async novoCanal() {
      const c = await conexaoComLimite();
      return c.createConfirmChannel();
    },
    aoReconectar(cb) {
      ouvintes.add(cb);
      return () => ouvintes.delete(cb);
    },
    async fechar() {
      fechado = true;
      ouvintes.clear();
      const c = conexao;
      conexao = null;
      canalPub = null;
      await c?.close().catch(() => {});
    },
  };
}
