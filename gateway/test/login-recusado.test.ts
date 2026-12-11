import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT } from "jose";
import { criarGateway } from "../src/gateway.ts";
import { comSegredo } from "../src/jwt.ts";
import { criarLimitador } from "../src/limite.ts";
import { ROTAS_PADRAO } from "../src/rotas.ts";
import { validarTokenStepUp } from "../src/step-up.ts";
import type { FonteDeDados } from "../src/tipos.ts";

process.env.STEP_UP_SECRET = "s".repeat(48);
const SEGREDO = "j".repeat(40);
const ISSUER_CERTO = "https://projeto-certo.supabase.co/auth/v1";
const ISSUER_ERRADO = "https://outro-projeto.supabase.co/auth/v1";
const SUB = "00000000-0000-4000-8000-000000000010";

const jwt = (iss: string, expiraEm = Math.floor(Date.now() / 1000) + 3600) =>
  new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(SUB).setAudience("authenticated").setIssuer(iss).setIssuedAt().setExpirationTime(expiraEm).sign(new TextEncoder().encode(SEGREDO));

function gatewayComLog() {
  const logs: Record<string, unknown>[] = [];
  const fonte: FonteDeDados = { async contexto() { return null; }, async listar() { return { linhas: [] }; }, async obter() { return null; } };
  const gw = criarGateway({
    rotas: ROTAS_PADRAO, fonte, verificarJwt: comSegredo(SEGREDO, ISSUER_CERTO), limitador: criarLimitador({ limite: 100 }),
    validarStepUp: validarTokenStepUp, log: (r) => logs.push(r),
  });
  const chamar = (token: string) => gw(new Request("http://gw.test/v1/auth/me", { headers: { Authorization: `Bearer ${token}` } }));
  return { chamar, logs };
}

test("login de outro projeto Supabase: 401 e o log mostra o emissor do token, nunca o token", async () => {
  const { chamar, logs } = gatewayComLog();
  const token = await jwt(ISSUER_ERRADO);
  const res = await chamar(token);
  assert.equal(res.status, 401);
  const reg = logs.find((l) => l.evento === "login_recusado");
  assert.ok(reg);
  assert.equal(reg.motivo, "ERR_JWT_CLAIM_VALIDATION_FAILED");
  assert.equal(reg.claim, "iss");
  assert.equal(reg.iss_do_token, ISSUER_ERRADO);
  assert.ok(!JSON.stringify(logs).includes(token));
});

test("login vencido e login com assinatura errada têm motivos diferentes no log", async () => {
  const { chamar, logs } = gatewayComLog();
  assert.equal((await chamar(await jwt(ISSUER_CERTO, Math.floor(Date.now() / 1000) - 3600))).status, 401);
  const falso = await new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(SUB).setAudience("authenticated").setIssuer(ISSUER_CERTO)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 3600).sign(new TextEncoder().encode("x".repeat(40)));
  assert.equal((await chamar(falso)).status, 401);
  assert.deepEqual(logs.filter((l) => l.evento === "login_recusado").map((l) => l.motivo), ["ERR_JWT_EXPIRED", "ERR_JWS_SIGNATURE_VERIFICATION_FAILED"]);
});

test("lixo no lugar do token não derruba o gateway e vira 401 com motivo", async () => {
  const { chamar, logs } = gatewayComLog();
  assert.equal((await chamar("isto-nao-e-um-jwt")).status, 401);
  assert.ok(logs.some((l) => l.evento === "login_recusado" && typeof l.motivo === "string"));
});
