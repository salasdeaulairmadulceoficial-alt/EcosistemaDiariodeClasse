import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import type { VerificadorJwt } from "./tipos.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Chave = Uint8Array | JWTVerifyGetKey;

function criar(chave: Chave, algoritmos: string[], issuer?: string): VerificadorJwt {
  return async (token) => {
    // Os algoritmos aceitos são fixados aqui, para ninguém trocar o algoritmo do token.
    const opcoes = {
      audience: "authenticated",
      clockTolerance: 30,
      algorithms: algoritmos,
      ...(issuer ? { issuer } : {}),
    };
    const { payload } =
      typeof chave === "function"
        ? await jwtVerify(token, chave, opcoes)
        : await jwtVerify(token, chave, opcoes);

    if (typeof payload.sub !== "string" || !UUID.test(payload.sub)) {
      throw new Error("token sem usuário");
    }
    // A chave pública do projeto também gera tokens válidos, mas com papel "anon" e sem usuário.
    if (payload.role !== "authenticated") throw new Error("token não é de usuário logado");

    return {
      sub: payload.sub,
      ...(typeof payload.email === "string" ? { email: payload.email } : {}),
      ...(typeof payload.exp === "number" ? { exp: payload.exp } : {}),
    };
  };
}

/** Projetos com segredo compartilhado (HS256). */
export function comSegredo(segredo: string, issuer?: string): VerificadorJwt {
  if (segredo.length < 32) throw new Error("segredo do JWT curto demais");
  return criar(new TextEncoder().encode(segredo), ["HS256"], issuer);
}

/** Projetos com chaves assimétricas publicadas em JWKS (ES256 ou RS256). */
export function comJwks(urlJwks: string, issuer?: string): VerificadorJwt {
  return criar(createRemoteJWKSet(new URL(urlJwks)), ["ES256", "RS256"], issuer);
}

/** Para testes e para quem já tem a função de resolução de chaves. */
export function comChave(chave: Chave, algoritmos: string[], issuer?: string): VerificadorJwt {
  return criar(chave, algoritmos, issuer);
}
