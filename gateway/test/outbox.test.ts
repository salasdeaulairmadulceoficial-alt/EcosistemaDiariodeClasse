import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { consumirEventos } from "../src/consumidor.ts";
import { criarGerente } from "../src/conexao.ts";
import { criarOutboxPg, criarRelay } from "../src/outbox.ts";
import type { OutboxStore } from "../src/outbox.ts";
import { criarRegistroPg } from "../src/processados.ts";
import { criarPublicador } from "../src/publicador.ts";
import { T } from "./ambiente.ts";
import {
  amostraEvento, ATOR, ATRASOS_TESTE, contarMensagens, dorme, esperarAte, fecharAdmin, fecharBanco, novoGerente,
  opcoesBrokerEPg, prepararBanco, prepararBroker, purgarTudo, TENANT, validador,
} from "./ambiente.ts";

const gerente = novoGerente();
const publicador = criarPublicador(gerente, validador);
let pool: Awaited<ReturnType<typeof prepararBanco>>;
const FILA = "diario.docentes.events";

before(async () => {
  if (opcoesBrokerEPg.skip !== false) return;
  await prepararBroker();
  pool = await prepararBanco();
});
beforeEach(async () => {
  if (opcoesBrokerEPg.skip !== false) return;
  await purgarTudo();
  await prepararBanco();
});
after(async () => { await gerente.fechar(); await fecharAdmin(); await fecharBanco(); });

const emitir = async (tipo: string, c: { query: typeof pool.query } = pool): Promise<string> => {
  const r = await c.query("SELECT public.emitir_evento($1, $2, $3, $4::jsonb) AS id", [tipo, TENANT, ATOR, JSON.stringify(amostraEvento(tipo).data)]);
  return r.rows[0].id as string;
};
const n = async (sql: string) => (await pool.query(sql)).rows[0].n as number;
const novoRelay = (extra: Record<string, unknown> = {}, store: OutboxStore = criarOutboxPg(pool), pub = publicador) =>
  criarRelay({ store, publicador: pub, validador, ...extra });

// ------------------------------------------------------------------ emitir_evento
test("emitir_evento grava um envelope válido pelo contrato, com a mesma id da linha", opcoesBrokerEPg, async () => {
  const id = await emitir("docentes.contrato_enviado");
  const { rows } = await pool.query("SELECT id, tipo, envelope FROM outbox_eventos");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  assert.equal(rows[0].envelope.id, id);
  assert.equal(rows[0].envelope.version, 1);
  assert.equal(rows[0].envelope.tenant_id, TENANT);
  const v = validador.validar(rows[0].envelope);
  assert.ok(v.ok, v.ok ? "" : v.erro);
});

test("atômico: se a transação de negócio desfaz, o evento também não existe", opcoesBrokerEPg, async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO estado_contrato VALUES ('c1', 'enviado')");
    await emitir("docentes.contrato_enviado", c);
    await c.query("ROLLBACK");
  } finally { c.release(); }
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos"), 0);
  assert.equal(await n("SELECT count(*)::int n FROM estado_contrato"), 0);

  const c2 = await pool.connect();
  try {
    await c2.query("BEGIN");
    await c2.query("INSERT INTO estado_contrato VALUES ('c2', 'enviado')");
    await emitir("docentes.contrato_enviado", c2);
    await c2.query("COMMIT");
  } finally { c2.release(); }
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos"), 1);
  assert.equal(await n("SELECT count(*)::int n FROM estado_contrato"), 1);
});

test("emitir_evento recusa tipo mal formado e data que não é objeto", opcoesBrokerEPg, async () => {
  for (const [tipo, data] of [["Docentes.X", "{}"], ["semponto", "{}"], ["a.b.c", "{}"], ["", "{}"], ["docentes.x", "[]"], ["docentes.x", "null"], ["docentes.x", '"texto"']]) {
    await assert.rejects(pool.query("SELECT public.emitir_evento($1, $2, $3, $4::jsonb)", [tipo, TENANT, ATOR, data]), /./, `${tipo} / ${data}`);
  }
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos"), 0);
});

test("permissões: usuário logado não lê nem forja evento; a chave de serviço consegue operar", opcoesBrokerEPg, async () => {
  await emitir("docentes.contrato_enviado");
  const c = await pool.connect();
  try {
    await c.query("SET ROLE authenticated");
    await assert.rejects(c.query("SELECT * FROM outbox_eventos"), /permission denied/);
    await assert.rejects(c.query("SELECT * FROM eventos_processados"), /permission denied/);
    await assert.rejects(c.query("SELECT public.emitir_evento('docentes.contrato_enviado', $1, $2, '{}'::jsonb)", [TENANT, ATOR]), /permission denied/);
    await assert.rejects(c.query("SELECT * FROM public.outbox_reservar()"), /permission denied/);
    await assert.rejects(c.query("SELECT public.outbox_confirmar(ARRAY[gen_random_uuid()])"), /permission denied/);
    await c.query("RESET ROLE");
    await c.query("SET ROLE anon");
    await assert.rejects(c.query("SELECT * FROM public.outbox_reservar()"), /permission denied/);
    await c.query("RESET ROLE");
    await c.query("SET ROLE service_role");
    const r = await c.query("SELECT * FROM public.outbox_reservar(10, 30)");
    assert.equal(r.rows.length, 1);
  } finally { await c.query("RESET ROLE").catch(() => {}); c.release(); }
});

// ------------------------------------------------------------------ reserva, falha, limpeza
test("dois relays ao mesmo tempo nunca recebem a mesma linha (SKIP LOCKED)", opcoesBrokerEPg, async () => {
  await pool.query("INSERT INTO outbox_eventos (id, tipo, envelope) SELECT gen_random_uuid(), 'x.y', '{}'::jsonb FROM generate_series(1, 100)");
  const a = await pool.connect(), b = await pool.connect();
  try {
    await a.query("BEGIN"); await b.query("BEGIN");
    const ra = await a.query("SELECT id FROM public.outbox_reservar(60, 30)");
    const rb = await b.query("SELECT id FROM public.outbox_reservar(60, 30)"); // roda com as 60 de A ainda travadas
    const ida = new Set(ra.rows.map((x) => x.id)), idb = rb.rows.map((x) => x.id);
    assert.equal(ra.rows.length, 60);
    assert.equal(rb.rows.length, 40);
    assert.ok(idb.every((i) => !ida.has(i)), "linha entregue a dois relays");
    await a.query("COMMIT"); await b.query("COMMIT");
  } finally { a.release(); b.release(); }
});

test("a reserva vence sozinha: se o relay cair, outro assume depois do prazo", opcoesBrokerEPg, async () => {
  for (let i = 0; i < 3; i++) await emitir("docentes.contrato_enviado");
  assert.equal((await pool.query("SELECT * FROM outbox_reservar(10, 1)")).rows.length, 3);
  assert.equal((await pool.query("SELECT * FROM outbox_reservar(10, 1)")).rows.length, 0, "reserva ainda valendo");
  await dorme(1200);
  assert.equal((await pool.query("SELECT * FROM outbox_reservar(10, 30)")).rows.length, 3);
});

test("falha: espera cresce, ao chegar no máximo a linha PARA, e 'definitivo' para na hora", opcoesBrokerEPg, async () => {
  const id = await emitir("docentes.contrato_enviado");
  await pool.query("SELECT outbox_falhou($1, 'erro 1', 3, false)", [id]);
  let r = (await pool.query("SELECT tentativas, ultimo_erro, parado_em, extract(epoch from reservado_ate - now()) AS espera FROM outbox_eventos")).rows[0];
  assert.equal(r.tentativas, 1);
  assert.equal(r.ultimo_erro, "erro 1");
  assert.equal(r.parado_em, null);
  assert.ok(r.espera > 3 && r.espera <= 5.1, `espera ${r.espera}`);
  await pool.query("SELECT outbox_falhou($1, 'erro 2', 3, false)", [id]);
  r = (await pool.query("SELECT extract(epoch from reservado_ate - now()) AS espera FROM outbox_eventos")).rows[0];
  assert.ok(r.espera > 8 && r.espera <= 10.1, `espera ${r.espera}`);
  await pool.query("SELECT outbox_falhou($1, 'erro 3', 3, false)", [id]);
  r = (await pool.query("SELECT tentativas, parado_em FROM outbox_eventos")).rows[0];
  assert.equal(r.tentativas, 3);
  assert.ok(r.parado_em);
  await pool.query("UPDATE outbox_eventos SET reservado_ate = NULL");
  assert.equal((await pool.query("SELECT * FROM outbox_reservar(10, 30)")).rows.length, 0, "linha parada não pode voltar");
  const resumo = (await pool.query("SELECT * FROM outbox_resumo()")).rows[0];
  assert.equal(Number(resumo.parados), 1);
  assert.equal(Number(resumo.pendentes), 0);

  const id2 = await emitir("docentes.contrato_enviado");
  await pool.query("SELECT outbox_falhou($1, 'fora do contrato', 10, true)", [id2]);
  assert.ok((await pool.query("SELECT parado_em FROM outbox_eventos WHERE id = $1", [id2])).rows[0].parado_em);
});

test("confirmar marca como enviado; limpar apaga só o que já foi enviado", opcoesBrokerEPg, async () => {
  const a = await emitir("docentes.contrato_enviado"), b = await emitir("docentes.contrato_enviado");
  assert.equal((await pool.query("SELECT outbox_confirmar(ARRAY[$1]::uuid[]) AS n", [a])).rows[0].n, 1);
  assert.equal((await pool.query("SELECT outbox_confirmar(ARRAY[$1]::uuid[]) AS n", [a])).rows[0].n, 0, "confirmar duas vezes não conta de novo");
  assert.equal((await pool.query("SELECT outbox_limpar(0) AS n")).rows[0].n, 1);
  const sobrou = (await pool.query("SELECT id FROM outbox_eventos")).rows.map((r) => r.id);
  assert.deepEqual(sobrou, [b]);
});

// ------------------------------------------------------------------ relay
test("relay: publica no RabbitMQ, cada evento na fila certa, e marca como enviado", opcoesBrokerEPg, async () => {
  const tipos = ["cronograma.sequencia_salva", "docentes.contrato_enviado", "avaliacao.nota_lancada"];
  const ids = [];
  for (const t of tipos) ids.push(await emitir(t));
  const r = await novoRelay().rodarUmaVez();
  assert.deepEqual(r, { enviados: 3, falhas: 0, parados: 0 });
  const esperado = new Map<string, number>();
  for (const t of tipos) for (const c of T.eventos[t].consumidores) esperado.set(`diario.${c}.events`, (esperado.get(`diario.${c}.events`) ?? 0) + 1);
  for (const f of T.filasEventos) assert.equal(await contarMensagens(f.nome), esperado.get(f.nome) ?? 0, f.nome);
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos WHERE enviado_em IS NOT NULL"), 3);
  const resumo = (await pool.query("SELECT * FROM outbox_resumo()")).rows[0];
  assert.equal(Number(resumo.pendentes), 0);
  assert.equal((await novoRelay().rodarUmaVez()).enviados, 0);
});

test("relay cai entre publicar e confirmar: o evento sai duas vezes, e o consumidor só age uma vez", opcoesBrokerEPg, async () => {
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await emitir("cronograma.sequencia_salva"));
  const real = criarOutboxPg(pool);
  let confirmacoes = 0;
  const store: OutboxStore = { ...real, async confirmar(x) { if (confirmacoes++ === 0) throw new Error("relay morreu"); return real.confirmar(x); } };
  await assert.rejects(novoRelay({}, store).rodarUmaVez(), /relay morreu/);
  assert.equal(await contarMensagens(FILA), 3);
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos WHERE enviado_em IS NOT NULL"), 0);

  await pool.query("UPDATE outbox_eventos SET reservado_ate = now() - interval '1 second'"); // a reserva venceu
  assert.equal((await novoRelay({}, store).rodarUmaVez()).enviados, 3);
  assert.equal(await contarMensagens(FILA), 6, "as 3 duplicatas deveriam estar no broker");

  const c = consumirEventos({
    gerente, fila: FILA, consumidor: "docentes", validador, atrasosMs: ATRASOS_TESTE, registro: criarRegistroPg(pool),
    processar: async (e, ctx) => { await ctx.tx!.query("INSERT INTO efeitos (id) VALUES ($1)", [e.id]); },
  });
  try {
    await c.pronto;
    await esperarAte(async () => (await contarMensagens(FILA)) === 0 && c.emProcessamento() === 0);
    await dorme(300);
    const efeitos = (await pool.query("SELECT id FROM efeitos")).rows.map((r) => r.id).sort();
    assert.deepEqual(efeitos, [...ids].sort());
  } finally { await c.parar(); }
});

test("RabbitMQ fora do ar: nada se perde, as linhas voltam e saem quando o broker volta", opcoesBrokerEPg, async () => {
  const ids = [];
  for (let i = 0; i < 3; i++) { ids.push(await emitir("cronograma.sequencia_salva")); await dorme(5); }
  const gMorto = criarGerente("amqp://guest:guest@127.0.0.1:5999/%2Fteste", { esperaMaxMs: 300, atrasoInicialMs: 50 });
  const r1 = await novoRelay({}, criarOutboxPg(pool), criarPublicador(gMorto, validador)).rodarUmaVez();
  await gMorto.fechar();
  assert.deepEqual(r1, { enviados: 0, falhas: 1, parados: 0 });
  const linhas = (await pool.query("SELECT id, tentativas, ultimo_erro, reservado_ate FROM outbox_eventos ORDER BY criado_em, id")).rows;
  assert.equal(linhas[0].tentativas, 1);
  assert.match(linhas[0].ultimo_erro, /indisponível/);
  assert.ok(linhas[0].reservado_ate, "a primeira entra em espera");
  for (const l of linhas.slice(1)) { assert.equal(l.tentativas, 0); assert.equal(l.reservado_ate, null, "as outras deveriam ter sido devolvidas"); }

  const r2 = await novoRelay().rodarUmaVez(); // broker de volta: as 2 devolvidas saem, a 1ª ainda espera
  assert.equal(r2.enviados, 2);
  await pool.query("UPDATE outbox_eventos SET reservado_ate = now() - interval '1 second' WHERE enviado_em IS NULL");
  assert.equal((await novoRelay().rodarUmaVez()).enviados, 1);
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos WHERE enviado_em IS NOT NULL"), 3);
  assert.equal(await contarMensagens(FILA), 3);
});

test("evento fora do contrato é parado e NÃO trava os outros", opcoesBrokerEPg, async () => {
  await pool.query(`INSERT INTO outbox_eventos (id, tipo, envelope) VALUES (gen_random_uuid(), 'docentes.contrato_enviado', '{"type":"docentes.contrato_enviado","data":{}}')`);
  await emitir("cronograma.sequencia_salva");
  const r = await novoRelay().rodarUmaVez();
  assert.deepEqual(r, { enviados: 1, falhas: 0, parados: 1 });
  const ruim = (await pool.query("SELECT parado_em, ultimo_erro, tentativas FROM outbox_eventos WHERE enviado_em IS NULL")).rows[0];
  assert.ok(ruim.parado_em);
  assert.match(ruim.ultimo_erro, /fora do contrato/);
  assert.equal((await novoRelay().rodarUmaVez()).enviados, 0, "não repete o que está parado");
  assert.equal(Number((await pool.query("SELECT * FROM outbox_resumo()")).rows[0].parados), 1);
});

test("a ordem de criação é mantida na entrega (um relay, um consumidor)", opcoesBrokerEPg, async () => {
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) ids.push(await emitir("cronograma.sequencia_salva"));
  await novoRelay().rodarUmaVez();
  const chegada: string[] = [];
  const c = consumirEventos({ gerente, fila: FILA, consumidor: "docentes", validador, prefetch: 1, atrasosMs: ATRASOS_TESTE, processar: async (e) => { chegada.push(e.id); } });
  try {
    await c.pronto;
    await esperarAte(() => chegada.length === 20);
    assert.deepEqual(chegada, ids);
  } finally { await c.parar(); }
});

test("lote menor que o total: o laço continua sozinho até esvaziar, e parar() encerra", opcoesBrokerEPg, async () => {
  for (let i = 0; i < 5; i++) await emitir("cronograma.sequencia_salva");
  const relay = novoRelay({ lote: 2, intervaloMs: 50 });
  relay.iniciar();
  await esperarAte(async () => (await n("SELECT count(*)::int n FROM outbox_eventos WHERE enviado_em IS NOT NULL")) === 5, 8000);
  await emitir("cronograma.sequencia_salva"); // chega depois do início
  await esperarAte(async () => (await n("SELECT count(*)::int n FROM outbox_eventos WHERE enviado_em IS NOT NULL")) === 6, 8000);
  await relay.parar();
  await emitir("cronograma.sequencia_salva");
  await dorme(300);
  assert.equal(await n("SELECT count(*)::int n FROM outbox_eventos WHERE enviado_em IS NULL"), 1, "depois de parar, não envia mais");
});
