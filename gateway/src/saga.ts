// Saga por coreografia, com compensação.
//
// Fluxo, usando o envio de contrato como exemplo:
//   1. docentes grava e emite docentes.contrato_enviado (pela caixa de saída)
//   2. cronograma e financeiro tratam o evento. Se um deles esgota as tentativas, a mensagem vai
//      para a fila morta dele, e o RabbitMQ entrega uma CÓPIA ao coordenador da saga.
//   3. O coordenador confere a política: aquele consumidor é crítico para esse evento?
//      Se sim, manda o comando "compensar" para a fila de compensação do serviço que emitiu.
//   4. O serviço emissor (docentes) desfaz o que fez, no próprio banco, e emite o evento
//      compensatório (docentes.contrato_cancelado), pela caixa de saída, na mesma transação.
//
// A compensação roda uma vez por evento original, mesmo que dois consumidores falhem:
// o comando tem a chave "compensar:<id do evento>" e passa pela caixa de entrada.

import type { Gerente } from "./conexao.ts";
import { consumir, consumirEventos } from "./consumidor.ts";
import type { Consumidor, ContextoProcessamento } from "./consumidor.ts";
import { criarEvento } from "./evento.ts";
import type { RegistroProcessados } from "./processados.ts";
import type { Publicador } from "./publicador.ts";
import { FILA_COORDENADOR_SAGA } from "./topologia.ts";
import { ErroNaoRecuperavel } from "./tipos.ts";
import type { Evento, Log, Topologia, Validador } from "./tipos.ts";

/**
 * Quais falhas disparam a compensação automática: por evento, os consumidores cuja falha é crítica.
 * O padrão é DE PROPÓSITO mínimo: só o envio de contrato. As outras compensações do contrato
 * (reposição, ocorrência, folha) desfazem dados importantes e precisam de uma decisão de negócio
 * antes de serem automáticas. Sem entrada aqui, a falha só vai para a fila morta e gera alerta.
 */
export type PoliticaSaga = Record<string, { consumidoresCriticos: string[] }>;

export const POLITICA_SAGA_PADRAO: PoliticaSaga = {
  "docentes.contrato_enviado": { consumidoresCriticos: ["cronograma", "financeiro"] },
};

export interface PedidoCompensacao {
  original: Evento;
  motivo: string;
  consumidor_falho: string;
  fila_origem: string;
}

const texto = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function criarCoordenadorSaga(o: {
  gerente: Gerente;
  topologia: Topologia;
  politica: PoliticaSaga;
  publicador: Publicador;
  validador: Validador;
  registro?: RegistroProcessados;
  atrasosMs?: number[];
  maxTentativas?: number;
  log?: Log;
}): Consumidor {
  const log = o.log ?? (() => {});
  return consumirEventos({
    gerente: o.gerente,
    fila: FILA_COORDENADOR_SAGA,
    consumidor: "saga.coordenador",
    validador: o.validador,
    ...(o.registro ? { registro: o.registro } : {}),
    ...(o.atrasosMs ? { atrasosMs: o.atrasosMs } : {}),
    ...(o.maxTentativas ? { maxTentativas: o.maxTentativas } : {}),
    log: o.log,
    async processar(evento, ctx) {
      const filaOrigem = String(ctx.headers["x-fila-origem"] ?? "");
      const motivo = String(ctx.headers["x-erro"] ?? ctx.headers["x-motivo"] ?? "falha no consumidor");
      const consumidor = o.topologia.filasEventos.find((f) => f.nome === filaOrigem)?.consumidor;
      const regra = o.politica[evento.type];

      if (!regra) {
        log({ nivel: "aviso", evento: "saga_sem_politica", tipo: evento.type, fila: filaOrigem });
        return;
      }
      if (!consumidor || !regra.consumidoresCriticos.includes(consumidor)) {
        log({ nivel: "info", evento: "saga_consumidor_nao_critico", tipo: evento.type, fila: filaOrigem });
        return;
      }
      const emissor = o.topologia.eventos[evento.type]?.emissor;
      const destino = o.topologia.filasCompensacao.find((f) => f.emissor === emissor);
      if (!destino) throw new ErroNaoRecuperavel(`não há fila de compensação para o emissor '${emissor}'`);

      const pedido: PedidoCompensacao = { original: evento, motivo, consumidor_falho: consumidor, fila_origem: filaOrigem };
      await o.publicador.publicarComando(destino.chave, pedido, { messageId: `compensar:${evento.id}`, tipo: "compensar" });
      log({ nivel: "aviso", evento: "saga_compensacao_pedida", tipo: evento.type, consumidor, id: evento.id });
    },
  });
}

/** Desfaz, no banco do serviço, o que o evento original fez. Devolve os dados do evento compensatório. */
export type Compensador = (
  original: Evento,
  pedido: PedidoCompensacao,
  ctx: ContextoProcessamento,
) => Promise<{ data: Record<string, unknown> }>;

/** Como o evento compensatório sai: de preferência pela caixa de saída, na mesma transação. */
export type Emissor = (evento: Evento, ctx: ContextoProcessamento) => Promise<void>;

/** RECOMENDADO. Grava na caixa de saída dentro da transação do compensador: ou tudo acontece, ou nada. */
export function emitirPelaCaixaDeSaida(): Emissor {
  return async (evento, ctx) => {
    if (!ctx.tx) throw new Error("emitirPelaCaixaDeSaida exige o registro do PostgreSQL (ctx.tx)");
    await ctx.tx.query("SELECT public.emitir_evento($1, $2, $3, $4::jsonb)", [
      evento.type,
      evento.tenant_id,
      evento.actor_id,
      JSON.stringify(evento.data),
    ]);
  };
}

/**
 * Publica direto no RabbitMQ. ATENÇÃO: roda antes do COMMIT do compensador. Se o commit falhar,
 * o evento já saiu sem a mudança correspondente. Use só onde não há transação de banco.
 */
export function emitirDireto(publicador: Publicador): Emissor {
  return async (evento) => publicador.publicar(evento);
}

export function criarServicoDeCompensacao(o: {
  gerente: Gerente;
  topologia: Topologia;
  validador: Validador;
  /** O serviço que emite os eventos originais (ex.: "docentes"). */
  emissor: string;
  /** Um compensador por tipo de evento original. */
  compensadores: Record<string, Compensador>;
  emitir: Emissor;
  registro?: RegistroProcessados;
  atrasosMs?: number[];
  maxTentativas?: number;
  log?: Log;
}): Consumidor {
  const fila = o.topologia.filasCompensacao.find((f) => f.emissor === o.emissor)?.nome;
  if (!fila) throw new Error(`o serviço '${o.emissor}' não tem fila de compensação`);

  return consumir<PedidoCompensacao>({
    gerente: o.gerente,
    fila,
    consumidor: `${o.emissor}.compensacao`,
    ...(o.registro ? { registro: o.registro } : {}),
    ...(o.atrasosMs ? { atrasosMs: o.atrasosMs } : {}),
    ...(o.maxTentativas ? { maxTentativas: o.maxTentativas } : {}),
    log: o.log,
    analisar(corpo) {
      const c = corpo as Partial<PedidoCompensacao> | null;
      if (!c || typeof c !== "object") throw new Error("o pedido de compensação não é um objeto");
      const r = o.validador.validar(c.original);
      if (!r.ok) throw new Error(`evento original inválido: ${r.erro}`);
      if (typeof c.motivo !== "string" || typeof c.consumidor_falho !== "string" || typeof c.fila_origem !== "string") {
        throw new Error("faltam motivo, consumidor_falho ou fila_origem");
      }
      return {
        id: `compensar:${r.evento.id}`,
        valor: { original: r.evento, motivo: c.motivo, consumidor_falho: c.consumidor_falho, fila_origem: c.fila_origem },
      };
    },
    async processar(pedido, ctx) {
      const original = pedido.original;
      const info = o.topologia.eventos[original.type];
      if (!info || info.emissor !== o.emissor) {
        throw new ErroNaoRecuperavel(`o evento ${original.type} não pertence ao emissor '${o.emissor}'`);
      }
      if (!info.compensacao) throw new ErroNaoRecuperavel(`o evento ${original.type} não tem compensação no contrato`);
      const compensador = o.compensadores[original.type];
      if (!compensador) throw new ErroNaoRecuperavel(`sem compensador registrado para ${original.type}`);

      const { data } = await compensador(original, pedido, ctx);
      const compensatorio = criarEvento(info.compensacao, data, { tenantId: original.tenant_id, actorId: original.actor_id });
      const v = o.validador.validar(compensatorio);
      if (!v.ok) throw new ErroNaoRecuperavel(`o compensador montou um evento fora do contrato: ${v.erro}`);
      await o.emitir(compensatorio, ctx);
    },
  });
}
