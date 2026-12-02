// Relay da caixa de saída: lê os eventos gravados no banco e publica no RabbitMQ.
// Garantia: pelo menos uma vez. Se o relay cair entre publicar e marcar como enviado, o evento
// sai de novo; os consumidores deduplicam pelo id (caixa de entrada).

import type { Publicador } from "./publicador.ts";
import type { Log, Validador } from "./tipos.ts";

export interface EntradaOutbox {
  /** Ordem de criação, dada pelo banco. */
  seq: number;
  id: string;
  tipo: string;
  envelope: unknown;
  tentativas: number;
  criadoEm: Date;
}

export interface OutboxStore {
  reservar(limite: number, leaseSeg: number): Promise<EntradaOutbox[]>;
  confirmar(ids: string[]): Promise<void>;
  liberar(ids: string[]): Promise<void>;
  falhou(id: string, erro: string, opcoes: { maxTentativas: number; definitivo?: boolean }): Promise<void>;
}

interface ConsultaLike {
  query(texto: string, valores?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Usa as funções de sql/01_outbox.sql. `pool` é um Pool do `pg` com permissão de executá-las. */
export function criarOutboxPg(pool: ConsultaLike): OutboxStore {
  return {
    async reservar(limite, leaseSeg) {
      const r = await pool.query("SELECT * FROM public.outbox_reservar($1, $2)", [limite, leaseSeg]);
      return r.rows
        .map((x) => ({
          seq: Number(x.seq),
          id: String(x.id),
          tipo: String(x.tipo),
          envelope: x.envelope,
          tentativas: Number(x.tentativas),
          criadoEm: new Date(x.criado_em as string | Date),
        }))
        // O RETURNING não garante a ordem; a sequência do banco garante. (Não use criado_em: o JavaScript só tem milissegundos.)
        .sort((a, b) => a.seq - b.seq);
    },
    async confirmar(ids) {
      if (ids.length) await pool.query("SELECT public.outbox_confirmar($1::uuid[])", [ids]);
    },
    async liberar(ids) {
      if (ids.length) await pool.query("SELECT public.outbox_liberar($1::uuid[])", [ids]);
    },
    async falhou(id, erro, o) {
      await pool.query("SELECT public.outbox_falhou($1, $2, $3, $4)", [id, erro, o.maxTentativas, o.definitivo ?? false]);
    },
  };
}

export interface OpcoesRelay {
  store: OutboxStore;
  publicador: Publicador;
  validador: Validador;
  lote?: number;
  leaseSeg?: number;
  intervaloMs?: number;
  maxTentativas?: number;
  log?: Log;
}

export interface Relay {
  /** Faz uma rodada: reserva, publica, confirma. Devolve o que aconteceu. */
  rodarUmaVez(): Promise<{ enviados: number; falhas: number; parados: number }>;
  iniciar(): void;
  parar(): Promise<void>;
}

const texto = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function criarRelay(o: OpcoesRelay): Relay {
  const lote = o.lote ?? 50;
  const leaseSeg = o.leaseSeg ?? 30;
  const intervalo = o.intervaloMs ?? 500;
  const maxTentativas = o.maxTentativas ?? 10;
  const log = o.log ?? (() => {});
  let rodando = false;
  let atual: Promise<unknown> = Promise.resolve();
  let temporizador: NodeJS.Timeout | undefined;
  let acordar: (() => void) | undefined;

  async function rodarUmaVez() {
    const entradas = await o.store.reservar(lote, leaseSeg);
    const enviados: string[] = [];
    let falhas = 0;
    let parados = 0;

    for (let i = 0; i < entradas.length; i++) {
      const e = entradas[i];
      const v = o.validador.validar(e.envelope);
      if (!v.ok) {
        // Fora do contrato: repetir não resolve. Para a linha, para alguém olhar, e segue com as outras.
        await o.store.falhou(e.id, `evento fora do contrato: ${v.erro}`, { maxTentativas, definitivo: true });
        log({ nivel: "erro", evento: "outbox_evento_invalido", id: e.id, tipo: e.tipo, erro: v.erro });
        parados++;
        continue;
      }
      try {
        await o.publicador.publicar(v.evento);
        enviados.push(e.id);
      } catch (err) {
        // Provável problema no broker: conta a falha desta e devolve as demais, para não insistir.
        await o.store.falhou(e.id, texto(err), { maxTentativas });
        await o.store.liberar(entradas.slice(i + 1).map((x) => x.id));
        log({ nivel: "aviso", evento: "outbox_publicacao_falhou", id: e.id, tipo: e.tipo, erro: texto(err) });
        falhas++;
        break;
      }
    }
    await o.store.confirmar(enviados);
    return { enviados: enviados.length, falhas, parados };
  }

  async function laco() {
    while (rodando) {
      let espera = intervalo;
      try {
        const r = await (atual = rodarUmaVez());
        if ((r as { enviados: number }).enviados >= lote) espera = 0; // ainda há o que enviar
        else if ((r as { falhas: number }).falhas > 0) espera = Math.max(intervalo, 2000);
      } catch (e) {
        log({ nivel: "erro", evento: "outbox_rodada_falhou", erro: texto(e) });
        espera = Math.max(intervalo, 2000);
      }
      if (!rodando) break;
      await new Promise<void>((r) => {
        acordar = r;
        temporizador = setTimeout(r, espera);
      });
    }
  }

  let lacoEmCurso: Promise<void> | undefined;
  return {
    rodarUmaVez,
    iniciar() {
      if (rodando) return;
      rodando = true;
      lacoEmCurso = laco();
    },
    async parar() {
      rodando = false;
      clearTimeout(temporizador);
      acordar?.(); // acorda o laço se estiver dormindo, para ele sair agora
      await atual.catch(() => {});
      await lacoEmCurso?.catch(() => {});
    },
  };
}
