// Consumidor: ack/nack manuais, nova tentativa com espera crescente, fila morta e deduplicação.
//
// Para cada mensagem:
//   1. não é JSON, ou não segue o contrato  -> fila morta na hora (repetir não adianta)
//   2. o tratamento deu certo               -> ack
//   3. ErroNaoRecuperavel                    -> fila morta na hora
//   4. outro erro, ainda há tentativas       -> fila de espera (5 s, 30 s, 5 min) e volta sozinha
//   5. outro erro, tentativas esgotadas      -> fila morta
// O ack só acontece DEPOIS de o broker confirmar que a cópia (espera ou morta) foi guardada.
// Se isso falhar, a mensagem volta para a fila original: nunca se perde.

import type { ConsumeMessage } from "amqplib";
import type { CanalConfirmado, Gerente } from "./conexao.ts";
import type { RegistroProcessados } from "./processados.ts";
import { enviarConfirmado } from "./publicador.ts";
import { ATRASOS_PADRAO, EXCHANGE_MORTAS, EXCHANGE_RETRY, nomeFilaRetry } from "./topologia.ts";
import { ErroNaoRecuperavel } from "./tipos.ts";
import type { Evento, Log, Tx, Validador } from "./tipos.ts";

export interface ContextoProcessamento {
  fila: string;
  /** 0 na primeira vez; 1, 2... nas novas tentativas. */
  tentativa: number;
  headers: Record<string, unknown>;
  /** Transação do banco, quando o registro é o do PostgreSQL. Faça as gravações do tratamento nela. */
  tx?: Tx;
}

export interface OpcoesConsumidor<T> {
  gerente: Gerente;
  fila: string;
  /** Nome lógico deste consumidor, usado na deduplicação. */
  consumidor: string;
  /** Confere o corpo e devolve o id (para deduplicar) e o valor. Lança erro se for inválido. */
  analisar: (corpo: unknown) => { id: string; valor: T };
  processar: (valor: T, ctx: ContextoProcessamento) => Promise<void>;
  registro?: RegistroProcessados;
  /** Mensagens tratadas ao mesmo tempo. Sem garantia de ordem entre elas. Padrão: 10. */
  prefetch?: number;
  /** Quantas vezes executar antes de ir para a fila morta (a primeira conta). Padrão: 4. */
  maxTentativas?: number;
  atrasosMs?: number[];
  log?: Log;
}

export interface Consumidor {
  /** Resolve quando o consumo realmente começou. */
  pronto: Promise<void>;
  emProcessamento(): number;
  /** Para de receber, espera as mensagens em andamento terminarem e fecha o canal. */
  parar(): Promise<void>;
}

const texto = (e: unknown) => (e instanceof Error ? e.message : String(e));
const RESERVADOS = /^x-(death|first-death-|last-death-)/;

function limparHeaders(h: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(h).filter(([k]) => !RESERVADOS.test(k)));
}

/** Propriedades da mensagem original que devem acompanhar a cópia. */
function propsDe(msg: ConsumeMessage): Record<string, unknown> {
  const p = msg.properties;
  return {
    persistent: true,
    contentType: p.contentType ?? "application/json",
    ...(p.messageId ? { messageId: p.messageId } : {}),
    ...(p.type ? { type: p.type } : {}),
    ...(p.timestamp ? { timestamp: p.timestamp } : {}),
  };
}

export function consumir<T>(o: OpcoesConsumidor<T>): Consumidor {
  const prefetch = o.prefetch ?? 10;
  const maxTentativas = o.maxTentativas ?? 4;
  const atrasos = o.atrasosMs ?? ATRASOS_PADRAO;
  const log = o.log ?? (() => {});

  let canal: CanalConfirmado | null = null;
  let tag: string | null = null;
  let parado = false;
  let iniciando = false;
  let temporizador: NodeJS.Timeout | undefined;
  let falhasSeguidas = 0;
  const emVoo = new Set<Promise<void>>();
  let marcarPronto!: () => void;
  const pronto = new Promise<void>((r) => (marcarPronto = r));

  async function esperar(c: CanalConfirmado, msg: ConsumeMessage, headers: Record<string, unknown>, tentativa: number, erro: unknown) {
    const atraso = atrasos[Math.min(tentativa, atrasos.length - 1)];
    const retry = nomeFilaRetry(o.fila, atraso);
    await enviarConfirmado(c, EXCHANGE_RETRY, retry, msg.content, {
      ...propsDe(msg),
      headers: { ...limparHeaders(headers), "x-tentativa": tentativa + 1, "x-ultimo-erro": texto(erro).slice(0, 500) },
    });
    c.ack(msg);
    log({ nivel: "aviso", evento: "reenfileirado", fila: o.fila, tentativa: tentativa + 1, atrasoMs: atraso, erro: texto(erro) });
  }

  async function morrer(c: CanalConfirmado, msg: ConsumeMessage, headers: Record<string, unknown>, tentativa: number, motivo: string, erro: string) {
    await enviarConfirmado(c, EXCHANGE_MORTAS, o.fila, msg.content, {
      ...propsDe(msg),
      headers: {
        ...limparHeaders(headers),
        "x-motivo": motivo,
        "x-erro": erro.slice(0, 500),
        "x-tentativas": tentativa + 1,
        "x-fila-origem": o.fila,
        "x-morreu-em": new Date().toISOString(),
      },
    });
    c.ack(msg);
    log({ nivel: "erro", evento: "mensagem_morta", fila: o.fila, motivo, tentativas: tentativa + 1, erro });
  }

  async function tratar(c: CanalConfirmado, msg: ConsumeMessage): Promise<void> {
    const headers = (msg.properties.headers ?? {}) as Record<string, unknown>;
    const tentativa = Number(headers["x-tentativa"] ?? 0) || 0;
    try {
      let corpo: unknown;
      try {
        corpo = JSON.parse(msg.content.toString("utf8"));
      } catch {
        return await morrer(c, msg, headers, tentativa, "json_invalido", "o corpo não é JSON");
      }
      let analisado: { id: string; valor: T };
      try {
        analisado = o.analisar(corpo);
      } catch (e) {
        return await morrer(c, msg, headers, tentativa, "mensagem_invalida", texto(e));
      }

      let falha: unknown;
      let deu_certo = false;
      try {
        const montar = (tx?: Tx): ContextoProcessamento => ({ fila: o.fila, tentativa, headers, ...(tx ? { tx } : {}) });
        if (o.registro) {
          const r = await o.registro.processarUmaVez(o.consumidor, analisado.id, (tx) => o.processar(analisado.valor, montar(tx)));
          if (r === "duplicado") log({ nivel: "info", evento: "duplicado_ignorado", fila: o.fila, id: analisado.id });
        } else {
          await o.processar(analisado.valor, montar());
        }
        deu_certo = true;
      } catch (e) {
        falha = e;
      }

      if (deu_certo) {
        c.ack(msg);
        return;
      }
      if (falha instanceof ErroNaoRecuperavel) {
        return await morrer(c, msg, headers, tentativa, "nao_recuperavel", falha.message);
      }
      if (tentativa + 1 < maxTentativas) return await esperar(c, msg, headers, tentativa, falha);
      return await morrer(c, msg, headers, tentativa, "tentativas_esgotadas", texto(falha));
    } catch (e) {
      // Não conseguiu falar com o broker (espera, morta ou ack). A mensagem volta para a fila de origem;
      // se for entregue de novo, a caixa de entrada evita o efeito duplicado.
      log({ nivel: "erro", evento: "consumidor_falha_no_broker", fila: o.fila, erro: texto(e) });
      try {
        c.nack(msg, false, true);
      } catch {
        /* canal já fechado: o broker devolve a mensagem sozinho */
      }
    }
  }

  function agendar(): void {
    if (parado || temporizador) return;
    const atraso = Math.min(500 * 2 ** falhasSeguidas, 10_000);
    falhasSeguidas += 1;
    temporizador = setTimeout(() => {
      temporizador = undefined;
      void iniciar().catch((e) => {
        log({ nivel: "aviso", evento: "consumidor_nao_iniciou", fila: o.fila, erro: texto(e) });
        agendar();
      });
    }, atraso);
  }

  async function iniciar(): Promise<void> {
    if (parado || iniciando || canal) return;
    iniciando = true;
    try {
      const c = await o.gerente.novoCanal();
      if (parado) {
        await c.close().catch(() => {});
        return;
      }
      c.on("error", (e: Error) => log({ nivel: "aviso", evento: "consumidor_canal_erro", fila: o.fila, erro: e.message }));
      c.on("close", () => {
        if (canal === c) {
          canal = null;
          tag = null;
          agendar();
        }
      });
      await c.prefetch(prefetch);
      canal = c;
      const r = await c.consume(
        o.fila,
        (msg) => {
          if (!msg) {
            // o broker cancelou o consumo (fila apagada ou nó caiu)
            if (canal === c) {
              canal = null;
              tag = null;
              agendar();
            }
            return;
          }
          const p: Promise<void> = tratar(c, msg).finally(() => emVoo.delete(p));
          emVoo.add(p);
        },
        { noAck: false },
      );
      tag = r.consumerTag;
      falhasSeguidas = 0;
      marcarPronto();
    } finally {
      iniciando = false;
    }
  }

  const desinscrever = o.gerente.aoReconectar(() => iniciar());
  void iniciar().catch((e) => {
    log({ nivel: "aviso", evento: "consumidor_nao_iniciou", fila: o.fila, erro: texto(e) });
    agendar();
  });

  return {
    pronto,
    emProcessamento: () => emVoo.size,
    async parar() {
      parado = true;
      clearTimeout(temporizador);
      desinscrever();
      const c = canal;
      const t = tag;
      canal = null;
      tag = null;
      if (c && t) await c.cancel(t).catch(() => {});
      await Promise.allSettled([...emVoo]);
      await c?.close().catch(() => {});
    },
  };
}

/** Consumidor de eventos de domínio: confere o envelope e o `data` pelo contrato antes de tratar. */
export function consumirEventos(
  o: Omit<OpcoesConsumidor<Evento>, "analisar"> & { validador: Validador },
): Consumidor {
  const { validador, ...resto } = o;
  return consumir<Evento>({
    ...resto,
    analisar: (corpo) => {
      const r = validador.validar(corpo);
      if (!r.ok) throw new Error(r.erro);
      return { id: r.evento.id, valor: r.evento };
    },
  });
}
