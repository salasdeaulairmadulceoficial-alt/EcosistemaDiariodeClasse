// Sessões da IA no Redis de verdade. Sem redis-server (ou REDIS_URL_TESTE), estes testes são pulados e avisam.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { after, before, test } from "node:test";
import { SignJWT } from "jose";
import { criarGateway } from "../src/gateway.ts";
import { chaveDeBase64, criarArmazemMemoria, criarArmazemRedis, criarServicoSessoesIa } from "../src/ia-sessoes.ts";
import type { ArmazemSessoesIa } from "../src/ia-sessoes.ts";
import { comSegredo } from "../src/jwt.ts";
import { criarLimitador } from "../src/limite.ts";
import { aguardarRedis, criarRedis } from "../src/redis-cliente.ts";
import { ROTAS_PADRAO } from "../src/rotas.ts";
import { validarTokenStepUp } from "../src/step-up.ts";
import type { Contexto } from "../src/tipos.ts";

process.env.STEP_UP_SECRET = "s".repeat(48);
const SEGREDO = "j".repeat(40);
const CHAVE = chaveDeBase64(Buffer.alloc(32, 5).toString("base64"));
const URL_TESTE = process.env.REDIS_URL_TESTE;
const TEM_REDIS = Boolean(URL_TESTE) || spawnSync("redis-server", ["--version"]).status === 0;
const opcoes = { skip: TEM_REDIS ? false : "redis-server não encontrado (defina REDIS_URL_TESTE ou instale o Redis)" };
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = U(10), B = U(11);
const dorme = (ms: number) => new Promise((r) => setTimeout(r, ms));

let proc: ChildProcess | undefined;
const redis = criarRedis(URL_TESTE ?? "redis://127.0.0.1:6393");
const redisMorto = criarRedis("redis://127.0.0.1:6399");
before(async () => {
  if (!TEM_REDIS) return;
  if (!URL_TESTE) proc = spawn("redis-server", ["--port", "6393", "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  assert.ok(await aguardarRedis(redis, 8000), "o Redis de teste não ficou pronto");
});
after(() => { redis.disconnect(); redisMorto.disconnect(); proc?.kill(); });
const limpar = async () => { await redis.flushall(); };

const jwtDe = (sub: string) => new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setAudience("authenticated")
  .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 3600).sign(new TextEncoder().encode(SEGREDO));
const ctx = (id: string): Contexto => ({ user_id: id, email: "x@t.test", papel: "master", titular_id: U(1), professor_id: null, modulos: [] });

function gateway(armazem: ArmazemSessoesIa) {
  const sessoesIa = criarServicoSessoesIa({ armazem, chave: CHAVE });
  const gw = criarGateway({
    rotas: ROTAS_PADRAO, verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador({ limite: 1000 }), limitadorIa: criarLimitador({ limite: 1000 }),
    validarStepUp: validarTokenStepUp, ttlContextoMs: 0, sessoesIa,
    fonte: { contexto: async (t) => ctx(JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sub), listar: async () => ({ linhas: [] }), obter: async () => null },
  });
  const pessoa = async (sub: string, caminho: string, init: RequestInit = {}) =>
    gw(new Request(`http://gw.test/v1${caminho}`, { ...init, headers: { Authorization: `Bearer ${await jwtDe(sub)}` } }));
  const ia = (token: string, caminho: string) => gw(new Request(`http://gw.test/v1${caminho}`, { headers: { Authorization: `Bearer ${token}` } }));
  const autorizar = async (sub: string, corpo: unknown = { duracao_min: 30 }) => {
    const r = await pessoa(sub, "/ia/sessoes", { method: "POST", body: JSON.stringify(corpo) });
    assert.equal(r.status, 201, await r.clone().text());
    return (await r.json()) as { id: string; token: string };
  };
  return { gw, pessoa, ia, autorizar, sessoesIa };
}

/** O mesmo roteiro, rodado nos dois armazéns: comportamento idêntico. */
async function roteiro(armazem: ArmazemSessoesIa) {
  const svc = criarServicoSessoesIa({ armazem, chave: CHAVE });
  const jwt = await jwtDe(A);
  const a1 = await svc.criar({ sub: A, jwt, duracaoMin: 30, rotulo: "voz" });
  const a2 = await svc.criar({ sub: A, jwt, duracaoMin: 10 });
  const b1 = await svc.criar({ sub: B, jwt: await jwtDe(B), duracaoMin: 30 });
  assert.equal((await svc.validar(a1.token))?.jwt, jwt, "devolve o login decifrado");
  assert.equal((await svc.validar(a1.token))?.sub, A);
  assert.equal((await svc.listar(A)).length, 2);
  assert.equal((await svc.listar(B)).length, 1);
  assert.equal(await svc.revogar(A, b1.sessao.id), false, "não revoga sessão de outro");
  assert.ok(await svc.validar(b1.token));
  await svc.registrarUso(a1.sessao.id); await svc.registrarUso(a1.sessao.id);
  const uso = (await svc.listar(A)).find((s) => s.id === a1.sessao.id)!;
  assert.equal(uso.chamadas, 2);
  assert.ok(uso.ultimo_uso_em);
  assert.equal(await svc.revogar(A, a1.sessao.id), true);
  assert.equal(await svc.validar(a1.token), null, "revogada vale na hora");
  assert.equal(await svc.revogar(A, a1.sessao.id), false, "revogar de novo");
  assert.equal(await svc.revogarTodas(A), 1);
  assert.equal(await svc.validar(a2.token), null);
  assert.ok(await svc.validar(b1.token), "a sessão do outro usuário segue");
  assert.equal(await svc.revogarTodas(A), 0);
}

test("armazém em memória: roteiro completo", async () => { await roteiro(criarArmazemMemoria()); });
test("armazém no Redis: o MESMO roteiro, mesmo comportamento", opcoes, async () => { await limpar(); await roteiro(criarArmazemRedis(redis)); });

test("Redis: nada de token nem de login em claro, e a chave tem validade", opcoes, async () => {
  await limpar();
  const g = gateway(criarArmazemRedis(redis));
  const jwt = await jwtDe(A);
  const r = await g.gw(new Request("http://gw.test/v1/ia/sessoes", { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: JSON.stringify({ duracao_min: 20 }) }));
  const s = await r.json();
  const chaves = await redis.keys("*");
  assert.ok(chaves.length >= 3, chaves.join(", "));
  let conteudo = chaves.join("\n");
  for (const k of chaves) {
    const tipo = await redis.type(k);
    conteudo += "\n" + JSON.stringify(tipo === "string" ? await redis.get(k) : tipo === "set" ? await redis.smembers(k) : await redis.hgetall(k));
  }
  assert.ok(!conteudo.includes(s.token), "o token apareceu em claro no Redis");
  assert.ok(!conteudo.includes(jwt) && !conteudo.includes(jwt.split(".")[1]), "o login do usuário apareceu em claro no Redis");
  const chaveSessao = chaves.find((k) => k.startsWith("diario:ia:s:"))!;
  const ttl = await redis.ttl(chaveSessao);
  assert.ok(ttl > 20 * 60 - 10 && ttl <= 20 * 60, `ttl ${ttl}`);
});

test("Redis: a sessão some sozinha quando o prazo vence, mesmo sem ninguém revogar", opcoes, async () => {
  await limpar();
  const g = gateway(criarArmazemRedis(redis));
  const s = await g.autorizar(A);
  assert.equal((await g.ia(s.token, "/feriados")).status, 200);
  const chave = (await redis.keys("diario:ia:s:*"))[0];
  await redis.expire(chave, 1);
  await dorme(1300);
  assert.equal((await g.ia(s.token, "/feriados")).status, 401);
  assert.deepEqual((await (await g.pessoa(A, "/ia/sessoes")).json()).data, []);
});

test("duas instâncias do gateway dividem as sessões: autoriza em uma, usa e revoga na outra", opcoes, async () => {
  await limpar();
  const g1 = gateway(criarArmazemRedis(redis)), g2 = gateway(criarArmazemRedis(redis));
  const s = await g1.autorizar(A);
  assert.equal((await g2.ia(s.token, "/feriados")).status, 200);
  assert.equal((await g2.pessoa(A, `/ia/sessoes/${s.id}/revogar`, { method: "POST" })).status, 204);
  assert.equal((await g1.ia(s.token, "/feriados")).status, 401, "a revogação vale em todas as instâncias");
});

test("revogar limpa tudo no Redis, sem sobras", opcoes, async () => {
  await limpar();
  const g = gateway(criarArmazemRedis(redis));
  const a = await g.autorizar(A), b = await g.autorizar(A);
  await g.ia(a.token, "/feriados");
  await dorme(50);
  await g.pessoa(A, `/ia/sessoes/${a.id}/revogar`, { method: "POST" });
  await g.pessoa(A, "/ia/sessoes/revogar-todas", { method: "POST" });
  assert.deepEqual(await redis.keys("diario:ia:s:*"), []);
  assert.deepEqual(await redis.keys("diario:ia:id:*"), []);
  assert.deepEqual(await redis.keys("diario:ia:uso:*"), []);
  assert.equal(await redis.scard(`diario:ia:u:${A}`), 0);
  void b;
});

test("Redis fora do ar: a IA NÃO entra (503) e nenhuma sessão é criada: falha fechando", opcoes, async () => {
  await limpar();
  const vivo = gateway(criarArmazemRedis(redis));
  const s = await vivo.autorizar(A);
  const morto = gateway(criarArmazemRedis(redisMorto));
  const r = await morto.ia(s.token, "/feriados");
  assert.equal(r.status, 503);
  assert.equal((await r.json()).code, "SERVICO_INDISPONIVEL");
  const c = await morto.pessoa(A, "/ia/sessoes", { method: "POST", body: "{}" });
  assert.equal(c.status, 503);
  assert.equal((await morto.pessoa(A, "/feriados")).status, 200, "a pessoa continua trabalhando normalmente");
});

test("50 chamadas ao mesmo tempo na mesma sessão: o contador de uso não perde nenhuma", opcoes, async () => {
  await limpar();
  const g = gateway(criarArmazemRedis(redis));
  const s = await g.autorizar(A);
  const respostas = await Promise.all(Array.from({ length: 50 }, () => g.ia(s.token, "/feriados")));
  assert.ok(respostas.every((r) => r.status === 200));
  await dorme(300);
  assert.equal((await (await g.pessoa(A, "/ia/sessoes")).json()).data[0].chamadas, 50);
});
