// ETAPA 2 · PASSO 3 · Token do step-up (validade de 5 minutos)
//
// Este arquivo não depende de nenhuma biblioteca: usa só o módulo "node:crypto".
// O token é opaco para quem o recebe, como pede o contrato (X-Step-Up-Token).
//
// Variável de ambiente obrigatória: STEP_UP_SECRET, com pelo menos 32 caracteres aleatórios.
// Gere uma com:  openssl rand -base64 48

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const STEP_UP_TTL_SEGUNDOS = 300;

type Carga = { sub: string; iat: number; exp: number; jti: string };

function segredo(): string {
  const s = process.env.STEP_UP_SECRET ?? "";
  if (s.length < 32) {
    throw new Error("STEP_UP_SECRET ausente ou curto demais (mínimo de 32 caracteres).");
  }
  return s;
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

function assinar(corpo: string): string {
  return b64u(createHmac("sha256", segredo()).update(corpo).digest());
}

/** Emite um token para o usuário. Chame só depois de conferir a senha. */
export function emitirTokenStepUp(
  userId: string,
  agora: number = Math.floor(Date.now() / 1000),
): { token: string; expires_at: string } {
  const carga: Carga = {
    sub: userId,
    iat: agora,
    exp: agora + STEP_UP_TTL_SEGUNDOS,
    jti: randomUUID(),
  };
  const corpo = b64u(JSON.stringify(carga));
  return {
    token: `${corpo}.${assinar(corpo)}`,
    expires_at: new Date(carga.exp * 1000).toISOString(),
  };
}

/** Confere o token. Lança erro se for inválido, adulterado, vencido ou de outro usuário. */
export function validarTokenStepUp(
  token: string | null | undefined,
  userId: string,
  agora: number = Math.floor(Date.now() / 1000),
): void {
  if (!token || typeof token !== "string" || token.length > 600) {
    throw new Error("Confirmação de senha necessária (step-up).");
  }
  const partes = token.split(".");
  if (partes.length !== 2) throw new Error("Token de step-up inválido.");

  const [corpo, assinatura] = partes;
  const esperada = Buffer.from(assinar(corpo));
  const recebida = Buffer.from(assinatura);
  if (esperada.length !== recebida.length || !timingSafeEqual(esperada, recebida)) {
    throw new Error("Token de step-up inválido.");
  }

  let carga: Carga;
  try {
    carga = JSON.parse(Buffer.from(corpo, "base64url").toString("utf8"));
  } catch {
    throw new Error("Token de step-up inválido.");
  }

  if (carga.sub !== userId) throw new Error("Token de step-up de outro usuário.");
  if (typeof carga.exp !== "number" || carga.exp <= agora) {
    throw new Error("Token de step-up vencido. Confirme a senha de novo.");
  }
}
