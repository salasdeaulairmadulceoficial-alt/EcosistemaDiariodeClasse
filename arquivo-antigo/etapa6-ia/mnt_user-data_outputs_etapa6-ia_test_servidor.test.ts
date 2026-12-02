// Ponta a ponta: sobe o servidor de verdade (src/servidor-node.ts) com um Redis de verdade
// e um "Supabase" falso, e confere que a ligação entre as peças funciona.

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { SignJWT } from "jose";
import { aguardarRedis, criarRedis } from "../src/redis-cliente.ts";

const TEM_REDIS = spawnSync("redis-server", ["--version"]).status === 0;
const opcoes = { skip: TEM_REDIS ? false : "redis-server não encontrado" };
const SEGREDO = "j".repeat(40);
const USER = "00000000-0000-4000-8000-000000000001";

test("servidor completo: token com issuer, cache no Redis, limite no Redis e encerramento limpo", opcoes, async () => {
  const redisProc = spawn("redis-server", ["--port", "6392", "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  const redis = criarRedis("redis://127.0.0.1:6392");
  let gw: ChildProcess | undefined;
  let consultasAoBanco = 0;
  const supa = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (u.pathname.endsWith("/rpc/auth_me")) {
      res.end(JSON.stringify({ user_id: USER, email: "m@e.test", papel: "master", titular_id: USER, professor_id: null, modulos: ["*"] }));
    } else {
      consultasAoBanco++;
      res.end(JSON.stringify([{ id: "00000000-0000-4000-8000-0000000000aa", nome: "Carnaval" }]));
    }
  });
  try {
    assert.ok(await aguardarRedis(redis, 8000));
    supa.listen(0, "127.0.0.1");
    await once(supa, "listening");
    const urlSupa = `http://127.0.0.1:${(supa.address() as AddressInfo).port}`;

    gw = spawn("node", ["--experimental-strip-types", "--no-warnings", "src/servidor-node.ts"], {
      env: { ...process.env, SUPABASE_URL: urlSupa, SUPABASE_PUBLISHABLE_KEY: "pk", SUPABASE_JWT_SECRET: SEGREDO,
             STEP_UP_SECRET: "s".repeat(48), REDIS_URL: "redis://127.0.0.1:6392", PORT: "8792" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let saida = "";
    gw.stdout!.on("data", (d) => (saida += d));
    gw.stderr!.on("data", (d) => (saida += d));
    const fim = Date.now() + 8000;
    while (!saida.includes("Gateway em") && Date.now() < fim) await new Promise((r) => setTimeout(r, 50));
    assert.ok(saida.includes("Gateway em"), `servidor não subiu:\n${saida}`);
    assert.match(saida, /"situacao":"conectado"/);

    const jwt = await new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(USER)
      .setAudience("authenticated").setIssuer(`${urlSupa}/auth/v1`).setExpirationTime("5m").sign(new TextEncoder().encode(SEGREDO));
    const pedir = (c = "/v1/feriados", t = jwt) => fetch(`http://127.0.0.1:8792${c}`, { headers: { Authorization: `Bearer ${t}` } });

    const r1 = await pedir(); const r2 = await pedir();
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-cache"), "MISS");
    assert.equal(r2.headers.get("x-cache"), "HIT");
    assert.equal(consultasAoBanco, 1);
    assert.equal(r1.headers.get("ratelimit-limit"), "300");
    assert.equal(r2.headers.get("ratelimit-remaining"), "298"); // 300 menos 2 pedidos

    const chaves = await redis.keys("diario:*");
    for (const prefixo of ["diario:rl:", "diario:rd:", "diario:ctx:"]) assert.ok(chaves.some((k) => k.startsWith(prefixo)), `faltou ${prefixo}`);

    // token sem o issuer do projeto é recusado
    const semIssuer = await new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(USER)
      .setAudience("authenticated").setExpirationTime("5m").sign(new TextEncoder().encode(SEGREDO));
    assert.equal((await pedir("/v1/feriados", semIssuer)).status, 401);

    // encerramento limpo
    gw.kill("SIGTERM");
    const [codigo] = (await once(gw, "exit")) as [number | null];
    assert.equal(codigo, 0, `saída esperada 0, veio ${codigo}`);
  } finally {
    gw?.kill();
    supa.close();
    redis.disconnect();
    redisProc.kill();
  }
});
