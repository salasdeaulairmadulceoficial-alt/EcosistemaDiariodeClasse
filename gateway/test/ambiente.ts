// Apoio dos testes. Usam um RabbitMQ e um PostgreSQL DE VERDADE.
//   AMQP_URL_TESTE      padrão: amqp://guest:guest@127.0.0.1:5672/%2Fteste   (crie o vhost /teste)
//   DATABASE_URL_TESTE  padrão: postgres://postgres:teste@127.0.0.1:5432/postgres (o banco de teste é recriado)
// Sem eles, os testes que precisam são pulados, e dizem isso.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import amqp from "amqplib";
import pg from "pg";
import { criarEvento, criarValidador, TOPOLOGIA_PADRAO } from "../src/evento.ts";
import { criarGerente } from "../src/conexao.ts";
import { declararTopologia, nomeFilaMorta, nomeFilaRetry } from "../src/topologia.ts";
import type { OpcoesTopologia } from "../src/topologia.ts";
import type { Evento, Topologia } from "../src/tipos.ts";

export const AMQP_URL = process.env.AMQP_URL_TESTE ?? "amqp://guest:guest@127.0.0.1:5672/%2Fteste";
export const PG_ADMIN_URL = process.env.DATABASE_URL_TESTE ?? "postgres://postgres:teste@127.0.0.1:5432/postgres";
export const NOME_BANCO = "diario_mq_teste";
/** Esperas curtas, para os testes de nova tentativa não demorarem. */
export const ATRASOS_TESTE = [150, 300];
export const validador = criarValidador();
export const T: Topologia = TOPOLOGIA_PADRAO;
export const TENANT = "00000000-0000-4000-8000-0000000000a1";
export const ATOR = "00000000-0000-4000-8000-0000000000a2";

export const dorme = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function esperarAte(cond: () => boolean | Promise<boolean>, limiteMs = 8000, passoMs = 25): Promise<void> {
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    if (await cond()) return;
    await dorme(passoMs);
  }
  if (!(await cond())) throw new Error(`condição não ficou verdadeira em ${limiteMs} ms`);
}

async function tentar<T>(fn: () => Promise<T>, ms = 2000): Promise<boolean> {
  try {
    await Promise.race([fn(), dorme(ms).then(() => Promise.reject(new Error("tempo")))]);
    return true;
  } catch {
    return false;
  }
}

export const TEM_BROKER = await tentar(async () => {
  const c = await amqp.connect(AMQP_URL);
  await c.close();
});
export const TEM_PG = await tentar(async () => {
  const p = new pg.Pool({ connectionString: PG_ADMIN_URL, max: 1 });
  await p.query("select 1");
  await p.end();
});
export const opcoesBroker = { skip: TEM_BROKER ? false : "RabbitMQ de teste indisponível (veja test/ambiente.ts)" };
export const opcoesBrokerEPg = {
  skip: TEM_BROKER && TEM_PG ? false : "RabbitMQ ou PostgreSQL de teste indisponível (veja test/ambiente.ts)",
};

// ------------------------------------------------------------------------- amostras a partir do contrato
function gerar(s: any): unknown {
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum[0];
  let t = s.type;
  if (Array.isArray(t)) t = t.find((x: string) => x !== "null") ?? "string";
  switch (t) {
    case "object": {
      const o: Record<string, unknown> = {};
      for (const k of s.required ?? Object.keys(s.properties ?? {})) o[k] = gerar(s.properties[k]);
      return o;
    }
    case "array":
      return [gerar(s.items)];
    case "integer":
      return 1;
    case "number":
      return 1.5;
    case "boolean":
      return true;
    default:
      if (s.format === "uuid") return randomUUID();
      if (s.format === "date") return "2026-01-15";
      if (s.format === "date-time") return new Date().toISOString();
      if (typeof s.pattern === "string" && s.pattern.includes("(0[1-9]|1[0-2])")) return "2026-11";
      return "x".repeat(Math.max(1, s.minLength ?? 1));
  }
}

/** Um evento válido de qualquer tipo, montado a partir do schema do contrato. */
export function amostraEvento(tipo: string, sobre: Record<string, unknown> = {}, id?: string): Evento {
  const dataSchema = (T.schemas[tipo] as any).properties.data;
  const data = { ...(gerar(dataSchema) as Record<string, unknown>), ...sobre };
  return criarEvento(tipo, data, { tenantId: TENANT, actorId: ATOR, ...(id ? { id } : {}) });
}

// ------------------------------------------------------------------------- broker
/** A fila do coordenador da saga só existe quando a topologia é declarada com política de saga. */
let coordenadorDeclarado = false;

export function nomesDeFilas(t: Topologia = T, atrasos: number[] = ATRASOS_TESTE, incluirCoordenador = coordenadorDeclarado): string[] {
  const base = [
    ...t.filasEventos.map((f) => f.nome),
    ...t.filasComandos.map((f) => f.nome),
    ...t.filasCompensacao.map((f) => f.nome),
    ...(incluirCoordenador ? ["diario.saga.coordenador"] : []),
  ];
  return base.flatMap((n) => [n, nomeFilaMorta(n), ...atrasos.map((a) => nomeFilaRetry(n, a))]);
}

let conexaoAdmin: Awaited<ReturnType<typeof amqp.connect>> | undefined;
async function admin() {
  if (!conexaoAdmin) {
    const c = await amqp.connect(AMQP_URL);
    c.on("error", () => {});
    c.on("close", () => {
      if (conexaoAdmin === c) conexaoAdmin = undefined; // os testes derrubam conexões de propósito
    });
    conexaoAdmin = c;
  }
  return conexaoAdmin;
}

export async function contarMensagens(fila: string): Promise<number> {
  const ch = await (await admin()).createChannel();
  ch.on("error", () => {}); // fila inexistente fecha o canal; o erro chega pela promessa
  try {
    return (await ch.checkQueue(fila)).messageCount;
  } finally {
    await ch.close().catch(() => {});
  }
}

export async function pegarMensagens(fila: string): Promise<{ corpo: any; headers: Record<string, any>; props: any }[]> {
  const ch = await (await admin()).createChannel();
  ch.on("error", () => {});
  const saida: { corpo: any; headers: Record<string, any>; props: any }[] = [];
  try {
    for (;;) {
      const m = await ch.get(fila, { noAck: true });
      if (!m) break;
      let corpo: unknown;
      try { corpo = JSON.parse(m.content.toString("utf8")); } catch { corpo = m.content.toString("utf8"); }
      saida.push({ corpo, headers: (m.properties.headers ?? {}) as Record<string, any>, props: m.properties });
    }
  } finally {
    await ch.close().catch(() => {});
  }
  return saida;
}

/** Apaga tudo do broker de teste e declara a topologia de novo. */
export async function prepararBroker(opcoes: OpcoesTopologia = {}): Promise<void> {
  const ch = await (await admin()).createConfirmChannel();
  ch.on("error", () => {});
  for (const n of nomesDeFilas(T, [...ATRASOS_TESTE, 5000, 30000, 300000], true)) await ch.deleteQueue(n);
  for (const e of ["diario.events", "diario.commands", "diario.dlx", "diario.retry"]) await ch.deleteExchange(e);
  await declararTopologia(ch, T, { atrasosMs: ATRASOS_TESTE, ...opcoes });
  coordenadorDeclarado = Boolean(opcoes.politicaSaga && Object.keys(opcoes.politicaSaga).length);
  await ch.close();
}

export async function purgarTudo(): Promise<void> {
  const ch = await (await admin()).createChannel();
  ch.on("error", () => {});
  for (const n of nomesDeFilas()) await ch.purgeQueue(n);
  await ch.close().catch(() => {});
}

/** Publica um corpo qualquer, sem validação (para simular mensagens ruins). */
export async function publicarCru(exchange: string, chave: string, corpo: string | Buffer, props: Record<string, unknown> = {}) {
  const ch = await (await admin()).createConfirmChannel();
  await new Promise<void>((ok, erro) =>
    ch.publish(exchange, chave, Buffer.isBuffer(corpo) ? corpo : Buffer.from(corpo), { persistent: true, ...props }, (e) => (e ? erro(e) : ok())),
  );
  await ch.close().catch(() => {});
}

export function novoGerente(url = AMQP_URL) {
  return criarGerente(url, { atrasoInicialMs: 100, esperaMaxMs: 6000 });
}

export async function fecharAdmin() {
  await conexaoAdmin?.close().catch(() => {});
  conexaoAdmin = undefined;
}

// ------------------------------------------------------------------------- banco
let poolTeste: pg.Pool | undefined;
export async function prepararBanco(): Promise<pg.Pool> {
  if (poolTeste) {
    await poolTeste.query("TRUNCATE public.outbox_eventos, public.eventos_processados, public.efeitos, public.estado_contrato");
    return poolTeste;
  }
  const adm = new pg.Pool({ connectionString: PG_ADMIN_URL, max: 1 });
  await adm.query(`DROP DATABASE IF EXISTS ${NOME_BANCO} WITH (FORCE)`);
  await adm.query(`CREATE DATABASE ${NOME_BANCO}`);
  await adm.query(`DO $$ DECLARE r text; BEGIN
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
    END LOOP; END $$`);
  await adm.end();
  const url = new URL(PG_ADMIN_URL);
  url.pathname = `/${NOME_BANCO}`;
  poolTeste = new pg.Pool({ connectionString: url.toString(), max: 10 });
  for (const f of ["01_outbox.sql", "02_inbox.sql"]) {
    await poolTeste.query(readFileSync(new URL(`../../sql/${f}`, import.meta.url), "utf8"));
  }
  await poolTeste.query(`
    CREATE TABLE public.efeitos (id text PRIMARY KEY, criado_em timestamptz DEFAULT now());
    CREATE TABLE public.estado_contrato (contrato_id text PRIMARY KEY, status text NOT NULL);
    GRANT USAGE ON SCHEMA public TO authenticated, service_role;`);
  return poolTeste;
}
export async function fecharBanco() {
  await poolTeste?.end();
  poolTeste = undefined;
}
