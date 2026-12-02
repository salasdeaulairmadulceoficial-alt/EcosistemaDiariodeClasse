import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { after, before, beforeEach, test } from "node:test";
import { consumirEventos } from "../src/consumidor.ts";
import { criarPublicador } from "../src/publicador.ts";
import { criarRegistroPg } from "../src/processados.ts";
import { ErroNaoRecuperavel } from "../src/tipos.ts";
import type { Evento } from "../src/tipos.ts";
import { nomeFilaMorta, nomeFilaRetry } from "../src/topologia.ts";
import {
  amostraEvento, ATRASOS_TESTE, contarMensagens, dorme, esperarAte, fecharAdmin, fecharBanco, novoGerente,
  opcoesBrokerEPg, pegarMensagens, prepararBanco, prepararBroker, publicarCru, purgarTudo, validador,
} from "./ambiente.ts";

const FILA = "diario.docentes.events";
const DLQ = nomeFilaMorta(FILA);
const TIPO = "cronograma.sequencia_salva"; // docentes consome este evento
const gerente = novoGerente();
const publicador = criarPublicador(gerente, validador);
let pool: Awaited<ReturnType<typeof prepararBanco>>;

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

const retries = async () => (await Promise.all(ATRASOS_TESTE.map((a) => contarMensagens(nomeFilaRetry(FILA, a))))).reduce((x, y) => x + y, 0);
const tudoVazio = async () => (await contarMensagens(FILA)) + (await contarMensagens(DLQ)) + (await retries());
const avisos: Record<string, unknown>[] = [];
const montar = (processar: (e: Evento, ctx: any) => Promise<void>, extra: Record<string, unknown> = {}) =>
  consumirEventos({ gerente, fila: FILA, consumidor: "docentes", validador, atrasosMs: ATRASOS_TESTE, maxTentativas: 4, log: (r) => avisos.push(r), processar, ...extra });

test("caminho feliz: o tratamento recebe o evento, a mensagem é confirmada e nada sobra em fila nenhuma", opcoesBrokerEPg, async () => {
  const vistos: Evento[] = [];
  const c = montar(async (e) => { vistos.push(e); });
  await c.pronto;
  const e = amostraEvento(TIPO);
  await publicador.publicar(e);
  await esperarAte(() => vistos.length === 1);
  await dorme(200);
  assert.deepEqual(vistos[0], e);
  assert.equal(await tudoVazio(), 0);
  await c.parar();
});

test("nova tentativa: falha duas vezes, na terceira dá certo; as esperas crescem e a fila morta fica vazia", opcoesBrokerEPg, async () => {
  const tentativas: number[] = [];
  const c = montar(async (_e, ctx) => { tentativas.push(ctx.tentativa); if (ctx.tentativa < 2) throw new Error("banco ocupado"); });
  await c.pronto;
  const inicio = Date.now();
  await publicador.publicar(amostraEvento(TIPO));
  await esperarAte(() => tentativas.length === 3, 10_000);
  assert.deepEqual(tentativas, [0, 1, 2]);
  assert.ok(Date.now() - inicio >= 400, `esperou pouco: ${Date.now() - inicio} ms (esperado >= 150 + 300)`);
  await dorme(250);
  assert.equal(await tudoVazio(), 0);
  await c.parar();
});

test("tentativas esgotadas: vai para a fila morta, inteira, com o motivo e as marcas de origem", opcoesBrokerEPg, async () => {
  let chamadas = 0;
  const c = montar(async () => { chamadas++; throw new Error("financeiro fora do ar"); }, { maxTentativas: 3 });
  await c.pronto;
  const e = amostraEvento(TIPO);
  await publicador.publicar(e);
  await esperarAte(async () => (await contarMensagens(DLQ)) === 1, 10_000);
  assert.equal(chamadas, 3);
  const [m] = await pegarMensagens(DLQ);
  assert.deepEqual(m.corpo, e);
  assert.equal(m.headers["x-motivo"], "tentativas_esgotadas");
  assert.equal(m.headers["x-tentativas"], 3);
  assert.equal(m.headers["x-fila-origem"], FILA);
  assert.match(String(m.headers["x-erro"]), /financeiro fora do ar/);
  assert.ok(Date.parse(String(m.headers["x-morreu-em"])) > 0);
  assert.equal(m.props.messageId, e.id);
  assert.equal(await contarMensagens(FILA), 0);
  assert.equal(await retries(), 0);
  await c.parar();
});

test("mensagem ruim (não é JSON, fora do contrato) vai direto para a fila morta e o tratamento nem roda", opcoesBrokerEPg, async () => {
  let chamadas = 0;
  const c = montar(async () => { chamadas++; });
  await c.pronto;
  await publicarCru("diario.events", TIPO, "isto não é json");
  await publicarCru("diario.events", TIPO, JSON.stringify({ type: TIPO, data: {} }));
  await publicarCru("diario.events", TIPO, JSON.stringify({ ...amostraEvento(TIPO), version: 7 }));
  await esperarAte(async () => (await contarMensagens(DLQ)) === 3, 8000);
  const motivos = (await pegarMensagens(DLQ)).map((m) => m.headers["x-motivo"]).sort();
  assert.deepEqual(motivos, ["json_invalido", "mensagem_invalida", "mensagem_invalida"]);
  assert.equal(chamadas, 0);
  assert.equal(await retries(), 0);
  await c.parar();
});

test("ErroNaoRecuperavel vai para a fila morta na primeira, sem repetir", opcoesBrokerEPg, async () => {
  let chamadas = 0;
  const c = montar(async () => { chamadas++; throw new ErroNaoRecuperavel("disciplina não existe mais"); });
  await c.pronto;
  await publicador.publicar(amostraEvento(TIPO));
  await esperarAte(async () => (await contarMensagens(DLQ)) === 1);
  assert.equal(chamadas, 1);
  assert.equal((await pegarMensagens(DLQ))[0].headers["x-motivo"], "nao_recuperavel");
  await c.parar();
});

test("duplicata: o mesmo evento entregue duas vezes só tem efeito uma vez (caixa de entrada no PostgreSQL)", opcoesBrokerEPg, async () => {
  let chamadas = 0;
  const c = montar(async (e, ctx) => { chamadas++; await ctx.tx.query("INSERT INTO efeitos (id) VALUES ($1)", [e.id]); }, { registro: criarRegistroPg(pool) });
  await c.pronto;
  const e = amostraEvento(TIPO);
  await publicador.publicar(e);
  await publicador.publicar(e); // mesma id: simula a entrega "pelo menos uma vez"
  await publicador.publicar(e);
  await esperarAte(async () => (await contarMensagens(FILA)) === 0 && c.emProcessamento() === 0);
  await dorme(300);
  assert.equal(chamadas, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM efeitos")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM eventos_processados")).rows[0].n, 1);
  assert.equal(await tudoVazio(), 0);
  await c.parar();
});

test("falha no meio do tratamento desfaz TUDO (efeito e registro) e a nova tentativa funciona", opcoesBrokerEPg, async () => {
  const tentativas: number[] = [];
  const c = montar(async (e, ctx) => {
    tentativas.push(ctx.tentativa);
    await ctx.tx.query("INSERT INTO efeitos (id) VALUES ($1)", [e.id]);
    if (ctx.tentativa === 0) throw new Error("falhou depois de gravar");
  }, { registro: criarRegistroPg(pool) });
  await c.pronto;
  await publicador.publicar(amostraEvento(TIPO));
  await esperarAte(() => tentativas.length === 2, 8000);
  await esperarAte(async () => (await pool.query("SELECT count(*)::int n FROM eventos_processados")).rows[0].n === 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM efeitos")).rows[0].n, 1, "o efeito da 1ª tentativa deveria ter sido desfeito");
  await c.parar();
});

test("prefetch: nunca trata mais mensagens ao mesmo tempo do que o limite", opcoesBrokerEPg, async () => {
  let ativos = 0, maximo = 0, feitos = 0;
  const c = montar(async () => { ativos++; maximo = Math.max(maximo, ativos); await dorme(120); ativos--; feitos++; }, { prefetch: 2 });
  await c.pronto;
  for (let i = 0; i < 6; i++) await publicador.publicar(amostraEvento(TIPO));
  await esperarAte(() => feitos === 6, 8000);
  assert.equal(maximo, 2);
  await c.parar();
});

test("parar(): espera o tratamento em andamento terminar e confirma a mensagem antes de fechar", opcoesBrokerEPg, async () => {
  let iniciou = false, terminou = false, liberar!: () => void;
  const trava = new Promise<void>((r) => (liberar = r));
  const c = montar(async () => { iniciou = true; await trava; terminou = true; });
  await c.pronto;
  await publicador.publicar(amostraEvento(TIPO));
  await esperarAte(() => iniciou);
  let parou = false;
  const p = c.parar().then(() => { parou = true; });
  await dorme(300);
  assert.equal(parou, false, "parou sem esperar o tratamento");
  liberar();
  await p;
  assert.equal(terminou, true);
  assert.equal(await tudoVazio(), 0, "a mensagem deveria ter sido confirmada, não devolvida");
});

test("queda da conexão: consumidor e publicador voltam sozinhos", opcoesBrokerEPg, async () => {
  const vistos: string[] = [];
  const c = montar(async (e) => { vistos.push(e.id); });
  await c.pronto;
  const a = amostraEvento(TIPO), b = amostraEvento(TIPO);
  await publicador.publicar(a);
  await esperarAte(() => vistos.length === 1);
  execSync('rabbitmqctl close_all_connections -p /teste "teste de queda"', { stdio: "ignore" });
  await dorme(300);
  await publicador.publicar(b); // o publicador espera a reconexão
  await esperarAte(() => vistos.length === 2, 15_000);
  assert.deepEqual(vistos, [a.id, b.id]);
  await c.parar();
});

test("queda com mensagem em andamento: ela volta, e o efeito acontece uma única vez", opcoesBrokerEPg, async () => {
  let chamadas = 0, liberar!: () => void;
  const trava = new Promise<void>((r) => (liberar = r));
  const c = montar(async (e, ctx) => { chamadas++; await trava; await ctx.tx.query("INSERT INTO efeitos (id) VALUES ($1)", [e.id]); }, { registro: criarRegistroPg(pool) });
  await c.pronto;
  await publicador.publicar(amostraEvento(TIPO));
  await esperarAte(() => chamadas === 1);
  execSync('rabbitmqctl close_all_connections -p /teste "queda com mensagem"', { stdio: "ignore" });
  await dorme(2500); // reconecta, reabre o consumidor e a mensagem é entregue de novo; a 2ª fica esperando a 1ª no banco
  liberar();
  await esperarAte(async () => (await contarMensagens(FILA)) === 0 && c.emProcessamento() === 0, 10_000);
  await dorme(300);
  assert.equal((await pool.query("SELECT count(*)::int n FROM efeitos")).rows[0].n, 1);
  assert.equal(await tudoVazio(), 0);
  await c.parar();
});
