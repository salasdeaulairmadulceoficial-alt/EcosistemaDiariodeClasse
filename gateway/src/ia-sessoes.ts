// Sessões da IA: o usuário autoriza a IA a LER os dados dele, por tempo limitado e revogável.
//
// Como funciona:
//  - O usuário, logado, cria a sessão. Recebe um token opaco (prefixo ia_), mostrado UMA vez.
//  - O gateway guarda só o RESUMO (SHA-256) do token e o login do usuário CIFRADO (AES-256-GCM).
//  - A IA manda o token ia_. O gateway acha a sessão, usa o login do usuário para falar com o banco
//    (então as regras de linha valem como se fosse o usuário) e aplica os limites da IA.
//  - A sessão nunca dura mais que o login do usuário; revogar tem efeito na hora.
//
// O armazenamento só vê dados cifrados. Quem roubar o Redis não ganha logins de usuário sem a chave
// (IA_SESSAO_CHAVE), que fica só no gateway.

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

export const PREFIXO_TOKEN_IA = "ia_";
const FORMATO_TOKEN = /^ia_[A-Za-z0-9_-]{43}$/;

/** O que fica guardado: nunca o token, nunca o login em claro. */
export interface SessaoArmazenada {
  id: string;
  sub: string;
  jwtCifrado: string;
  nivelMax: number;
  criadaEm: string;
  expiraEm: string;
  rotulo: string | null;
}

export interface UsoSessao {
  ultimoUsoEm: string | null;
  chamadas: number;
}

export interface ArmazemSessoesIa {
  criar(s: SessaoArmazenada, tokenHash: string): Promise<void>;
  obterPorHash(tokenHash: string): Promise<SessaoArmazenada | null>;
  listar(sub: string): Promise<(SessaoArmazenada & UsoSessao)[]>;
  /** false se a sessão não existe ou não é deste usuário. */
  revogar(sub: string, id: string): Promise<boolean>;
  revogarTodas(sub: string): Promise<number>;
  registrarUso(id: string, agoraIso: string): Promise<void>;
}

/** O que o gateway usa durante uma chamada da IA. */
export interface SessaoIa {
  id: string;
  sub: string;
  /** O login do usuário, decifrado, só em memória, só para esta chamada. */
  jwt: string;
  nivelMax: number;
  expiraEm: string;
  rotulo: string | null;
}

export interface SessaoPublica {
  id: string;
  nivel_max: number;
  criada_em: string;
  expira_em: string;
  rotulo: string | null;
  ultimo_uso_em: string | null;
  chamadas: number;
}

export class ErroSessaoIa extends Error {
  codigo: "LOGIN_PERTO_DE_VENCER" | "PARAMETRO_INVALIDO";
  constructor(codigo: ErroSessaoIa["codigo"], mensagem: string) {
    super(mensagem);
    this.name = "ErroSessaoIa";
    this.codigo = codigo;
  }
}

// ----------------------------------------------------------------------------- cifra e resumo
export function chaveDeBase64(b64: string): Buffer {
  const k = Buffer.from(b64, "base64");
  if (k.length !== 32) throw new Error("IA_SESSAO_CHAVE deve ter 32 bytes em base64 (gere com: openssl rand -base64 32)");
  return k;
}

export function cifrar(texto: string, chave: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", chave, iv);
  const ct = Buffer.concat([c.update(texto, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** Lança erro se a chave estiver errada ou se o texto tiver sido adulterado. */
export function decifrar(cifrado: string, chave: Buffer): string {
  const [v, iv, tag, ct] = cifrado.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("formato inválido");
  const d = createDecipheriv("aes-256-gcm", chave, Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

export function resumoDoToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function ehTokenIa(valor: string): boolean {
  return valor.startsWith(PREFIXO_TOKEN_IA);
}

// ----------------------------------------------------------------------------- serviço
export interface OpcoesServicoIa {
  armazem: ArmazemSessoesIa;
  chave: Buffer;
  agora?: () => number;
  duracaoPadraoMin?: number;
  duracaoMaxMin?: number;
  /** Folga entre o fim da sessão e o fim do login do usuário. Padrão: 60 s. */
  margemLoginSeg?: number;
  /** Abaixo disto de login restante, recusa criar a sessão. Padrão: 120 s. */
  minimoLoginSeg?: number;
}

export interface ServicoSessoesIa {
  criar(p: { sub: string; jwt: string; jwtExp?: number; duracaoMin?: number; rotulo?: string | null; nivelMax?: number }): Promise<{ token: string; sessao: SessaoPublica }>;
  validar(token: string): Promise<SessaoIa | null>;
  listar(sub: string): Promise<SessaoPublica[]>;
  revogar(sub: string, id: string): Promise<boolean>;
  revogarTodas(sub: string): Promise<number>;
  registrarUso(id: string): Promise<void>;
}

export function criarServicoSessoesIa(o: OpcoesServicoIa): ServicoSessoesIa {
  const agora = o.agora ?? Date.now;
  const padrao = o.duracaoPadraoMin ?? 30;
  const maximo = o.duracaoMaxMin ?? 60;
  const margem = o.margemLoginSeg ?? 60;
  const minimo = o.minimoLoginSeg ?? 120;

  const publica = (s: SessaoArmazenada, u?: UsoSessao): SessaoPublica => ({
    id: s.id,
    nivel_max: s.nivelMax,
    criada_em: s.criadaEm,
    expira_em: s.expiraEm,
    rotulo: s.rotulo,
    ultimo_uso_em: u?.ultimoUsoEm ?? null,
    chamadas: u?.chamadas ?? 0,
  });

  return {
    async criar(p) {
      const nivelMax = p.nivelMax ?? 1;
      if (nivelMax !== 1) throw new ErroSessaoIa("PARAMETRO_INVALIDO", "Nesta versão a IA só pode ter nível 1 (leitura).");
      const dur = p.duracaoMin ?? padrao;
      if (!Number.isInteger(dur) || dur < 5 || dur > maximo) {
        throw new ErroSessaoIa("PARAMETRO_INVALIDO", `duracao_min deve estar entre 5 e ${maximo}.`);
      }
      const rotulo = p.rotulo ?? null;
      if (rotulo !== null && (typeof rotulo !== "string" || rotulo.length < 1 || rotulo.length > 80)) {
        throw new ErroSessaoIa("PARAMETRO_INVALIDO", "rotulo deve ter de 1 a 80 caracteres.");
      }
      const t = agora();
      let fim = t + dur * 60_000;
      if (typeof p.jwtExp === "number") {
        const restante = p.jwtExp - Math.floor(t / 1000);
        if (restante < minimo) throw new ErroSessaoIa("LOGIN_PERTO_DE_VENCER", "O seu login está perto de vencer. Entre de novo e tente outra vez.");
        fim = Math.min(fim, (p.jwtExp - margem) * 1000); // a sessão nunca passa do login do usuário
      }
      const token = PREFIXO_TOKEN_IA + randomBytes(32).toString("base64url");
      const s: SessaoArmazenada = {
        id: randomUUID(),
        sub: p.sub,
        jwtCifrado: cifrar(p.jwt, o.chave),
        nivelMax,
        criadaEm: new Date(t).toISOString(),
        expiraEm: new Date(fim).toISOString(),
        rotulo,
      };
      await o.armazem.criar(s, resumoDoToken(token));
      return { token, sessao: publica(s) };
    },

    async validar(token) {
      if (!FORMATO_TOKEN.test(token)) return null;
      const s = await o.armazem.obterPorHash(resumoDoToken(token));
      if (!s || Date.parse(s.expiraEm) <= agora()) return null;
      let jwt: string;
      try {
        jwt = decifrar(s.jwtCifrado, o.chave);
      } catch {
        return null; // adulterado, ou chave trocada: a sessão não serve
      }
      return { id: s.id, sub: s.sub, jwt, nivelMax: s.nivelMax, expiraEm: s.expiraEm, rotulo: s.rotulo };
    },

    async listar(sub) {
      const t = agora();
      return (await o.armazem.listar(sub))
        .filter((s) => Date.parse(s.expiraEm) > t)
        .sort((a, b) => a.criadaEm.localeCompare(b.criadaEm))
        .map((s) => publica(s, s));
    },
    revogar: (sub, id) => o.armazem.revogar(sub, id),
    revogarTodas: (sub) => o.armazem.revogarTodas(sub),
    registrarUso: (id) => o.armazem.registrarUso(id, new Date(agora()).toISOString()),
  };
}

// ----------------------------------------------------------------------------- armazém em memória
/** Para testes e uso sem Redis. Não é compartilhado entre instâncias. */
export function criarArmazemMemoria(agora: () => number = Date.now): ArmazemSessoesIa {
  const porHash = new Map<string, SessaoArmazenada>();
  const uso = new Map<string, UsoSessao>();
  const vivas = () => [...porHash.entries()].filter(([, s]) => Date.parse(s.expiraEm) > agora());
  return {
    async criar(s, h) { porHash.set(h, s); },
    async obterPorHash(h) { return porHash.get(h) ?? null; },
    async listar(sub) { return vivas().filter(([, s]) => s.sub === sub).map(([, s]) => ({ ...s, ultimoUsoEm: uso.get(s.id)?.ultimoUsoEm ?? null, chamadas: uso.get(s.id)?.chamadas ?? 0 })); },
    async revogar(sub, id) {
      for (const [h, s] of porHash) if (s.id === id && s.sub === sub) { porHash.delete(h); uso.delete(id); return true; }
      return false;
    },
    async revogarTodas(sub) {
      let n = 0;
      for (const [h, s] of [...porHash]) if (s.sub === sub) { porHash.delete(h); uso.delete(s.id); n++; }
      return n;
    },
    async registrarUso(id, iso) {
      const u = uso.get(id) ?? { ultimoUsoEm: null, chamadas: 0 };
      uso.set(id, { ultimoUsoEm: iso, chamadas: u.chamadas + 1 });
    },
  };
}

// ----------------------------------------------------------------------------- armazém no Redis
/**
 * Redis compartilhado entre instâncias. Se o Redis falhar, as operações LANÇAM erro e o gateway
 * responde 503: sessão da IA NUNCA é aceita sem conferir (falha fechando).
 */
export function criarArmazemRedis(redis: Redis, agora: () => number = Date.now, prefixo = "diario:"): ArmazemSessoesIa {
  const kSessao = (h: string) => `${prefixo}ia:s:${h}`;
  const kId = (id: string) => `${prefixo}ia:id:${id}`;
  const kUsuario = (sub: string) => `${prefixo}ia:u:${sub}`;
  const kUso = (id: string) => `${prefixo}ia:uso:${id}`;
  const ttlSeg = (s: SessaoArmazenada) => Math.max(1, Math.ceil((Date.parse(s.expiraEm) - agora()) / 1000));

  async function aposentar(sub: string, id: string, hash: string | null) {
    const m = redis.multi().del(kId(id)).del(kUso(id)).srem(kUsuario(sub), id);
    if (hash) m.del(kSessao(hash));
    await m.exec();
  }

  return {
    async criar(s, hash) {
      const ttl = ttlSeg(s);
      await redis
        .multi()
        .set(kSessao(hash), JSON.stringify(s), "EX", ttl)
        .set(kId(s.id), hash, "EX", ttl)
        .sadd(kUsuario(s.sub), s.id)
        .expire(kUsuario(s.sub), 2 * 3600)
        .exec();
    },
    async obterPorHash(hash) {
      const v = await redis.get(kSessao(hash));
      return v ? (JSON.parse(v) as SessaoArmazenada) : null;
    },
    async listar(sub) {
      const ids = await redis.smembers(kUsuario(sub));
      const saida: (SessaoArmazenada & UsoSessao)[] = [];
      for (const id of ids) {
        const hash = await redis.get(kId(id));
        const bruto = hash ? await redis.get(kSessao(hash)) : null;
        if (!bruto) { await redis.srem(kUsuario(sub), id); continue; } // venceu ou foi revogada
        const u = await redis.hgetall(kUso(id));
        saida.push({ ...(JSON.parse(bruto) as SessaoArmazenada), ultimoUsoEm: u.ultimo ?? null, chamadas: Number(u.chamadas ?? 0) });
      }
      return saida;
    },
    async revogar(sub, id) {
      const hash = await redis.get(kId(id));
      const bruto = hash ? await redis.get(kSessao(hash)) : null;
      if (!hash || !bruto) return false;
      if ((JSON.parse(bruto) as SessaoArmazenada).sub !== sub) return false; // não é dele: age como se não existisse
      await aposentar(sub, id, hash);
      return true;
    },
    async revogarTodas(sub) {
      let n = 0;
      for (const id of await redis.smembers(kUsuario(sub))) {
        const hash = await redis.get(kId(id));
        const existe = hash ? (await redis.exists(kSessao(hash))) === 1 : false;
        await aposentar(sub, id, hash);
        if (existe) n++;
      }
      return n;
    },
    async registrarUso(id, iso) {
      const ttl = await redis.ttl(kId(id));
      const m = redis.multi().hincrby(kUso(id), "chamadas", 1).hset(kUso(id), "ultimo", iso);
      if (ttl > 0) m.expire(kUso(id), ttl);
      await m.exec();
    },
  };
}
