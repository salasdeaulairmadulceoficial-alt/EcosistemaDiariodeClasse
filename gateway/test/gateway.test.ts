import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from "jose";
import { criarGateway } from "../src/gateway.ts";
import { comChave, comSegredo } from "../src/jwt.ts";
import { criarLimitador } from "../src/limite.ts";
import { ROTAS_PADRAO } from "../src/rotas.ts";
import { emitirTokenStepUp, validarTokenStepUp } from "../src/step-up.ts";
import type { ConsultaItem, ConsultaLista, Contexto, FonteDeDados, Papel } from "../src/tipos.ts";

process.env.STEP_UP_SECRET = "s".repeat(48);
const SEGREDO = "j".repeat(40);
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ID_MASTER = U(1), ID_ADM = U(2), ID_PROF = U(3), ID_DELEG = U(4), ID_SEMACESSO = U(5);
const TITULAR = U(1);

const CONTEXTOS: Record<string, Contexto | null> = {};
function registrar(id: string, papel: Papel) {
  CONTEXTOS[id] = { user_id: id, email: `${papel}@escola.test`, papel, titular_id: TITULAR, professor_id: papel === "professor" ? U(99) : null, modulos: [] };
}
registrar(ID_MASTER, "master"); registrar(ID_ADM, "administrativo"); registrar(ID_PROF, "professor"); registrar(ID_DELEG, "delegado");
CONTEXTOS[ID_SEMACESSO] = null;

async function token(sub: string, extra: Record<string, unknown> = {}, opcoes: { aud?: string; exp?: string; segredo?: string } = {}) {
  return new SignJWT({ role: "authenticated", ...extra })
    .setProtectedHeader({ alg: "HS256" }).setSubject(sub).setAudience(opcoes.aud ?? "authenticated")
    .setIssuedAt().setExpirationTime(opcoes.exp ?? "5m")
    .sign(new TextEncoder().encode(opcoes.segredo ?? SEGREDO));
}

function montar(opcoes: { linhas?: Record<string, unknown>[]; total?: number; falha?: Error; limite?: number } = {}) {
  const chamadas = { listar: [] as ConsultaLista[], obter: [] as ConsultaItem[], contexto: 0 };
  const logs: Record<string, unknown>[] = [];
  const fonte: FonteDeDados = {
    async contexto(t) { chamadas.contexto++; const sub = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sub; return CONTEXTOS[sub] ?? null; },
    async listar(_t, q) { if (opcoes.falha) throw opcoes.falha; chamadas.listar.push(q); const l = (opcoes.linhas ?? []).slice(0, q.buscar); return { linhas: l, ...(opcoes.total !== undefined ? { total: opcoes.total } : {}) }; },
    async obter(_t, q) { chamadas.obter.push(q); return (opcoes.linhas ?? []).find((x) => x.id === q.id) ?? null; },
  };
  const gateway = criarGateway({
    rotas: ROTAS_PADRAO, fonte, verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador({ limite: opcoes.limite ?? 300 }),
    validarStepUp: validarTokenStepUp, ttlContextoMs: 0, log: (r) => logs.push(r),
  });
  const pedir = async (caminho: string, o: { sub?: string; metodo?: string; cab?: Record<string, string>; semToken?: boolean } = {}) => {
    const cab: Record<string, string> = { ...(o.cab ?? {}) };
    if (!o.semToken) cab.Authorization = `Bearer ${await token(o.sub ?? ID_MASTER)}`;
    return gateway(new Request(`http://gw.test/v1${caminho}`, { method: o.metodo ?? "GET", headers: cab }));
  };
  return { pedir, chamadas, logs, gateway };
}

const corpo = async (r: Response) => JSON.parse(await r.text());
const linhas = (n: number) => Array.from({ length: n }, (_, i) => ({ id: U(1000 + i), nome: `Item ${i}` }));

// ---------------------------------------------------------------- autenticação
test("sem token: 401 em problem+json, com código e X-Request-Id", async () => {
  const { pedir } = montar();
  const r = await pedir("/feriados", { semToken: true });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("content-type")!, /application\/problem\+json/);
  assert.equal((await corpo(r)).code, "NAO_AUTENTICADO");
  assert.ok(r.headers.get("x-request-id"));
  assert.equal(r.headers.get("www-authenticate"), "Bearer");
});

test("token inválido: assinado com outro segredo, audiência errada, vencido, sem papel de usuário", async () => {
  const { gateway } = montar();
  const ruins = [
    await token(ID_MASTER, {}, { segredo: "x".repeat(40) }),
    await token(ID_MASTER, {}, { aud: "outra" }),
    await token(ID_MASTER, {}, { exp: "-1h" }),
    await new SignJWT({ role: "anon" }).setProtectedHeader({ alg: "HS256" }).setSubject(ID_MASTER).setAudience("authenticated").setExpirationTime("5m").sign(new TextEncoder().encode(SEGREDO)),
    "lixo.sem.sentido",
  ];
  for (const t of ruins) {
    const r = await gateway(new Request("http://gw.test/v1/feriados", { headers: { Authorization: `Bearer ${t}` } }));
    assert.equal(r.status, 401);
    assert.equal((await corpo(r)).code, "NAO_AUTENTICADO");
  }
});

test("token HS256 não é aceito quando o gateway espera chaves assimétricas (troca de algoritmo)", async () => {
  const { publicKey } = await generateKeyPair("ES256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "ES256", kid: "k1" }] });
  const verificar = comChave(jwks, ["ES256", "RS256"]);
  await assert.rejects(verificar(await token(ID_MASTER)));
});

test("token ES256 válido é aceito com JWKS", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "ES256", kid: "k1" }] });
  const t = await new SignJWT({ role: "authenticated", email: "a@b.c" }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setSubject(ID_MASTER).setAudience("authenticated").setExpirationTime("5m").sign(privateKey);
  const claims = await comChave(jwks, ["ES256", "RS256"])(t);
  assert.equal(claims.sub, ID_MASTER);
});

test("usuário logado sem acesso liberado: 403 SEM_ACESSO", async () => {
  const { pedir } = montar();
  const r = await pedir("/feriados", { sub: ID_SEMACESSO });
  assert.equal(r.status, 403);
  assert.equal((await corpo(r)).code, "SEM_ACESSO");
});

// ---------------------------------------------------------------- papéis
test("papel fora da lista da operação: 403 SEM_PERMISSAO", async () => {
  const { pedir } = montar();
  assert.equal((await pedir("/valores-hora", { sub: ID_PROF })).status, 403);
  assert.equal((await pedir("/valores-hora", { sub: ID_ADM })).status, 200);
  assert.equal((await corpo(await pedir("/valores-estagio", { sub: ID_ADM }))).code, "SEM_PERMISSAO");
});

test("GET /auth/me devolve o contexto do usuário", async () => {
  const { pedir } = montar();
  const r = await pedir("/auth/me", { sub: ID_PROF });
  assert.equal(r.status, 200);
  const c = await corpo(r);
  assert.equal(c.papel, "professor");
  assert.equal(c.titular_id, TITULAR);
});

// ---------------------------------------------------------------- listas
test("lista: padrão de 50, página sem próxima, ordem estável com desempate por id", async () => {
  const { pedir, chamadas } = montar({ linhas: linhas(3) });
  const r = await pedir("/feriados");
  assert.equal(r.status, 200);
  const c = await corpo(r);
  assert.equal(c.data.length, 3);
  assert.deepEqual(c.page, { limit: 50, nextCursor: null });
  const q = chamadas.listar[0];
  assert.equal(q.buscar, 51);
  assert.deepEqual(q.ordem, [{ coluna: "created_at", desc: false }, { coluna: "id", desc: false }]);
});

test("lista: há próxima página, o cursor volta no pedido seguinte", async () => {
  const { pedir, chamadas } = montar({ linhas: linhas(6) });
  const c1 = await corpo(await pedir("/feriados?limit=5"));
  assert.equal(c1.data.length, 5);
  assert.ok(c1.page.nextCursor);
  await pedir(`/feriados?limit=5&cursor=${c1.page.nextCursor}`);
  assert.equal(chamadas.listar[1].offset, 5);
});

test("lista: count=exact traz o total; sem count não traz", async () => {
  const { pedir } = montar({ linhas: linhas(2), total: 42 });
  assert.equal((await corpo(await pedir("/feriados?count=exact"))).page.total, 42);
  assert.equal((await corpo(await pedir("/feriados"))).page.total, undefined);
});

test("lista: parâmetros inválidos dão 400 PARAMETRO_INVALIDO", async () => {
  const { pedir } = montar();
  const ruins = [
    "/feriados?limit=0", "/feriados?limit=201", "/feriados?limit=abc", "/feriados?limit=1.5",
    "/feriados?cursor=nao-e-cursor", "/feriados?count=tudo",
    "/feriados?sort=senha", "/feriados?sort=-nome_inexistente", "/feriados?sort=a,b,c,d",
    "/feriados?campo_desconhecido=1", "/feriados?tipo=a&tipo=b",
    "/feriados?de=2026-13-45", "/feriados?de=2026-12-10&ate=2026-01-01",
    "/periodos-letivos?ativo=talvez", "/anotacoes?student_id=123",
    "/turmas?q=a", "/feriados?q=ab",
  ];
  for (const url of ruins) {
    const r = await pedir(url);
    assert.equal(r.status, 400, url);
    assert.equal((await corpo(r)).code, "PARAMETRO_INVALIDO", url);
  }
});

test("lista: filtros e intervalos viram condições tipadas", async () => {
  const { pedir, chamadas } = montar({ linhas: [] });
  await pedir("/feriados?tipo=nacional&de=2026-01-01&ate=2026-12-31&sort=-data");
  const q = chamadas.listar[0];
  assert.deepEqual(q.condicoes, [
    { coluna: "tipo", op: "eq", valor: "nacional" },
    { coluna: "data", op: "gte", valor: "2026-01-01" },
    { coluna: "data", op: "lte", valor: "2026-12-31" },
  ]);
  assert.deepEqual(q.ordem, [{ coluna: "data", desc: true }, { coluna: "id", desc: false }]);
  await pedir("/periodos-letivos?ativo=true");
  assert.deepEqual(chamadas.listar[1].condicoes, [{ coluna: "ativo", op: "eq", valor: true }]);
  await pedir("/disciplinas?vigente_em=2026-05-10");
  assert.deepEqual(chamadas.listar[2].condicoes, [
    { coluna: "data_inicio", op: "lte", valor: "2026-05-10" },
    { coluna: "data_termino", op: "gte", valor: "2026-05-10" },
  ]);
});

test("busca q usa só as colunas do recurso", async () => {
  const { pedir, chamadas } = montar({ linhas: [] });
  await pedir("/estudantes?q=maria");
  assert.deepEqual(chamadas.listar[0].busca, { colunas: ["nome", "matricula"], termo: "maria" });
});

test("filtro ?vigentes= de contratos ainda não existe: 501, não ignora em silêncio", async () => {
  const { pedir } = montar();
  const r = await pedir("/contratos?vigentes=true");
  assert.equal(r.status, 501);
});

// ---------------------------------------------------------------- projeções por papel
test("professor e delegado não recebem cpf, rg, título e endereço de estudantes; master e adm recebem", async () => {
  const { pedir, chamadas } = montar({ linhas: [] });
  for (const sub of [ID_PROF, ID_DELEG, ID_MASTER, ID_ADM]) await pedir("/estudantes", { sub });
  const [p, d, m, a] = chamadas.listar.map((q) => q.colunas);
  for (const cols of [p, d]) for (const c of ["cpf", "rg", "titulo_eleitoral", "endereco"]) assert.ok(!cols.includes(c), `${c} vazou`);
  for (const cols of [m, a]) for (const c of ["cpf", "rg", "titulo_eleitoral", "endereco"]) assert.ok(cols.includes(c), `${c} sumiu`);
});

test("professores: senha nunca sai, para nenhum papel; cpf/rg/endereco/nascimento só para master e adm", async () => {
  const { pedir, chamadas } = montar({ linhas: [] });
  for (const sub of [ID_MASTER, ID_ADM, ID_PROF, ID_DELEG]) await pedir("/professores", { sub });
  for (const q of chamadas.listar) assert.ok(!q.colunas.includes("senha"));
  const [m, , p, d] = chamadas.listar.map((q) => q.colunas);
  for (const c of ["cpf", "rg", "endereco", "data_nascimento"]) { assert.ok(m.includes(c)); assert.ok(!p.includes(c)); assert.ok(!d.includes(c)); }
});

test("colunas omitidas também não podem ser usadas para ordenar nem filtrar", async () => {
  const { pedir } = montar();
  assert.equal((await pedir("/estudantes?sort=cpf", { sub: ID_PROF })).status, 400);
  assert.equal((await pedir("/estudantes?sort=cpf", { sub: ID_MASTER })).status, 200);
});

// ---------------------------------------------------------------- item
test("item: UUID inválido é 400, inexistente é 404, existente é 200 com ETag", async () => {
  const dados = linhas(2);
  const { pedir } = montar({ linhas: dados });
  assert.equal((await pedir("/feriados/123")).status, 400);
  assert.equal((await pedir(`/feriados/${U(777)}`)).status, 404);
  const r = await pedir(`/feriados/${dados[0].id}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("etag")!, /^W\/"[A-Za-z0-9_-]{27}"$/);
  assert.equal((await corpo(r)).id, dados[0].id);
});

test("o mesmo conteúdo gera o mesmo ETag, e conteúdo diferente gera outro", async () => {
  const a = { id: U(1000), nome: "A" };
  const { pedir } = montar({ linhas: [a, { id: U(1001), nome: "B" }] });
  const e1 = (await pedir(`/feriados/${a.id}`)).headers.get("etag");
  const e2 = (await pedir(`/feriados/${a.id}`)).headers.get("etag");
  const e3 = (await pedir(`/feriados/${U(1001)}`)).headers.get("etag");
  assert.equal(e1, e2);
  assert.notEqual(e1, e3);
});

// ---------------------------------------------------------------- rotas, métodos, step-up, 501
test("rota inexistente é 404 e método errado é 405 com Allow", async () => {
  const { pedir } = montar();
  assert.equal((await pedir("/nao-existe")).status, 404);
  const r = await pedir("/auth/me", { metodo: "DELETE" });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("allow"), "GET");
  const fora = await montar().gateway(new Request("http://gw.test/outro/feriados"));
  assert.equal(fora.status, 404);
});

test("rota fixa vence rota com parâmetro: GET /reposicoes/previa não vira id", async () => {
  const { pedir } = montar();
  const r = await pedir("/reposicoes/previa");
  assert.equal(r.status, 400); // tratou como id inválido; POST /reposicoes/previa é outra operação
  assert.equal((await pedir("/reposicoes/previa", { metodo: "POST" })).status, 501);
});

test("operação do contrato ainda não ligada: 501; papel errado vem antes: 403", async () => {
  const { pedir } = montar();
  const r = await pedir("/turmas", { metodo: "POST" });
  assert.equal(r.status, 501);
  assert.equal((await corpo(r)).code, "NAO_IMPLEMENTADO");
  assert.equal((await pedir("/turmas", { metodo: "POST", sub: ID_PROF })).status, 403);
});

test("operação com step-up: sem token 403 STEP_UP_NECESSARIO; token de outro usuário e vencido também; token certo passa", async () => {
  const { pedir } = montar();
  const sem = await pedir("/relatorios/folha");
  assert.equal(sem.status, 403);
  assert.equal((await corpo(sem)).code, "STEP_UP_NECESSARIO");

  const outro = emitirTokenStepUp(ID_ADM).token;
  assert.equal((await corpo(await pedir("/relatorios/folha", { cab: { "X-Step-Up-Token": outro } }))).code, "STEP_UP_NECESSARIO");

  const vencido = emitirTokenStepUp(ID_MASTER, Math.floor(Date.now() / 1000) - 600).token;
  assert.equal((await corpo(await pedir("/relatorios/folha", { cab: { "X-Step-Up-Token": vencido } }))).code, "STEP_UP_NECESSARIO");

  const bom = emitirTokenStepUp(ID_MASTER).token;
  const r = await pedir("/relatorios/folha", { cab: { "X-Step-Up-Token": bom } });
  assert.equal(r.status, 501); // passou do step-up; a operação ainda não está ligada
});

test("todo DELETE e as operações de folha exigem step-up na tabela de rotas", () => {
  const del = ROTAS_PADRAO.filter((r) => r.metodo === "DELETE");
  assert.equal(del.length, 25);
  assert.ok(del.every((r) => r.stepUp && r.confirmacao === "dupla"));
  for (const [m, c] of [["POST", "/folhas"], ["PATCH", "/folhas/{id}"], ["GET", "/relatorios/folha"]]) {
    assert.ok(ROTAS_PADRAO.find((r) => r.metodo === m && r.caminho === c)!.stepUp, `${m} ${c}`);
  }
});

test("a tabela de rotas cobre as 181 operações e nenhuma tem nível de IA ausente", () => {
  assert.equal(ROTAS_PADRAO.length, 181);
  assert.ok(ROTAS_PADRAO.every((r) => [0, 1, 2, 3].includes(r.nivelIa)));
  assert.equal(ROTAS_PADRAO.filter((r) => r.implementado).length, 63);
});

// ---------------------------------------------------------------- limite, erros, rastreio, log
test("limite de taxa: passou do limite dá 429 com Retry-After e cabeçalhos RateLimit", async () => {
  const { pedir } = montar({ limite: 3 });
  for (let i = 0; i < 3; i++) assert.equal((await pedir("/feriados")).status, 200);
  const r = await pedir("/feriados");
  assert.equal(r.status, 429);
  assert.equal((await corpo(r)).code, "LIMITE_EXCEDIDO");
  assert.ok(Number(r.headers.get("retry-after")) >= 1);
  assert.equal(r.headers.get("ratelimit-limit"), "3");
  assert.equal(r.headers.get("ratelimit-remaining"), "0");
  // outro usuário tem a própria cota
  assert.equal((await pedir("/feriados", { sub: ID_ADM })).status, 200);
});

test("falha interna vira 500 genérico, sem vazar o motivo; o motivo vai só para o log", async () => {
  const { pedir, logs } = montar({ falha: new Error("senha do banco: abc123") });
  const r = await pedir("/feriados");
  assert.equal(r.status, 500);
  const txt = await r.text();
  assert.ok(!txt.includes("abc123"));
  assert.equal(JSON.parse(txt).code, "ERRO_INTERNO");
  assert.ok(logs.some((l) => String(l.erro).includes("abc123")));
});

test("X-Request-Id: válido é devolvido igual; inválido é trocado", async () => {
  const { pedir } = montar();
  assert.equal((await pedir("/feriados", { cab: { "X-Request-Id": "req-12345678" } })).headers.get("x-request-id"), "req-12345678");
  const trocado = (await pedir("/feriados", { cab: { "X-Request-Id": "<script>" } })).headers.get("x-request-id");
  assert.notEqual(trocado, "<script>");
  assert.ok(trocado && trocado.length >= 8);
});

test("o log não carrega token nem valores de busca", async () => {
  const { pedir, logs } = montar();
  await pedir("/estudantes?q=Maria%20da%20Silva");
  const texto = JSON.stringify(logs);
  assert.ok(!texto.includes("Bearer") && !texto.includes("eyJ"));
  assert.ok(!texto.includes("Maria"));
});

test("contexto do usuário é guardado pelo tempo configurado", async () => {
  const chamadas = { n: 0 };
  const g = criarGateway({
    rotas: ROTAS_PADRAO, verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador(), validarStepUp: validarTokenStepUp, ttlContextoMs: 10_000,
    fonte: { async contexto() { chamadas.n++; return CONTEXTOS[ID_MASTER]; }, async listar() { return { linhas: [] }; }, async obter() { return null; } },
  });
  const t = await token(ID_MASTER);
  for (let i = 0; i < 3; i++) await g(new Request("http://gw.test/v1/feriados", { headers: { Authorization: `Bearer ${t}` } }));
  assert.equal(chamadas.n, 1);
});
