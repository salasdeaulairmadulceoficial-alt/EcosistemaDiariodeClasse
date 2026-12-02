import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { SignJWT } from "jose";
import { criarFonteSupabase } from "../src/dados-supabase.ts";
import { criarGateway } from "../src/gateway.ts";
import { comSegredo } from "../src/jwt.ts";
import { criarLimitador } from "../src/limite.ts";
import { ROTAS_PADRAO } from "../src/rotas.ts";
import { validarTokenStepUp } from "../src/step-up.ts";

process.env.STEP_UP_SECRET = "s".repeat(48);
const SEGREDO = "j".repeat(40);
const USER = "00000000-0000-4000-8000-000000000001";
const ITEM = "00000000-0000-4000-8000-000000000abc";

interface Pedido { metodo: string; url: URL; auth: string | undefined; apikey: string | undefined; prefer: string | undefined; accept: string | undefined }

async function servidorFalso(responder: (p: Pedido) => { status?: number; corpo: unknown; cab?: Record<string, string> }) {
  const pedidos: Pedido[] = [];
  const srv = createServer((req, res) => {
    const p: Pedido = {
      metodo: req.method ?? "", url: new URL(req.url ?? "/", "http://x"),
      auth: req.headers.authorization, apikey: req.headers.apikey as string | undefined,
      prefer: req.headers.prefer as string | undefined, accept: req.headers.accept,
    };
    pedidos.push(p);
    const r = responder(p);
    res.writeHead(r.status ?? 200, { "Content-Type": "application/json", ...(r.cab ?? {}) });
    res.end(JSON.stringify(r.corpo));
  });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { url, pedidos, fechar: () => new Promise<void>((ok) => srv.close(() => ok())) };
}

const ctx = { user_id: USER, email: "m@e.test", papel: "master", titular_id: USER, professor_id: null, modulos: ["*"] };
const jwt = () => new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(USER).setAudience("authenticated").setExpirationTime("5m").sign(new TextEncoder().encode(SEGREDO));

test("o adaptador repassa o token do USUÁRIO ao banco e monta filtros, ordem, intervalo e total", async () => {
  const f = await servidorFalso((p) =>
    p.url.pathname.endsWith("/rpc/auth_me") ? { corpo: ctx }
      : { corpo: [{ id: ITEM, nome: "X" }], cab: { "Content-Range": "0-0/42" } });
  try {
    const gw = criarGateway({
      rotas: ROTAS_PADRAO, fonte: criarFonteSupabase({ url: f.url, chavePublica: "chave-publica" }),
      verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador(), validarStepUp: validarTokenStepUp, ttlContextoMs: 0,
    });
    const t = await jwt();
    const r = await gw(new Request("http://gw.test/v1/estudantes?turma_id=" + ITEM + "&q=Maria&sort=-nome&limit=10&cursor=" +
      Buffer.from(JSON.stringify({ o: 20 })).toString("base64url") + "&count=exact", { headers: { Authorization: `Bearer ${t}` } }));
    assert.equal(r.status, 200);
    const corpo = await r.json();
    assert.equal(corpo.page.total, 42);

    const consulta = f.pedidos.find((p) => p.url.pathname.endsWith("/rest/v1/students"))!;
    assert.equal(consulta.auth, `Bearer ${t}`, "o token do usuário tem de ir ao banco, para valer o RLS");
    assert.equal(consulta.apikey, "chave-publica");
    const q = consulta.url.searchParams;
    assert.equal(q.get("turma_id"), `eq.${ITEM}`);
    assert.equal(q.get("order"), "nome.desc,id.asc");
    assert.equal(q.get("limit"), "11");
    assert.equal(q.get("offset"), "20");
    assert.equal(q.get("or"), '(nome.ilike."*Maria*",matricula.ilike."*Maria*")');
    assert.match(consulta.prefer ?? "", /count=exact/);
    const colunas = q.get("select")!.split(",");
    assert.ok(colunas.includes("cpf") && colunas.includes("nome"));
    assert.ok(!colunas.includes("senha"));
  } finally { await f.fechar(); }
});

test("professor: o select enviado ao banco não inclui cpf, rg, título nem endereço", async () => {
  const prof = { ...ctx, papel: "professor" };
  const f = await servidorFalso((p) => (p.url.pathname.endsWith("/rpc/auth_me") ? { corpo: prof } : { corpo: [] }));
  try {
    const gw = criarGateway({
      rotas: ROTAS_PADRAO, fonte: criarFonteSupabase({ url: f.url, chavePublica: "pk" }),
      verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador(), validarStepUp: validarTokenStepUp, ttlContextoMs: 0,
    });
    await gw(new Request("http://gw.test/v1/estudantes", { headers: { Authorization: `Bearer ${await jwt()}` } }));
    const sel = f.pedidos.find((p) => p.url.pathname.endsWith("/rest/v1/students"))!.url.searchParams.get("select")!.split(",");
    for (const c of ["cpf", "rg", "titulo_eleitoral", "endereco"]) assert.ok(!sel.includes(c), `${c} foi pedido ao banco`);
  } finally { await f.fechar(); }
});

test("busca com caracteres especiais não consegue injetar filtros", async () => {
  const f = await servidorFalso((p) => (p.url.pathname.endsWith("/rpc/auth_me") ? { corpo: ctx } : { corpo: [] }));
  try {
    const fonte = criarFonteSupabase({ url: f.url, chavePublica: "pk" });
    await fonte.listar("tok", {
      tabela: "students", colunas: ["id", "nome"], condicoes: [], ordem: [{ coluna: "id", desc: false }], offset: 0, buscar: 5, contar: false,
      busca: { colunas: ["nome", "matricula"], termo: 'x"),id.neq.0,(nome.eq."y' },
    });
    const or = f.pedidos[0].url.searchParams.get("or")!;
    assert.ok(!or.includes('"),'), or);
    assert.equal(or.split(".ilike.").length - 1, 2, "continuam só as duas condições previstas");
    // termo que só tem caracteres especiais não consulta o banco
    const antes = f.pedidos.length;
    const vazio = await fonte.listar("tok", { tabela: "students", colunas: ["id"], condicoes: [], ordem: [], offset: 0, buscar: 5, contar: false, busca: { colunas: ["nome"], termo: '%_*"' } });
    assert.deepEqual(vazio.linhas, []);
    assert.equal(f.pedidos.length, antes);
  } finally { await f.fechar(); }
});

test("item: consulta por id; permissão negada pelo banco (42501) vira 403", async () => {
  const f = await servidorFalso((p) => {
    if (p.url.pathname.endsWith("/rpc/auth_me")) return { corpo: ctx };
    if (p.url.pathname.endsWith("/feriados")) return { status: 403, corpo: { code: "42501", message: "permission denied for table feriados" } };
    return { corpo: { id: ITEM, nome: "ok" } };
  });
  try {
    const gw = criarGateway({
      rotas: ROTAS_PADRAO, fonte: criarFonteSupabase({ url: f.url, chavePublica: "pk" }),
      verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador(), validarStepUp: validarTokenStepUp, ttlContextoMs: 0,
    });
    const t = await jwt();
    const negado = await gw(new Request("http://gw.test/v1/feriados", { headers: { Authorization: `Bearer ${t}` } }));
    assert.equal(negado.status, 403);
    assert.equal((await negado.json()).code, "SEM_PERMISSAO");
    const item = await gw(new Request(`http://gw.test/v1/turmas/${ITEM}`, { headers: { Authorization: `Bearer ${t}` } }));
    assert.equal(item.status, 200);
    const q = f.pedidos.find((p) => p.url.pathname.endsWith("/rest/v1/turmas"))!.url.searchParams;
    assert.equal(q.get("id"), `eq.${ITEM}`);
  } finally { await f.fechar(); }
});

test("auth_me sem retorno (usuário sem acesso) vira 403 SEM_ACESSO", async () => {
  const f = await servidorFalso(() => ({ status: 403, corpo: { code: "42501", message: "sem acesso liberado" } }));
  try {
    const gw = criarGateway({
      rotas: ROTAS_PADRAO, fonte: criarFonteSupabase({ url: f.url, chavePublica: "pk" }),
      verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador(), validarStepUp: validarTokenStepUp, ttlContextoMs: 0,
    });
    const r = await gw(new Request("http://gw.test/v1/auth/me", { headers: { Authorization: `Bearer ${await jwt()}` } }));
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, "SEM_ACESSO");
  } finally { await f.fechar(); }
});
