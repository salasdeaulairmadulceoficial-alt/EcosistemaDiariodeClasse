import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import amqp from "amqplib";
import { consumirEventos } from "../src/consumidor.ts";
import { reprocessarFilaMorta } from "../src/fila-morta.ts";
import { criarPublicador } from "../src/publicador.ts";
import { nomeFilaMorta } from "../src/topologia.ts";
import {
  amostraEvento, AMQP_URL, ATRASOS_TESTE, ATOR, contarMensagens, dorme, esperarAte, fecharAdmin, fecharBanco, NOME_BANCO,
  novoGerente, opcoesBroker, opcoesBrokerEPg, PG_ADMIN_URL, pegarMensagens, prepararBanco, prepararBroker, publicarCru, purgarTudo,
  TENANT, validador,
} from "./ambiente.ts";

const gerente = novoGerente();
const publicador = criarPublicador(gerente, validador);
let pool: Awaited<ReturnType<typeof prepararBanco>>;
const TEM_CTL = spawnSync("rabbitmqctl", ["--version"]).status === 0;

before(async () => {
  if (opcoesBroker.skip !== false) return;
  await prepararBroker();
  if (opcoesBrokerEPg.skip === false) pool = await prepararBanco();
});
beforeEach(async () => { if (opcoesBroker.skip === false) await purgarTudo(); if (opcoesBrokerEPg.skip === false) await prepararBanco(); });
after(async () => { await gerente.fechar(); await fecharAdmin(); await fecharBanco(); });

test("fila morta: reprocessar devolve a mensagem à fila de origem, sem as marcas de morte, e ela é tratada", opcoesBroker, async () => {
  const e = amostraEvento("cronograma.sequencia_salva");
  await publicarCru("diario.dlx", "diario.docentes.events", JSON.stringify(e), {
    messageId: e.id, type: e.type,
    headers: { "x-motivo": "tentativas_esgotadas", "x-erro": "banco fora", "x-tentativas": 4, "x-fila-origem": "diario.docentes.events", "x-morreu-em": "2026-11-12T10:00:00Z", "x-request-id": "req-12345678" },
  });
  assert.equal(await contarMensagens(nomeFilaMorta("diario.docentes.events")), 1);

  const c = await amqp.connect(AMQP_URL);
  const ch = await c.createConfirmChannel();
  assert.equal(await reprocessarFilaMorta(ch, "diario.docentes.events"), 1);
  await ch.close(); await c.close();
  assert.equal(await contarMensagens(nomeFilaMorta("diario.docentes.events")), 0);

  const vistos: { tentativa: number; id: string }[] = [];
  const consumidor = consumirEventos({
    gerente, fila: "diario.docentes.events", consumidor: "docentes", validador, atrasosMs: ATRASOS_TESTE,
    processar: async (ev, ctx) => { vistos.push({ tentativa: ctx.tentativa, id: ev.id }); expect(ctx.headers); },
  });
  function expect(h: Record<string, unknown>) {
    assert.equal(h["x-motivo"], undefined);
    assert.equal(h["x-erro"], undefined);
    assert.equal(h["x-fila-origem"], undefined);
    assert.equal(h["x-request-id"], "req-12345678", "os demais cabeçalhos ficam");
  }
  try {
    await consumidor.pronto;
    await esperarAte(() => vistos.length === 1);
    assert.deepEqual(vistos[0], { tentativa: 0, id: e.id }, "a contagem de tentativas recomeça do zero");
  } finally { await consumidor.parar(); }
});

test("fila morta: respeita o máximo e nunca perde mensagem", opcoesBroker, async () => {
  for (let i = 0; i < 5; i++) {
    const e = amostraEvento("cronograma.sequencia_salva");
    await publicarCru("diario.dlx", "diario.docentes.events", JSON.stringify(e), { messageId: e.id, headers: { "x-motivo": "tentativas_esgotadas" } });
  }
  const c = await amqp.connect(AMQP_URL);
  const ch = await c.createConfirmChannel();
  assert.equal(await reprocessarFilaMorta(ch, "diario.docentes.events", { max: 3 }), 3);
  await ch.close(); await c.close();
  assert.equal(await contarMensagens(nomeFilaMorta("diario.docentes.events")), 2);
  assert.equal(await contarMensagens("diario.docentes.events"), 3);
});

test("processo do relay: publica o que está na caixa de saída e encerra limpo ao receber SIGTERM", opcoesBrokerEPg, async () => {
  const url = new URL(PG_ADMIN_URL); url.pathname = `/${NOME_BANCO}`;
  const rel = spawn("node", ["--experimental-strip-types", "--no-warnings", "src/relay-processo.ts"], {
    env: { ...process.env, AMQP_URL, DATABASE_URL: url.toString(), RELAY_INTERVALO_MS: "50" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let saida = "";
  rel.stdout!.on("data", (d) => (saida += d)); rel.stderr!.on("data", (d) => (saida += d));
  try {
    await esperarAte(() => saida.includes("relay_iniciado"), 8000);
    const ev = amostraEvento("cronograma.sequencia_salva");
    const r = await pool.query("SELECT public.emitir_evento($1, $2, $3, $4::jsonb) AS id", [ev.type, TENANT, ATOR, JSON.stringify(ev.data)]);
    await esperarAte(async () => (await contarMensagens("diario.docentes.events")) === 1, 8000);
    await esperarAte(async () => (await pool.query("SELECT enviado_em FROM outbox_eventos WHERE id = $1", [r.rows[0].id])).rows[0].enviado_em !== null, 8000);
    rel.kill("SIGTERM");
    const [codigo] = (await once(rel, "exit")) as [number | null];
    assert.equal(codigo, 0, `saída esperada 0, veio ${codigo}\n${saida}`);
    assert.match(saida, /relay_encerrado/);
  } finally { rel.kill(); }
});

test("scripts: declarar roda duas vezes sem erro e cria as 70 filas do contrato; provisionar imprime um usuário por serviço", { skip: opcoesBroker.skip !== false ? opcoesBroker.skip : TEM_CTL ? false : "rabbitmqctl indisponível" }, async () => {
  const vhost = "/verificacao";
  const ctl = (...a: string[]) => execFileSync("rabbitmqctl", ["-q", ...a], { stdio: "pipe" }).toString();
  try { ctl("delete_vhost", vhost); } catch { /* não existia */ }
  ctl("add_vhost", vhost);
  ctl("set_permissions", "-p", vhost, "guest", ".*", ".*", ".*");
  try {
    const rodar = () => spawnSync("node", ["--experimental-strip-types", "--no-warnings", "src/declarar.ts"], {
      env: { ...process.env, AMQP_ADMIN_URL: "amqp://guest:guest@127.0.0.1:5672/%2Fverificacao" }, encoding: "utf8",
    });
    const a = rodar(), b = rodar();
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, "rodar de novo não pode dar erro: " + b.stderr);
    assert.match(a.stdout, /14 filas principais/);
    const filas = ctl("list_queues", "-p", vhost, "name").split("\n").map((x) => x.trim()).filter((x) => x && x !== "name");
    assert.equal(filas.length, 70, filas.join(", "));
    for (const esperada of ["diario.docentes.events", "diario.docentes.events.dlq", "diario.docentes.events.retry.30000ms", "diario.docentes.compensacoes", "diario.saga.coordenador", "diario.rpa.tasks"]) {
      assert.ok(filas.includes(esperada), `faltou ${esperada}`);
    }
    const p = spawnSync("node", ["--experimental-strip-types", "--no-warnings", "rabbitmq/provisionar.ts", "/diario"], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.equal((p.stdout.match(/add_user/g) ?? []).length, 8 + 2, "8 serviços + administrador + relay");
    assert.ok(!/senha-de-teste|guest/.test(p.stdout), "não pode imprimir senha");
  } finally { try { ctl("delete_vhost", vhost); } catch { /* ok */ } }
});
