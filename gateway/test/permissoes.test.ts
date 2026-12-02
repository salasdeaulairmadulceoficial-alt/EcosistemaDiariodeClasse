// Prova, contra o RabbitMQ de verdade, que um usuário por serviço, com as permissões geradas por
// src/permissoes.ts, consegue trabalhar e NÃO consegue sair do próprio papel.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { after, before, beforeEach, test } from "node:test";
import amqp from "amqplib";
import { consumirEventos } from "../src/consumidor.ts";
import { comandosRabbitmqctl, permissoesPorServico, servicosDaTopologia } from "../src/permissoes.ts";
import { criarPublicador } from "../src/publicador.ts";
import { criarGerente } from "../src/conexao.ts";
import { nomeFilaMorta } from "../src/topologia.ts";
import {
  amostraEvento, ATRASOS_TESTE, contarMensagens, dorme, esperarAte, fecharAdmin, novoGerente, opcoesBroker,
  prepararBroker, publicarCru, purgarTudo, T, validador,
} from "./ambiente.ts";

const TEM_CTL = spawnSync("rabbitmqctl", ["--version"]).status === 0;
const opcoes = { skip: opcoesBroker.skip !== false ? opcoesBroker.skip : TEM_CTL ? false : "rabbitmqctl indisponível" };
const VHOST = "/teste";
const SENHA = "senha-de-teste-123";
const URL_DOCENTES = `amqp://svc-docentes:${SENHA}@127.0.0.1:5672/%2Fteste`;
const ctl = (...args: string[]) => execFileSync("rabbitmqctl", ["-q", ...args], { stdio: "pipe" });
const admin = novoGerente();
const publicadorAdmin = criarPublicador(admin, validador);

before(async () => {
  if (opcoes.skip !== false) return;
  await prepararBroker();
  try { ctl("delete_user", "svc-docentes"); } catch { /* não existia */ }
  const p = permissoesPorServico(T).find((x) => x.servico === "docentes")!;
  ctl("add_user", p.usuario, SENHA);
  ctl("set_permissions", "-p", VHOST, p.usuario, p.configure, p.write, p.read);
  ctl("set_topic_permissions", "-p", VHOST, p.usuario, "diario.events", p.chavesEventos, "^$");
});
beforeEach(async () => { if (opcoes.skip === false) await purgarTudo(); });
after(async () => {
  await admin.fechar(); await fecharAdmin();
  if (opcoes.skip === false) try { ctl("delete_user", "svc-docentes"); } catch { /* ok */ }
});

/** Espera uma recusa POR PERMISSÃO (403). O broker devolve ora um Error, ora o objeto de canal fechado. */
async function recusado(p: Promise<unknown>, quem: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    // O broker devolve um Error ("403 (ACCESS-REFUSED)") ou o quadro de canal fechado ({ fields: { replyCode, replyText } }).
    const x = e as { code?: number; message?: string; fields?: { replyCode?: number; replyText?: string } };
    const porPermissao =
      x?.code === 403 ||
      x?.fields?.replyCode === 403 ||
      /403|ACCESS[-_]REFUSED/i.test(String(x?.message ?? x?.fields?.replyText ?? ""));
    assert.ok(porPermissao, `${quem}: rejeitou, mas não por permissão (${JSON.stringify(e)?.slice(0, 160)})`);
    return;
  }
  assert.fail(`${quem}: deveria ter sido recusado pelo broker`);
}

/** Abre um canal do serviço e roda a ação. Qualquer recusa do broker volta como erro. */
async function comoDocentes(acao: (ch: amqp.Channel) => Promise<unknown>): Promise<void> {
  const c = await amqp.connect(URL_DOCENTES);
  c.on("error", () => {});
  const ch = await c.createChannel();
  ch.on("error", () => {});
  try { await acao(ch); } finally { await c.close().catch(() => {}); }
}

test("gerador: cada serviço tem usuário, permissões e comandos coerentes com o contrato", () => {
  const servicos = servicosDaTopologia(T);
  assert.deepEqual(servicos, ["avaliacao", "comunicacao", "cronograma", "diplomas", "docentes", "financeiro", "plataforma", "relatorios"]);
  const docentes = permissoesPorServico(T).find((p) => p.servico === "docentes")!;
  assert.equal(docentes.usuario, "svc-docentes");
  assert.equal(docentes.configure, "^$");
  assert.equal(docentes.read, "^(diario\\.docentes\\.events|diario\\.docentes\\.compensacoes)$"); // as DUAS filas dele
  assert.equal(docentes.chavesEventos, "^docentes\\.");
  assert.equal(permissoesPorServico(T).find((p) => p.servico === "avaliacao")!.read, "^$"); // não consome nada
  const cmds = comandosRabbitmqctl(T, "/diario");
  assert.equal(cmds.filter((c) => c.includes("add_user")).length, servicos.length);
  assert.equal(cmds.filter((c) => c.includes("set_topic_permissions")).length, servicos.length);
  assert.ok(cmds.every((c) => !/senha|password/i.test(c) || c.includes("$SENHA_")), "nenhuma senha escrita nos comandos");
});

test("o serviço lê a própria fila e é RECUSADO ao tentar ler a de outro", opcoes, async () => {
  await comoDocentes(async (ch) => { await ch.consume("diario.docentes.events", () => {}); });
  await comoDocentes(async (ch) => { await ch.consume("diario.docentes.compensacoes", () => {}); });
  await recusado(comoDocentes(async (ch) => { await ch.consume("diario.financeiro.events", () => {}); }), "consumir fila do financeiro");
  await recusado(comoDocentes(async (ch) => { await ch.get("diario.cronograma.events"); }), "get na fila do cronograma");
  await recusado(comoDocentes(async (ch) => { await ch.purgeQueue("diario.financeiro.events"); }), "esvaziar fila do financeiro");
  await recusado(comoDocentes(async (ch) => { await ch.consume("diario.rpa.tasks", () => {}); }), "consumir fila de comandos do RPA");
});

test("o serviço não declara, não apaga e não liga nada", opcoes, async () => {
  await recusado(comoDocentes(async (ch) => { await ch.assertQueue("diario.invasora", { durable: true }); }), "declarar fila nova");
  await recusado(comoDocentes(async (ch) => { await ch.assertQueue("diario.docentes.events", { durable: true }); }), "redeclarar fila existente");
  await recusado(comoDocentes(async (ch) => { await ch.deleteQueue("diario.docentes.events"); }), "apagar a própria fila");
  await recusado(comoDocentes(async (ch) => { await ch.assertExchange("diario.nova", "topic"); }), "declarar exchange");
  await recusado(comoDocentes(async (ch) => { await ch.deleteExchange("diario.events"); }), "apagar exchange");
  await recusado(comoDocentes(async (ch) => { await ch.bindQueue("diario.docentes.events", "diario.events", "#"); }), "ligar a fila a todas as chaves");
  await recusado(comoDocentes(async (ch) => { await ch.unbindQueue("diario.docentes.events", "diario.events", "cronograma.sequencia_salva"); }), "desligar a fila");
});

test("LIMITES CONHECIDOS do RabbitMQ: o serviço pode esvaziar a PRÓPRIA fila e consultar se uma fila existe", opcoes, async () => {
  // purge exige só a permissão de leitura; declaração passiva (checkQueue) não exige permissão nenhuma.
  // Nenhum dos dois dá acesso a mensagens de outro serviço. O primeiro só prejudica o próprio serviço.
  await purgarTudo();
  await publicadorAdmin.publicar(amostraEvento("cronograma.sequencia_salva"));
  assert.equal(await contarMensagens("diario.docentes.events"), 1);
  await comoDocentes(async (ch) => { await ch.purgeQueue("diario.docentes.events"); });
  assert.equal(await contarMensagens("diario.docentes.events"), 0, "purge da própria fila é permitido");
  await comoDocentes(async (ch) => { const r = await ch.checkQueue("diario.financeiro.events"); assert.equal(typeof r.messageCount, "number"); });
});

test("o serviço publica os PRÓPRIOS eventos, e o evento chega aos consumidores do contrato", opcoes, async () => {
  const g = criarGerente(URL_DOCENTES, { esperaMaxMs: 3000 });
  try {
    await criarPublicador(g, validador, { esperaConfirmacaoMs: 3000 }).publicar(amostraEvento("docentes.contrato_enviado"));
  } finally { await g.fechar(); }
  assert.equal(await contarMensagens("diario.financeiro.events"), 1);
  assert.equal(await contarMensagens("diario.cronograma.events"), 1);
});

test("o serviço NÃO consegue publicar evento de outro serviço (permissão por chave de roteamento)", opcoes, async () => {
  const c = await amqp.connect(URL_DOCENTES);
  c.on("error", () => {});
  const ch = await c.createConfirmChannel();
  const fechou = new Promise<string>((r) => ch.on("error", (e: Error) => r(e.message)));
  const e = amostraEvento("financeiro.folha_fechada");
  const resultado = await Promise.race([
    new Promise<string>((r) => ch.publish("diario.events", e.type, Buffer.from(JSON.stringify(e)), { persistent: true }, (err) => r(err ? "recusado" : "aceito"))),
    fechou.then(() => "recusado"),
    dorme(3000).then(() => "sem resposta"),
  ]);
  await c.close().catch(() => {});
  assert.notEqual(resultado, "aceito", "o broker aceitou um evento forjado");
  assert.equal(await contarMensagens("diario.cronograma.events"), 0, "o evento forjado chegou numa fila");
});

test("o serviço NÃO consegue escrever direto na fila de outro (exchange padrão)", opcoes, async () => {
  const c = await amqp.connect(URL_DOCENTES);
  c.on("error", () => {});
  const ch = await c.createConfirmChannel();
  const fechou = new Promise<string>((r) => ch.on("error", (e: Error) => r(e.message)));
  const e = amostraEvento("financeiro.folha_fechada");
  const resultado = await Promise.race([
    new Promise<string>((r) => ch.sendToQueue("diario.cronograma.events", Buffer.from(JSON.stringify(e)), { persistent: true }, (err) => r(err ? "recusado" : "aceito"))),
    fechou.then(() => "recusado"),
    dorme(3000).then(() => "sem resposta"),
  ]);
  await c.close().catch(() => {});
  assert.notEqual(resultado, "aceito", "o broker aceitou escrita direta na fila de outro serviço");
  assert.equal(await contarMensagens("diario.cronograma.events"), 0);
});

test("com SÓ essas permissões, o consumidor completo funciona: nova tentativa (diario.retry) e fila morta (diario.dlx)", opcoes, async () => {
  const g = criarGerente(URL_DOCENTES, { esperaMaxMs: 5000 });
  const tentativas: number[] = [];
  const c = consumirEventos({
    gerente: g, fila: "diario.docentes.events", consumidor: "docentes", validador, atrasosMs: ATRASOS_TESTE, maxTentativas: 3,
    processar: async (e, ctx) => {
      if (e.data.turma_id === "00000000-0000-4000-8000-0000000000f1") { tentativas.push(ctx.tentativa); throw new Error("sempre falha"); }
      tentativas.push(100 + ctx.tentativa);
      if (ctx.tentativa < 1) throw new Error("falha uma vez");
    },
  });
  try {
    await c.pronto;
    await publicadorAdmin.publicar(amostraEvento("cronograma.sequencia_salva")); // falha uma vez e passa
    await esperarAte(() => tentativas.filter((t) => t >= 100).length === 2, 8000);
    await publicadorAdmin.publicar(amostraEvento("cronograma.sequencia_salva", { turma_id: "00000000-0000-4000-8000-0000000000f1" })); // sempre falha
    await esperarAte(async () => (await contarMensagens(nomeFilaMorta("diario.docentes.events"))) === 1, 10_000);
    assert.deepEqual(tentativas.filter((t) => t < 100), [0, 1, 2]);
  } finally { await c.parar(); await g.fechar(); }
});

test("mensagem morta pode ser injetada por serviço? (registro do comportamento atual da exchange diario.dlx)", opcoes, async () => {
  // Qualquer serviço tem escrita em diario.dlx, porque os consumidores precisam dela para mandar a fila morta.
  // Isso permite a um serviço comprometido FORJAR uma mensagem morta (e, com política de saga, pedir compensação).
  // O teste documenta isso; a mitigação está no LEIAME (ver "Limites conhecidos").
  const e = amostraEvento("cronograma.ocorrencia_registrada");
  const c = await amqp.connect(URL_DOCENTES);
  c.on("error", () => {});
  const ch = await c.createConfirmChannel();
  ch.on("error", () => {});
  const r = await new Promise<string>((ok) => ch.publish("diario.dlx", "diario.financeiro.events", Buffer.from(JSON.stringify(e)), { persistent: true }, (err) => ok(err ? "recusado" : "aceito")));
  await c.close().catch(() => {});
  assert.equal(r, "aceito");
  assert.equal(await contarMensagens(nomeFilaMorta("diario.financeiro.events")), 1);
  void publicarCru;
});
