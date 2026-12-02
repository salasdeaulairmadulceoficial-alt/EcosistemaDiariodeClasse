import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { consumirEventos } from "../src/consumidor.ts";
import { criarOutboxPg, criarRelay } from "../src/outbox.ts";
import { criarRegistroMemoria, criarRegistroPg } from "../src/processados.ts";
import { criarPublicador } from "../src/publicador.ts";
import { criarCoordenadorSaga, criarServicoDeCompensacao, emitirDireto, emitirPelaCaixaDeSaida, POLITICA_SAGA_PADRAO } from "../src/saga.ts";
import type { Compensador, PoliticaSaga } from "../src/saga.ts";
import { nomeFilaMorta } from "../src/topologia.ts";
import type { Evento } from "../src/tipos.ts";
import {
  amostraEvento, ATRASOS_TESTE, contarMensagens, dorme, esperarAte, fecharAdmin, fecharBanco, novoGerente,
  opcoesBrokerEPg, pegarMensagens, prepararBanco, prepararBroker, purgarTudo, T, validador,
} from "./ambiente.ts";

const gerente = novoGerente();
const publicador = criarPublicador(gerente, validador);
let pool: Awaited<ReturnType<typeof prepararBanco>>;
const log: Record<string, unknown>[] = [];

before(async () => {
  if (opcoesBrokerEPg.skip !== false) return;
  await prepararBroker({ politicaSaga: POLITICA_SAGA_PADRAO });
  pool = await prepararBanco();
});
beforeEach(async () => {
  if (opcoesBrokerEPg.skip !== false) return;
  log.length = 0;
  await purgarTudo();
  await prepararBanco();
});
after(async () => { await gerente.fechar(); await fecharAdmin(); await fecharBanco(); });

/** Sobe os consumidores que falham, o coordenador, o serviço de compensação e o relay da caixa de saída. */
async function iniciar(o: {
  politica?: PoliticaSaga;
  falham?: ("cronograma" | "financeiro")[];
  compensadores?: Record<string, Compensador>;
  direto?: boolean;
}) {
  const politica = o.politica ?? POLITICA_SAGA_PADRAO;
  const recebidos: Record<string, string[]> = { cronograma: [], financeiro: [] };
  const falham = new Set(o.falham ?? ["cronograma", "financeiro"]);
  const parar: (() => Promise<void>)[] = [];

  for (const nome of ["cronograma", "financeiro"] as const) {
    const c = consumirEventos({
      gerente, fila: `diario.${nome}.events`, consumidor: nome, validador, atrasosMs: ATRASOS_TESTE, maxTentativas: 2, log: (r) => log.push(r),
      processar: async (e: Evento) => {
        if (e.type === "docentes.contrato_enviado" && falham.has(nome)) throw new Error(`${nome} não conseguiu reservar a agenda`);
        recebidos[nome].push(e.type);
      },
    });
    await c.pronto; parar.push(() => c.parar());
  }

  const coord = criarCoordenadorSaga({ gerente, topologia: T, politica, publicador, validador, registro: criarRegistroPg(pool), atrasosMs: ATRASOS_TESTE, maxTentativas: 2, log: (r) => log.push(r) });
  await coord.pronto; parar.push(() => coord.parar());

  const servico = criarServicoDeCompensacao({
    gerente, topologia: T, validador, emissor: "docentes", atrasosMs: ATRASOS_TESTE, maxTentativas: 3, log: (r) => log.push(r),
    registro: o.direto ? criarRegistroMemoria() : criarRegistroPg(pool),
    compensadores: o.compensadores ?? {},
    emitir: o.direto ? emitirDireto(publicador) : emitirPelaCaixaDeSaida(),
  });
  await servico.pronto; parar.push(() => servico.parar());

  const relay = criarRelay({ store: criarOutboxPg(pool), publicador, validador, intervaloMs: 50 });
  relay.iniciar(); parar.push(() => relay.parar());

  return { recebidos, encerrar: async () => { for (const p of parar.reverse()) await p(); } };
}

const contrato = (id = "00000000-0000-4000-8000-0000000000c1") =>
  amostraEvento("docentes.contrato_enviado", { contrato_id: id });

function compensadorPadrao(contagem: { n: number }, opcoes: { falharNaPrimeira?: boolean } = {}): Compensador {
  return async (original, pedido, ctx) => {
    contagem.n++;
    await ctx.tx!.query(
      "INSERT INTO estado_contrato (contrato_id, status) VALUES ($1, 'cancelado') ON CONFLICT (contrato_id) DO UPDATE SET status = 'cancelado'",
      [original.data.contrato_id],
    );
    if (opcoes.falharNaPrimeira && ctx.tentativa === 0) throw new Error("banco ocupado");
    return {
      data: {
        contrato_id: original.data.contrato_id,
        professor_id: original.data.professor_id,
        disciplina_id: original.data.disciplina_id,
        motivo: `falha em ${pedido.consumidor_falho}: ${pedido.motivo}`.slice(0, 300),
        cancelado_em: new Date().toISOString(),
      },
    };
  };
}

test("saga: dois consumidores críticos falham, e a compensação roda UMA vez e o evento compensatório chega a todos", opcoesBrokerEPg, async () => {
  const cont = { n: 0 };
  const s = await iniciar({ compensadores: { "docentes.contrato_enviado": compensadorPadrao(cont) } });
  try {
    const original = contrato();
    await pool.query("INSERT INTO estado_contrato VALUES ($1, 'enviado')", [original.data.contrato_id]);
    await publicador.publicar(original);

    await esperarAte(async () => (await pool.query("SELECT status FROM estado_contrato")).rows[0]?.status === "cancelado", 12_000);
    await esperarAte(() => s.recebidos.cronograma.includes("docentes.contrato_cancelado") && s.recebidos.financeiro.includes("docentes.contrato_cancelado"), 12_000);
    await dorme(500);

    assert.equal(cont.n, 1, "a compensação deveria rodar uma única vez");
    // as duas filas mortas guardam o original, para investigação
    assert.equal(await contarMensagens(nomeFilaMorta("diario.cronograma.events")), 1);
    assert.equal(await contarMensagens(nomeFilaMorta("diario.financeiro.events")), 1);
    // o evento compensatório também chega à fila do consumidor sem processo (comunicacao)
    assert.equal(await contarMensagens("diario.comunicacao.events"), 1);
    const [cancelado] = await pegarMensagens("diario.comunicacao.events");
    assert.equal(cancelado.corpo.type, "docentes.contrato_cancelado");
    assert.equal(cancelado.corpo.data.contrato_id, original.data.contrato_id);
    assert.match(cancelado.corpo.data.motivo, /não conseguiu reservar a agenda/);
    assert.ok(validador.validar(cancelado.corpo).ok);
    // nada ficou preso nas filas da saga
    for (const f of ["diario.saga.coordenador", "diario.docentes.compensacoes", nomeFilaMorta("diario.saga.coordenador"), nomeFilaMorta("diario.docentes.compensacoes")]) {
      assert.equal(await contarMensagens(f), 0, f);
    }
    // a compensação entrou na caixa de entrada com a chave do evento original
    const ids = (await pool.query("SELECT consumidor, evento_id FROM eventos_processados WHERE consumidor = 'docentes.compensacao'")).rows;
    assert.deepEqual(ids, [{ consumidor: "docentes.compensacao", evento_id: `compensar:${original.id}` }]);
    assert.ok(log.some((l) => l.evento === "saga_compensacao_pedida"));
  } finally { await s.encerrar(); }
});

test("saga: se o compensador falha no meio, o banco desfaz e a nova tentativa conclui; o evento sai uma vez", opcoesBrokerEPg, async () => {
  const cont = { n: 0 };
  const s = await iniciar({ compensadores: { "docentes.contrato_enviado": compensadorPadrao(cont, { falharNaPrimeira: true }) } });
  try {
    const original = contrato();
    await publicador.publicar(original);
    await esperarAte(() => s.recebidos.financeiro.includes("docentes.contrato_cancelado"), 15_000);
    await dorme(500);
    assert.ok(cont.n >= 2, "deveria ter tentado de novo");
    assert.equal((await pool.query("SELECT count(*)::int n FROM estado_contrato WHERE status = 'cancelado'")).rows[0].n, 1);
    assert.equal((await pool.query("SELECT count(*)::int n FROM outbox_eventos WHERE tipo = 'docentes.contrato_cancelado'")).rows[0].n, 1, "o evento compensatório deveria existir uma só vez");
    assert.equal(await contarMensagens("diario.comunicacao.events"), 1);
  } finally { await s.encerrar(); }
});

test("saga: evento sem política (ocorrencia_registrada) chega ao coordenador, que NÃO compensa", opcoesBrokerEPg, async () => {
  const cont = { n: 0 };
  const s = await iniciar({ compensadores: { "docentes.contrato_enviado": compensadorPadrao(cont) } });
  try {
    // injeta uma mensagem morta do financeiro, como se o consumidor tivesse esgotado as tentativas
    const e = amostraEvento("cronograma.ocorrencia_registrada");
    const { publicarCru } = await import("./ambiente.ts");
    await publicarCru("diario.dlx", "diario.financeiro.events", JSON.stringify(e), { messageId: e.id, type: e.type, headers: { "x-fila-origem": "diario.financeiro.events", "x-motivo": "tentativas_esgotadas", "x-erro": "x" } });
    await esperarAte(() => log.some((l) => l.evento === "saga_sem_politica"), 8000);
    await dorme(500);
    assert.equal(cont.n, 0);
    assert.equal(await contarMensagens("diario.docentes.compensacoes"), 0);
    assert.equal((await pool.query("SELECT count(*)::int n FROM outbox_eventos")).rows[0].n, 0);
    assert.equal(await contarMensagens("diario.saga.coordenador"), 0);
  } finally { await s.encerrar(); }
});

test("saga: consumidor que NÃO é crítico falha, e o coordenador nem recebe a mensagem", opcoesBrokerEPg, async () => {
  const politica: PoliticaSaga = { "docentes.contrato_enviado": { consumidoresCriticos: ["financeiro"] } };
  await prepararBroker({ politicaSaga: politica });
  const cont = { n: 0 };
  const s = await iniciar({ politica, falham: ["cronograma"], compensadores: { "docentes.contrato_enviado": compensadorPadrao(cont) } });
  try {
    await publicador.publicar(contrato());
    await esperarAte(async () => (await contarMensagens(nomeFilaMorta("diario.cronograma.events"))) === 1, 10_000);
    await dorme(800);
    assert.equal(cont.n, 0, "falha de consumidor não crítico não deveria compensar");
    assert.equal(await contarMensagens("diario.saga.coordenador"), 0);
    assert.ok(!log.some((l) => l.evento === "saga_compensacao_pedida"));
  } finally {
    await s.encerrar();
    await prepararBroker({ politicaSaga: POLITICA_SAGA_PADRAO });
  }
});

test("saga: sem compensador registrado, o pedido vai para a fila morta da compensação e nada é emitido", opcoesBrokerEPg, async () => {
  const s = await iniciar({ compensadores: {} });
  try {
    await publicador.publicar(contrato());
    await esperarAte(async () => (await contarMensagens(nomeFilaMorta("diario.docentes.compensacoes"))) >= 1, 12_000);
    const [m] = await pegarMensagens(nomeFilaMorta("diario.docentes.compensacoes"));
    assert.equal(m.headers["x-motivo"], "nao_recuperavel");
    assert.match(String(m.headers["x-erro"]), /sem compensador registrado/);
    assert.equal((await pool.query("SELECT count(*)::int n FROM outbox_eventos")).rows[0].n, 0);
  } finally { await s.encerrar(); }
});

test("compensador que monta evento fora do contrato é recusado e nada é emitido", opcoesBrokerEPg, async () => {
  const ruim: Compensador = async () => ({ data: { contrato_id: "nao-e-uuid" } });
  const s = await iniciar({ compensadores: { "docentes.contrato_enviado": ruim } });
  try {
    await publicador.publicar(contrato());
    await esperarAte(async () => (await contarMensagens(nomeFilaMorta("diario.docentes.compensacoes"))) >= 1, 12_000);
    assert.match(String((await pegarMensagens(nomeFilaMorta("diario.docentes.compensacoes")))[0].headers["x-erro"]), /fora do contrato/);
    assert.equal((await pool.query("SELECT count(*)::int n FROM outbox_eventos")).rows[0].n, 0);
  } finally { await s.encerrar(); }
});

test("emissão direta (sem banco): o evento compensatório sai pelo publicador", opcoesBrokerEPg, async () => {
  const direto: Compensador = async (original, pedido) => ({
    data: { contrato_id: original.data.contrato_id, professor_id: original.data.professor_id, disciplina_id: original.data.disciplina_id, motivo: pedido.motivo, cancelado_em: new Date().toISOString() },
  });
  const s = await iniciar({ direto: true, compensadores: { "docentes.contrato_enviado": direto } });
  try {
    await publicador.publicar(contrato());
    await esperarAte(() => s.recebidos.financeiro.includes("docentes.contrato_cancelado"), 12_000);
    await dorme(300);
    assert.equal(await contarMensagens("diario.comunicacao.events"), 1);
  } finally { await s.encerrar(); }
});
