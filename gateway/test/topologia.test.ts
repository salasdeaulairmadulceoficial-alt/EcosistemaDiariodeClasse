import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import amqp from "amqplib";
import { criarGerente } from "../src/conexao.ts";
import { criarPublicador } from "../src/publicador.ts";
import { criarEvento } from "../src/evento.ts";
import { ErroEventoInvalido } from "../src/tipos.ts";
import { nomeFilaMorta, nomeFilaRetry } from "../src/topologia.ts";
import {
  amostraEvento, AMQP_URL, ATRASOS_TESTE, ATOR, contarMensagens, fecharAdmin, nomesDeFilas, novoGerente,
  opcoesBroker, prepararBroker, purgarTudo, T, TENANT, validador,
} from "./ambiente.ts";

const gerente = novoGerente();
const publicador = criarPublicador(gerente, validador);
before(async () => { if (opcoesBroker.skip === false) await prepararBroker(); });
after(async () => { await gerente.fechar(); await fecharAdmin(); });

// ------------------------------------------------------------------ contrato (sem broker)
test("o contrato gera 16 eventos, 6 filas de eventos e o validador compila todos", () => {
  assert.equal(Object.keys(T.eventos).length, 16);
  assert.equal(validador.tipos().length, 16);
  assert.equal(T.filasEventos.length, 6);
  assert.deepEqual(T.filasEventos.map((f) => f.nome), [
    "diario.comunicacao.events", "diario.cronograma.events", "diario.diplomas.events",
    "diario.docentes.events", "diario.financeiro.events", "diario.relatorios.events",
  ]);
});

test("cada um dos 16 eventos aceita uma amostra montada do próprio schema", () => {
  for (const tipo of Object.keys(T.eventos)) {
    const r = validador.validar(amostraEvento(tipo));
    assert.ok(r.ok, `${tipo}: ${r.ok ? "" : r.erro}`);
  }
});

test("validador recusa: campo faltando, campo a mais, UUID ruim, versão errada, tipo desconhecido, corpo que não é objeto", () => {
  const bom = amostraEvento("docentes.contrato_enviado");
  const sem = structuredClone(bom) as any; delete sem.data.professor_id;
  const extra = structuredClone(bom) as any; extra.data.campo_novo = 1;
  const uuid = structuredClone(bom) as any; uuid.data.contrato_id = "123";
  const versao = { ...bom, version: 2 };
  const envelopeExtra = { ...bom, extra: true };
  const tipoErrado = { ...bom, type: "docentes.nao_existe" };
  for (const [nome, v] of Object.entries({ sem, extra, uuid, versao, envelopeExtra, tipoErrado, array: [], nulo: null, texto: "x" })) {
    assert.equal(validador.validar(v).ok, false, nome);
  }
  assert.equal(validador.validar(bom).ok, true);
});

test("o compensatório novo tem schema próprio e exige motivo", () => {
  const e = amostraEvento("docentes.contrato_cancelado") as any;
  assert.ok(e.data.motivo && e.data.cancelado_em);
  delete e.data.motivo;
  assert.equal(validador.validar(e).ok, false);
});

// ------------------------------------------------------------------ broker
test("topologia: declarar de novo não dá erro e todas as filas existem", opcoesBroker, async () => {
  const c = await amqp.connect(AMQP_URL);
  const ch = await c.createConfirmChannel();
  const { declararTopologia } = await import("../src/topologia.ts");
  await declararTopologia(ch, T, { atrasosMs: ATRASOS_TESTE });
  await declararTopologia(ch, T, { atrasosMs: ATRASOS_TESTE });
  await ch.close(); await c.close();
  for (const n of nomesDeFilas()) assert.equal(await contarMensagens(n), 0, n);
});

test("fila de retry vence sozinha e a mensagem volta para a fila principal", opcoesBroker, async () => {
  await purgarTudo();
  const c = await amqp.connect(AMQP_URL);
  const ch = await c.createConfirmChannel();
  const retry = nomeFilaRetry("diario.docentes.events", ATRASOS_TESTE[0]);
  ch.sendToQueue(retry, Buffer.from("{}"), { persistent: true });
  await ch.waitForConfirms();
  assert.equal(await contarMensagens(retry), 1);
  await new Promise((r) => setTimeout(r, ATRASOS_TESTE[0] + 400));
  assert.equal(await contarMensagens(retry), 0);
  assert.equal(await contarMensagens("diario.docentes.events"), 1);
  await c.close();
  await purgarTudo();
});

test("roteamento: cada um dos 16 eventos chega exatamente nas filas dos consumidores do contrato", opcoesBroker, async () => {
  for (const [tipo, info] of Object.entries(T.eventos)) {
    await purgarTudo();
    await publicador.publicar(amostraEvento(tipo));
    const esperadas = new Set(info.consumidores.map((c) => `diario.${c}.events`));
    for (const f of T.filasEventos) {
      assert.equal(await contarMensagens(f.nome), esperadas.has(f.nome) ? 1 : 0, `${tipo} -> ${f.nome}`);
    }
  }
  await purgarTudo();
});

test("evento sem consumidor (plataforma.backup_concluido) é publicado sem erro e não vai a fila nenhuma", opcoesBroker, async () => {
  await purgarTudo();
  await publicador.publicar(amostraEvento("plataforma.backup_concluido"));
  for (const n of nomesDeFilas()) assert.equal(await contarMensagens(n), 0, n);
});

test("a mensagem sai persistente, com id, tipo e chave de roteamento do contrato", opcoesBroker, async () => {
  await purgarTudo();
  const e = amostraEvento("cronograma.sequencia_salva");
  await publicador.publicar(e, { requestId: "req-abc-12345" });
  const c = await amqp.connect(AMQP_URL);
  const ch = await c.createChannel();
  const m = await ch.get("diario.docentes.events", { noAck: true });
  assert.ok(m);
  assert.equal(m.properties.deliveryMode, 2);
  assert.equal(m.properties.messageId, e.id);
  assert.equal(m.properties.type, e.type);
  assert.equal(m.properties.contentType, "application/json");
  assert.equal(m.fields.routingKey, "cronograma.sequencia_salva");
  assert.equal(m.properties.headers?.["x-request-id"], "req-abc-12345");
  assert.deepEqual(JSON.parse(m.content.toString()), e);
  await c.close();
});

test("evento fora do contrato é recusado ANTES de ir ao broker", opcoesBroker, async () => {
  await purgarTudo();
  const ruim = criarEvento("docentes.contrato_enviado", { contrato_id: "nao-e-uuid" } as any, { tenantId: TENANT, actorId: ATOR });
  await assert.rejects(publicador.publicar(ruim), (e: unknown) => e instanceof ErroEventoInvalido && /docentes\.contrato_enviado/.test(String((e as Error).message)));
  for (const n of nomesDeFilas()) assert.equal(await contarMensagens(n), 0, n);
});

test("publicar com o RabbitMQ fora do ar falha rápido, sem ficar preso", async () => {
  const g = criarGerente("amqp://guest:guest@127.0.0.1:5999/%2Fteste", { esperaMaxMs: 500, atrasoInicialMs: 50 });
  const p = criarPublicador(g, validador);
  const inicio = Date.now();
  await assert.rejects(p.publicar(amostraEvento("diplomas.status_alterado")), /indisponível/);
  assert.ok(Date.now() - inicio < 2500, "demorou demais para desistir");
  await g.fechar();
});
