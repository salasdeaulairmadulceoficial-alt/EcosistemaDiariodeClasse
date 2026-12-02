// Declara no RabbitMQ as exchanges, filas e ligações do contrato.
// Rode com um usuário administrador (os usuários dos serviços não podem declarar nada).
// É seguro rodar de novo. Mas mudar o argumento de uma fila que já existe dá erro no broker:
// nesse caso, crie uma fila nova e migre as mensagens.

import type { CanalConfirmado } from "./conexao.ts";
import type { Topologia } from "./tipos.ts";

export const EXCHANGE_EVENTOS = "diario.events";
export const EXCHANGE_COMANDOS = "diario.commands";
export const EXCHANGE_MORTAS = "diario.dlx";
/**
 * Exchange só das filas de espera (novas tentativas). Existe para os serviços poderem reenviar
 * uma mensagem para esperar SEM ter permissão de escrever na exchange padrão do RabbitMQ, que
 * deixaria qualquer serviço escrever direto na fila de outro. (Proposta desta etapa; não está no contrato.)
 */
export const EXCHANGE_RETRY = "diario.retry";
export const FILA_COORDENADOR_SAGA = "diario.saga.coordenador";

/** Esperas entre tentativas: 5 segundos, 30 segundos e 5 minutos. */
export const ATRASOS_PADRAO = [5_000, 30_000, 300_000];

export interface OpcoesTopologia {
  atrasosMs?: number[];
  /** Eventos cujo esgotamento de tentativas aciona a saga, com os consumidores críticos de cada um. */
  politicaSaga?: Record<string, { consumidoresCriticos: string[] }>;
}

export const nomeFilaRetry = (fila: string, atrasoMs: number) => `${fila}.retry.${atrasoMs}ms`;
export const nomeFilaMorta = (fila: string) => `${fila}.dlq`;

export async function declararTopologia(
  canal: CanalConfirmado,
  topologia: Topologia,
  opcoes: OpcoesTopologia = {},
): Promise<{ filas: string[] }> {
  const atrasos = opcoes.atrasosMs ?? ATRASOS_PADRAO;
  const filas: string[] = [];

  for (const e of topologia.exchanges) await canal.assertExchange(e.nome, e.tipo, { durable: true });
  await canal.assertExchange(EXCHANGE_RETRY, "direct", { durable: true });

  /** Fila principal + fila morta + filas de espera. */
  async function declarar(nome: string, ligacoes: { exchange: string; chave: string }[]) {
    await canal.assertQueue(nome, {
      durable: true,
      arguments: { "x-dead-letter-exchange": EXCHANGE_MORTAS, "x-dead-letter-routing-key": nome },
    });
    for (const l of ligacoes) await canal.bindQueue(nome, l.exchange, l.chave);

    await canal.assertQueue(nomeFilaMorta(nome), { durable: true });
    await canal.bindQueue(nomeFilaMorta(nome), EXCHANGE_MORTAS, nome);

    for (const atraso of atrasos) {
      // A mensagem espera aqui e, ao vencer o prazo, volta sozinha para a fila principal.
      const retry = nomeFilaRetry(nome, atraso);
      await canal.assertQueue(retry, {
        durable: true,
        arguments: { "x-message-ttl": atraso, "x-dead-letter-exchange": "", "x-dead-letter-routing-key": nome },
      });
      await canal.bindQueue(retry, EXCHANGE_RETRY, retry);
    }
    filas.push(nome);
  }

  for (const f of topologia.filasEventos) {
    await declarar(f.nome, f.ligacoes.map((chave) => ({ exchange: EXCHANGE_EVENTOS, chave })));
  }
  for (const f of topologia.filasComandos) await declarar(f.nome, [{ exchange: f.exchange, chave: f.chave }]);
  for (const f of topologia.filasCompensacao) await declarar(f.nome, [{ exchange: f.exchange, chave: f.chave }]);

  // Coordenador da saga: recebe uma cópia das mensagens mortas dos consumidores críticos.
  if (opcoes.politicaSaga && Object.keys(opcoes.politicaSaga).length > 0) {
    const origens = new Set<string>();
    for (const p of Object.values(opcoes.politicaSaga)) {
      for (const c of p.consumidoresCriticos) {
        const fila = topologia.filasEventos.find((f) => f.consumidor === c)?.nome;
        if (!fila) throw new Error(`política da saga cita consumidor sem fila: ${c}`);
        origens.add(fila);
      }
    }
    await declarar(FILA_COORDENADOR_SAGA, []);
    for (const origem of origens) await canal.bindQueue(FILA_COORDENADOR_SAGA, EXCHANGE_MORTAS, origem);
  }
  return { filas };
}
