// Estes testes usam um Redis de verdade. Sem REDIS_URL_TESTE, sobem um redis-server local na porta 6391.
// Se não houver redis-server instalado, os testes são pulados (e dizem isso).

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { after, before, test } from "node:test";
import { SignJWT } from "jose";
import { criarCacheMemoria, invalidarTabela } from "../src/cache.ts";
import { criarCacheRedis } from "../src/cache-redis.ts";
import { comCacheDeExtracao, jsonEstavel } from "../src/extracao-ia.ts";
import { criarGateway } from "../src/gateway.ts";
import { comSegredo } from "../src/jwt.ts";
import { criarLimitadorRedis } from "../src/limite-redis.ts";
import { aguardarRedis, criarRedis } from "../src/redis-cliente.ts";
import { ROTAS_PADRAO } from "../src/rotas.ts";
import { validarTokenStepUp } from "../src/step-up.ts";
import type { Cache, ConsultaItem, ConsultaLista, Contexto, FonteDeDados, Papel } from "../src/tipos.ts";

process.env.STEP_UP_SECRET = "s".repeat(48);
const SEGREDO = "j".repeat(40);
const URL_TESTE = process.env.REDIS_URL_TESTE;
const TEM_REDIS = Boolean(URL_TESTE) || spawnSync("redis-server", ["--version"]).status === 0;
const PORTA = 6391;
const dorme = (ms: number) => new Promise((r) => setTimeout(r, ms));
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TITULAR = U(1);

let processo: ChildProcess | undefined;
const redis = criarRedis(URL_TESTE ?? `redis://127.0.0.1:${PORTA}`);
const redisMorto = criarRedis("redis://127.0.0.1:6399"); // ninguém escuta aqui: simula o Redis fora do ar

before(async () => {
  if (!TEM_REDIS) return;
  if (!URL_TESTE) {
    processo = spawn("redis-server", ["--port", String(PORTA), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  }
  assert.ok(await aguardarRedis(redis, 8000), "o Redis de teste não ficou pronto");
});
after(async () => {
  redis.disconnect();
  redisMorto.disconnect();
  processo?.kill();
});
const opcoes = { skip: TEM_REDIS ? false : "redis-server não encontrado (defina REDIS_URL_TESTE ou instale o Redis)" };
const limpar = async () => { await redis.flushall(); };

// ------------------------------------------------------------------ limitador compartilhado
test("limitador: conta, bloqueia ao passar do limite e informa o reinício", opcoes, async () => {
  await limpar();
  const lim = criarLimitadorRedis(redis, { limite: 3, janelaMs: 60_000, prefixo: "t1:" });
  const r = [] as Awaited<ReturnType<typeof lim.consumir>>[];
  for (let i = 0; i < 4; i++) r.push(await lim.consumir("u1", Date.now()));
  assert.deepEqual(r.map((x) => x.permitido), [true, true, true, false]);
  assert.deepEqual(r.map((x) => x.restante), [2, 1, 0, 0]);
  assert.ok(r[3].reiniciaEmSeg >= 1 && r[3].reiniciaEmSeg <= 60);
});

test("limitador: duas instâncias do gateway dividem a mesma contagem", opcoes, async () => {
  await limpar();
  const a = criarLimitadorRedis(redis, { limite: 4, prefixo: "t2:" });
  const b = criarLimitadorRedis(redis, { limite: 4, prefixo: "t2:" });
  const res = [await a.consumir("u", 0), await b.consumir("u", 0), await a.consumir("u", 0), await b.consumir("u", 0), await a.consumir("u", 0)];
  assert.deepEqual(res.map((x) => x.permitido), [true, true, true, true, false]);
});

test("limitador: a janela expira e o usuário volta a poder usar", opcoes, async () => {
  await limpar();
  const lim = criarLimitadorRedis(redis, { limite: 2, janelaMs: 300, prefixo: "t3:" });
  await lim.consumir("u", 0); await lim.consumir("u", 0);
  assert.equal((await lim.consumir("u", 0)).permitido, false);
  await dorme(420);
  assert.equal((await lim.consumir("u", 0)).permitido, true);
});

test("limitador: 60 pedidos ao mesmo tempo, limite 20: exatamente 20 passam (sem brecha)", opcoes, async () => {
  await limpar();
  const lim = criarLimitadorRedis(redis, { limite: 20, prefixo: "t4:" });
  const todos = await Promise.all(Array.from({ length: 60 }, () => lim.consumir("u", Date.now())));
  assert.equal(todos.filter((x) => x.permitido).length, 20);
});

test("limitador: usuários diferentes têm contagens separadas", opcoes, async () => {
  await limpar();
  const lim = criarLimitadorRedis(redis, { limite: 1, prefixo: "t5:" });
  assert.equal((await lim.consumir("a", 0)).permitido, true);
  assert.equal((await lim.consumir("a", 0)).permitido, false);
  assert.equal((await lim.consumir("b", 0)).permitido, true);
});

test("limitador: Redis fora do ar não derruba nem libera tudo; cai para a contagem local e avisa uma vez", opcoes, async () => {
  const avisos: Record<string, unknown>[] = [];
  const lim = criarLimitadorRedis(redisMorto, { limite: 2, log: (r) => avisos.push(r) });
  const r = [await lim.consumir("u", 1000), await lim.consumir("u", 1001), await lim.consumir("u", 1002)];
  assert.deepEqual(r.map((x) => x.permitido), [true, true, false]);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].evento, "limite_redis_indisponivel");
});

// ------------------------------------------------------------------ cache
test("cache Redis: guardar, obter, apagar e validade", opcoes, async () => {
  await limpar();
  const c = criarCacheRedis(redis);
  await c.guardar("k", "valor", 1);
  assert.equal(await c.obter("k"), "valor");
  assert.ok((await redis.ttl("diario:k")) <= 1);
  await dorme(1150);
  assert.equal(await c.obter("k"), null);
  await c.guardar("k2", "x", 60); await c.apagar("k2");
  assert.equal(await c.obter("k2"), null);
});

test("cache Redis: incrementar conta e dá validade ao contador; todas as chaves levam o prefixo", opcoes, async () => {
  await limpar();
  const c = criarCacheRedis(redis);
  assert.deepEqual([await c.incrementar("ver:a"), await c.incrementar("ver:a"), await c.incrementar("ver:a")], [1, 2, 3]);
  assert.ok((await redis.ttl("diario:ver:a")) > 0);
  await c.guardar("x", "1", 30);
  assert.ok((await redis.keys("*")).every((k) => k.startsWith("diario:")));
});

test("cache Redis: com o Redis fora do ar lança erro (o gateway então ignora o cache)", opcoes, async () => {
  const c = criarCacheRedis(redisMorto);
  await assert.rejects(c.obter("x"));
  await assert.rejects(c.guardar("x", "y", 5));
  await assert.rejects(c.incrementar("x"));
});

test("cache em memória: validade, limite de entradas e contador", async () => {
  let t = 1_000_000;
  const c = criarCacheMemoria({ agora: () => t, maxEntradas: 2 });
  await c.guardar("a", "1", 10);
  t += 9_000; assert.equal(await c.obter("a"), "1");
  t += 2_000; assert.equal(await c.obter("a"), null);
  await c.guardar("x", "1", 100); await c.guardar("y", "2", 100); await c.guardar("z", "3", 100);
  assert.equal(await c.obter("x"), null); // a mais antiga saiu
  assert.equal(await c.obter("z"), "3");
  assert.deepEqual([await c.incrementar("v"), await c.incrementar("v")], [1, 2]);
});

// ------------------------------------------------------------------ gateway com cache
const CTX: Record<string, Contexto> = {};
function usuario(id: string, papel: Papel) {
  CTX[id] = { user_id: id, email: `${id}@t.test`, papel, titular_id: TITULAR, professor_id: null, modulos: [] };
}
usuario(U(10), "master"); usuario(U(11), "master"); usuario(U(12), "administrativo");

const token = (sub: string) =>
  new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setAudience("authenticated").setExpirationTime("5m").sign(new TextEncoder().encode(SEGREDO));

function montar(cache: Cache | undefined, extra: { cacheLeitura?: Record<string, number> } = {}) {
  const n = { listar: 0, obter: 0, contexto: 0 };
  const avisos: Record<string, unknown>[] = [];
  const dados = [{ id: U(500), nome: "Carnaval", data: "2026-02-17" }];
  const fonte: FonteDeDados = {
    async contexto(t) { n.contexto++; return CTX[JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sub] ?? null; },
    async listar(_t: string, _q: ConsultaLista) { n.listar++; return { linhas: dados }; },
    async obter(_t: string, q: ConsultaItem) { n.obter++; return dados.find((d) => d.id === q.id) ?? null; },
  };
  const gw = criarGateway({
    rotas: ROTAS_PADRAO, fonte, verificarJwt: comSegredo(SEGREDO),
    limitador: { consumir: () => ({ permitido: true, limite: 300, restante: 299, reiniciaEmSeg: 60 }) },
    validarStepUp: validarTokenStepUp, ttlContextoMs: 15_000,
    ...(cache ? { cache, cacheLeitura: extra.cacheLeitura ?? { "/feriados": 60, "/catalogo-disciplinas": 60 } } : {}),
    log: (r) => { if (r.evento) avisos.push(r); },
  });
  const pedir = async (caminho: string, sub = U(10)) =>
    gw(new Request(`http://gw.test/v1${caminho}`, { headers: { Authorization: `Bearer ${await token(sub)}` } }));
  return { pedir, n, avisos, gw };
}

test("gateway: o contexto do usuário é guardado no Redis e vale para todas as instâncias", opcoes, async () => {
  await limpar();
  const cache = criarCacheRedis(redis);
  const a = montar(cache), b = montar(cache);
  assert.equal((await a.pedir("/auth/me")).status, 200);
  assert.equal((await b.pedir("/auth/me")).status, 200);
  assert.equal(a.n.contexto + b.n.contexto, 1, "o banco só devia ser consultado uma vez");
});

test("gateway: leitura de dado de referência vira MISS e depois HIT, com o mesmo conteúdo", opcoes, async () => {
  await limpar();
  const g = montar(criarCacheRedis(redis));
  const r1 = await g.pedir("/feriados");
  const r2 = await g.pedir("/feriados");
  assert.equal(r1.headers.get("x-cache"), "MISS");
  assert.equal(r2.headers.get("x-cache"), "HIT");
  assert.equal(g.n.listar, 1);
  assert.deepEqual(await r1.json(), await r2.json());
});

test("gateway: item em cache mantém o ETag", opcoes, async () => {
  await limpar();
  const g = montar(criarCacheRedis(redis));
  const r1 = await g.pedir(`/feriados/${U(500)}`);
  const r2 = await g.pedir(`/feriados/${U(500)}`);
  assert.equal(r2.headers.get("x-cache"), "HIT");
  assert.equal(r1.headers.get("etag"), r2.headers.get("etag"));
  assert.ok(r1.headers.get("etag"));
  assert.equal(g.n.obter, 1);
});

test("gateway: o cache é separado por usuário e por papel (ninguém recebe o que outro pediu)", opcoes, async () => {
  await limpar();
  const g = montar(criarCacheRedis(redis));
  await g.pedir("/feriados", U(10));
  const outro = await g.pedir("/feriados", U(11));   // outro usuário, mesmo papel
  const adm = await g.pedir("/feriados", U(12));     // outro papel
  assert.equal(outro.headers.get("x-cache"), "MISS");
  assert.equal(adm.headers.get("x-cache"), "MISS");
  assert.equal(g.n.listar, 3);
  assert.equal((await g.pedir("/feriados", U(10))).headers.get("x-cache"), "HIT");
});

test("gateway: consulta diferente gera outra chave; a ordem dos parâmetros não importa", opcoes, async () => {
  await limpar();
  const g = montar(criarCacheRedis(redis));
  await g.pedir("/feriados?tipo=nacional&limit=5");
  assert.equal((await g.pedir("/feriados?limit=5&tipo=nacional")).headers.get("x-cache"), "HIT");
  assert.equal((await g.pedir("/feriados?tipo=estadual&limit=5")).headers.get("x-cache"), "MISS");
});

test("gateway: invalidarTabela faz a próxima leitura ir ao banco", opcoes, async () => {
  await limpar();
  const cache = criarCacheRedis(redis);
  const g = montar(cache);
  await g.pedir("/feriados");
  assert.equal((await g.pedir("/feriados")).headers.get("x-cache"), "HIT");
  await invalidarTabela(cache, TITULAR, "feriados");
  assert.equal((await g.pedir("/feriados")).headers.get("x-cache"), "MISS");
  assert.equal((await g.pedir("/feriados")).headers.get("x-cache"), "HIT");
  assert.equal(g.n.listar, 2);
});

test("gateway: o que não deve ser guardado não é: recurso não liberado, pedido inválido e 404", opcoes, async () => {
  await limpar();
  const g = montar(criarCacheRedis(redis));
  assert.equal((await g.pedir("/turmas")).headers.get("x-cache"), null);        // recurso fora da lista
  assert.equal((await g.pedir("/feriados?limit=0")).status, 400);                  // inválido
  assert.equal((await g.pedir(`/feriados/${U(999)}`)).status, 404);                // inexistente
  const chaves = (await redis.keys("diario:rd:*"));
  assert.deepEqual(chaves, []);
});

test("gateway: a chave do cache não carrega o texto da busca (só um resumo dele)", opcoes, async () => {
  await limpar();
  const g = montar(criarCacheRedis(redis));
  await g.pedir("/catalogo-disciplinas?q=Anatomia");
  const chaves = await redis.keys("diario:rd:*");
  assert.equal(chaves.length, 1);
  assert.ok(!chaves[0].includes("Anatomia"));
});

test("gateway: com o Redis fora do ar a requisição continua funcionando, sem cache", opcoes, async () => {
  const g = montar(criarCacheRedis(redisMorto));
  const r = await g.pedir("/feriados");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-cache"), null);
  assert.equal(g.n.listar, 1);
  assert.ok(g.avisos.some((a) => a.evento === "cache_indisponivel"));
});

test("gateway: sem cache configurado, tudo segue como antes", async () => {
  const g = montar(undefined);
  const r = await g.pedir("/feriados");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-cache"), null);
});

// ------------------------------------------------------------------ cache de extração por IA
test("IA: o mesmo pedido não chama a IA de novo; a ordem das chaves da entrada não importa", opcoes, async () => {
  await limpar();
  const cache = criarCacheRedis(redis);
  let chamadas = 0;
  const ia = async () => { chamadas++; return { alunos: [{ nome: "Ana" }] }; };
  const a = await comCacheDeExtracao(cache, TITULAR, "matriculas", { texto: "abc", turma: 1 }, ia);
  const b = await comCacheDeExtracao(cache, TITULAR, "matriculas", { turma: 1, texto: "abc" }, ia);
  assert.deepEqual([a.deCache, b.deCache], [false, true]);
  assert.deepEqual(a.valor, b.valor);
  assert.equal(chamadas, 1);
});

test("IA: escola diferente e função diferente não compartilham resultado", opcoes, async () => {
  await limpar();
  const cache = criarCacheRedis(redis);
  let chamadas = 0;
  const ia = async () => ++chamadas;
  await comCacheDeExtracao(cache, TITULAR, "matriculas", { t: 1 }, ia);
  await comCacheDeExtracao(cache, U(2), "matriculas", { t: 1 }, ia);
  await comCacheDeExtracao(cache, TITULAR, "diplomas", { t: 1 }, ia);
  assert.equal(chamadas, 3);
});

test("IA: falha não é guardada; a próxima tentativa chama a IA de novo", opcoes, async () => {
  await limpar();
  const cache = criarCacheRedis(redis);
  let chamadas = 0;
  const ia = async () => { chamadas++; if (chamadas === 1) throw new Error("IA fora do ar"); return "ok"; };
  await assert.rejects(comCacheDeExtracao(cache, TITULAR, "x", { a: 1 }, ia));
  assert.equal((await comCacheDeExtracao(cache, TITULAR, "x", { a: 1 }, ia)).valor, "ok");
  assert.equal(chamadas, 2);
});

test("IA: cinco chamadas iguais ao mesmo tempo viram uma só", opcoes, async () => {
  await limpar();
  const cache = criarCacheRedis(redis);
  let chamadas = 0;
  const ia = async () => { chamadas++; await dorme(80); return "r"; };
  const r = await Promise.all(Array.from({ length: 5 }, () => comCacheDeExtracao(cache, TITULAR, "y", { a: 1 }, ia)));
  assert.equal(chamadas, 1);
  assert.equal(r.filter((x) => x.deCache).length, 4);
});

test("IA: com o Redis fora do ar a IA é chamada normalmente; resultado grande demais não é guardado", opcoes, async () => {
  const avisos: Record<string, unknown>[] = [];
  const r = await comCacheDeExtracao(criarCacheRedis(redisMorto), TITULAR, "z", { a: 1 }, async () => "valor", { log: (x) => avisos.push(x) });
  assert.deepEqual([r.valor, r.deCache], ["valor", false]);
  assert.ok(avisos.length >= 1);

  await limpar();
  const cache = criarCacheRedis(redis);
  await comCacheDeExtracao(cache, TITULAR, "grande", { a: 1 }, async () => "x".repeat(1_100_000));
  assert.deepEqual(await redis.keys("diario:ia:*"), []);
});

test("jsonEstavel: mesma entrada em ordens diferentes dá o mesmo texto", () => {
  assert.equal(jsonEstavel({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: 1 } }), jsonEstavel({ a: { c: 1, d: [3, { x: 2, y: 1 }] }, b: 1 }));
});
