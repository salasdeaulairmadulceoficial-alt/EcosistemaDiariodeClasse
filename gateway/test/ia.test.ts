import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SignJWT } from "jose";
import { criarCacheMemoria } from "../src/cache.ts";
import { colunasVisiveis } from "../src/consulta.ts";
import { criarGateway } from "../src/gateway.ts";
import { chaveDeBase64, cifrar, criarArmazemMemoria, criarServicoSessoesIa, decifrar, resumoDoToken } from "../src/ia-sessoes.ts";
import type { ArmazemSessoesIa } from "../src/ia-sessoes.ts";
import { comSegredo } from "../src/jwt.ts";
import { criarLimitador } from "../src/limite.ts";
import { ROTAS_PADRAO } from "../src/rotas.ts";
import { emitirTokenStepUp, validarTokenStepUp } from "../src/step-up.ts";
import type { ConsultaItem, ConsultaLista, Contexto, FonteDeDados, Papel, RegistroAuditoria } from "../src/tipos.ts";

process.env.STEP_UP_SECRET = "s".repeat(48);
const SEGREDO = "j".repeat(40);
const CHAVE = chaveDeBase64(Buffer.alloc(32, 7).toString("base64"));
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TITULAR = U(1);
const MASTER = U(10), MASTER2 = U(11), PROF = U(12), ADM = U(13);
const dorme = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PESSOAIS: string[] = JSON.parse(readFileSync(new URL("../../contratos/openapi-v1.2.0.json", import.meta.url), "utf8"))["x-ia"]["minimizacao_de_dados"]["campos"];

const CTX: Record<string, Contexto> = {};
const usuario = (id: string, papel: Papel) => { CTX[id] = { user_id: id, email: `${id}@t.test`, papel, titular_id: TITULAR, professor_id: null, modulos: [] }; };
usuario(MASTER, "master"); usuario(MASTER2, "master"); usuario(PROF, "professor"); usuario(ADM, "administrativo");

const jwtDe = (sub: string, expEmSeg = 300) =>
  new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setAudience("authenticated")
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + expEmSeg).sign(new TextEncoder().encode(SEGREDO));

const ALUNOS = [{ id: U(500), nome: "Ana Souza", matricula: "2026001", telefone: "71999990000", email: "ana@e.test", cpf: "111.111.111-11", rg: "1234567", titulo_eleitoral: "0001", endereco: "Rua A, 10", data_nascimento: "2000-01-01", nome_mae: "Maria", nome_pai: "José", local_nascimento: "Salvador", estado_nascimento: "BA" }];
const pick = (r: Record<string, unknown>, cols: string[]) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]]));

interface Opc {
  armazem?: ArmazemSessoesIa;
  semServico?: boolean;
  limiteIa?: number;
  cacheLeitura?: Record<string, number>;
  chave?: Buffer;
  bloqueados?: string[];
}
function montar(o: Opc = {}) {
  let t = Date.now();
  const relogio = { agora: () => t, avancar: (ms: number) => { t += ms; } };
  const chamadas = { listar: [] as { token: string; q: ConsultaLista }[], obter: [] as { token: string; q: ConsultaItem }[], contexto: 0 };
  const fonte: FonteDeDados = {
    async contexto(tok) { chamadas.contexto++; return CTX[JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()).sub] ?? null; },
    async listar(tok, q) { chamadas.listar.push({ token: tok, q }); return { linhas: ALUNOS.map((r) => pick(r, q.colunas)) }; },
    async obter(tok, q) { chamadas.obter.push({ token: tok, q }); const r = ALUNOS.find((x) => x.id === q.id); return r ? pick(r, q.colunas) : null; },
  };
  const armazem = o.armazem ?? criarArmazemMemoria(relogio.agora);
  const servico = o.semServico ? undefined : criarServicoSessoesIa({ armazem, chave: o.chave ?? CHAVE, agora: relogio.agora });
  const auditoria: RegistroAuditoria[] = [];
  const logs: Record<string, unknown>[] = [];
  const gw = criarGateway({
    rotas: ROTAS_PADRAO, fonte, verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador({ limite: 1000 }),
    ...(servico ? { sessoesIa: servico, limitadorIa: criarLimitador({ limite: o.limiteIa ?? 1000 }), ...(o.bloqueados ? { recursosBloqueadosIa: o.bloqueados } : {}) } : {}),
    validarStepUp: validarTokenStepUp, ttlContextoMs: 0, agora: relogio.agora,
    ...(o.cacheLeitura ? { cache: criarCacheMemoria({ agora: relogio.agora }), cacheLeitura: o.cacheLeitura } : {}),
    auditoria: (r) => auditoria.push(r), log: (r) => logs.push(r),
  });
  const req = (caminho: string, init: RequestInit) => gw(new Request(`http://gw.test/v1${caminho}`, init));
  const pessoa = async (sub: string, caminho: string, init: RequestInit & { expEmSeg?: number } = {}) =>
    req(caminho, { ...init, headers: { Authorization: `Bearer ${await jwtDe(sub, init.expEmSeg)}`, ...(init.headers ?? {}) } });
  const ia = (token: string, caminho: string, init: RequestInit = {}) =>
    req(caminho, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const autorizar = async (sub = MASTER, corpo: unknown = { duracao_min: 30 }, expEmSeg = 3600) => {
    const r = await pessoa(sub, "/ia/sessoes", { method: "POST", body: JSON.stringify(corpo), expEmSeg });
    assert.equal(r.status, 201, await r.clone().text());
    return (await r.json()) as { id: string; token: string; nivel_max: number; criada_em: string; expira_em: string; rotulo: string | null };
  };
  return { gw, pessoa, ia, autorizar, chamadas, relogio, armazem, servico, auditoria, logs };
}
const j = async (r: Response) => JSON.parse(await r.text());

// ------------------------------------------------------------------- criar e usar
test("autorizar a IA: token ia_ mostrado uma vez, nível 1, validade pedida e sem cache", async () => {
  const g = montar();
  const antes = Date.now();
  const s = await g.autorizar(MASTER, { duracao_min: 10, rotulo: "assistente de voz" });
  assert.match(s.token, /^ia_[A-Za-z0-9_-]{43}$/);
  assert.match(s.id, /^[0-9a-f-]{36}$/);
  assert.equal(s.nivel_max, 1);
  assert.equal(s.rotulo, "assistente de voz");
  assert.ok(Math.abs(Date.parse(s.expira_em) - (antes + 10 * 60_000)) < 3000);
  const r = await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: "{}" });
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.notEqual((await j(r)).token, s.token, "cada sessão tem o seu token");
});

test("o armazém só vê o resumo do token e o login CIFRADO, nunca em claro", async () => {
  const guardados: { sessao: any; hash: string }[] = [];
  const base = criarArmazemMemoria();
  const g = montar({ armazem: { ...base, criar: async (s, h) => { guardados.push({ sessao: s, hash: h }); return base.criar(s, h); } } });
  const jwt = await jwtDe(MASTER);
  const r = await g.gw(new Request("http://gw.test/v1/ia/sessoes", { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: "{}" }));
  const s = await j(r);
  const [{ sessao, hash }] = guardados;
  const tudo = JSON.stringify(guardados);
  assert.ok(!tudo.includes(s.token), "o token apareceu em claro no armazém");
  assert.ok(!tudo.includes(jwt) && !tudo.includes(jwt.split(".")[1]), "o login do usuário apareceu em claro");
  assert.equal(hash, resumoDoToken(s.token));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(decifrar(sessao.jwtCifrado, CHAVE), jwt, "com a chave certa, o login volta inteiro");
});

test("a IA lê com a sessão, e o banco recebe o login do USUÁRIO (as regras de linha continuam valendo)", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  const r = await g.ia(s.token, "/estudantes");
  assert.equal(r.status, 200);
  assert.equal(g.chamadas.listar.length, 1);
  const { token } = g.chamadas.listar[0];
  assert.ok(!token.startsWith("ia_"), "o token da IA nunca vai ao banco");
  assert.equal(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub, MASTER);
  assert.equal((await j(await g.ia(s.token, "/auth/me"))).user_id, MASTER);
});

// ------------------------------------------------------------------- nível: a IA só lê
test("a IA é barrada em operações de nível 0, 2 e 3 ANTES de qualquer consulta ao banco", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  const stepUp = emitirTokenStepUp(MASTER).token;
  const tentativas: [string, string, Record<string, string>?][] = [
    ["POST", "/turmas"], ["PATCH", `/turmas/${U(9)}`], ["PUT", "/notas/lote"],
    ["DELETE", `/anotacoes/${U(9)}`, { "X-Step-Up-Token": stepUp }],
    ["GET", "/relatorios/folha", { "X-Step-Up-Token": stepUp }],
    ["POST", "/backups", { "X-Step-Up-Token": stepUp }],
    ["POST", "/ia/sessoes"], ["GET", "/ia/sessoes"], ["POST", "/ia/sessoes/revogar-todas"], ["POST", `/ia/sessoes/${s.id}/revogar`],
    ["POST", "/auth/step-up"],
    // nível 1 no contrato, mas a sessão da IA é só leitura: nenhum POST passa
    ["POST", "/contratos/previa"], ["POST", "/reposicoes/previa"], ["POST", "/importacoes/matriculas/texto"],
  ];
  const antes = g.chamadas.contexto;
  for (const [m, c, h] of tentativas) {
    const r = await g.ia(s.token, c, { method: m, ...(h ? { headers: h } : {}), ...(m === "POST" || m === "PUT" || m === "PATCH" ? { body: "{}" } : {}) });
    const corpo = await j(r);
    assert.equal(r.status, 403, `${m} ${c}`);
    assert.equal(corpo.code, "NIVEL_IA_INSUFICIENTE", `${m} ${c}`);
  }
  assert.equal(g.chamadas.contexto, antes, "o banco não pode ser consultado antes da checagem de nível");
  assert.equal(g.chamadas.listar.length + g.chamadas.obter.length, 0);
  // a mensagem para a IA diz o que fazer
  const r = await g.ia(s.token, "/turmas", { method: "POST", body: "{}" });
  assert.match((await j(r)).detail, /nível 2.*pessoa/s);
});

test("a IA nunca vira mais do que o usuário: o papel ainda vale (professor não lê valor-hora)", async () => {
  const g = montar();
  const s = await g.autorizar(PROF);
  const r = await g.ia(s.token, "/valores-hora");
  assert.equal(r.status, 403);
  assert.equal((await j(r)).code, "SEM_PERMISSAO");
});

// ------------------------------------------------------------------- minimização de dados
test("a IA não recebe NENHUM campo pessoal, em nenhum recurso; a pessoa continua recebendo", () => {
  const recursos = ROTAS_PADRAO.filter((r) => r.tipo === "lista" || r.tipo === "item");
  assert.ok(recursos.length >= 58);
  for (const r of recursos) {
    for (const papel of ["M", "A", "P", "D"] as const) {
      const cols = colunasVisiveis(r, papel, true);
      for (const c of PESSOAIS) assert.ok(!cols.includes(c), `${r.caminho} (${papel}) entregaria '${c}' à IA`);
      assert.ok(!cols.includes("senha"));
    }
  }
  const alunos = ROTAS_PADRAO.find((r) => r.tipo === "lista" && r.caminho === "/estudantes")!;
  assert.ok(colunasVisiveis(alunos, "M", false).includes("cpf"), "a pessoa (master) segue vendo o CPF");
  assert.ok(colunasVisiveis(alunos, "M", true).includes("nome"), "a IA segue vendo o nome");
});

test("na prática: o que vai ao banco e o que volta para a IA não tem CPF, endereço nem filiação", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  const lista = await j(await g.ia(s.token, "/estudantes"));
  const item = await j(await g.ia(s.token, `/estudantes/${U(500)}`));
  for (const campo of PESSOAIS) { assert.ok(!(campo in lista.data[0]), `lista vazou ${campo}`); assert.ok(!(campo in item), `item vazou ${campo}`); }
  assert.equal(lista.data[0].nome, "Ana Souza");
  assert.equal(lista.data[0].telefone, "71999990000", "contato segue disponível (decisão do Luciano)");
  for (const { q } of g.chamadas.listar) for (const campo of PESSOAIS) assert.ok(!q.colunas.includes(campo));
  const humano = await j(await g.pessoa(MASTER, "/estudantes"));
  assert.equal(humano.data[0].cpf, "111.111.111-11", "a mesma consulta, feita pela pessoa, traz o CPF");
});

test("a IA também não pode ordenar nem filtrar por campo pessoal (não dá para 'adivinhar' o dado)", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  for (const url of ["/estudantes?sort=cpf", "/estudantes?sort=-data_nascimento", "/estudantes?q=Rua"]) {
    const r = await g.ia(s.token, url);
    if (url.includes("q=")) assert.equal(r.status, 200, "q usa só nome e matrícula, não endereço");
    else assert.equal(r.status, 400, url);
  }
  assert.equal((await g.pessoa(MASTER, "/estudantes?sort=cpf")).status, 200);
});

test("o cache não mistura IA e pessoa: o que a pessoa guardou (com CPF) nunca é servido à IA", async () => {
  const g = montar({ cacheLeitura: { "/estudantes": 60 } });
  const s = await g.autorizar(MASTER);
  const pessoa1 = await g.pessoa(MASTER, "/estudantes");
  assert.equal(pessoa1.headers.get("x-cache"), "MISS");
  assert.equal((await j(pessoa1)).data[0].cpf, "111.111.111-11");
  const ia1 = await g.ia(s.token, "/estudantes");
  assert.equal(ia1.headers.get("x-cache"), "MISS", "a IA não pode pegar a entrada da pessoa");
  assert.ok(!("cpf" in (await j(ia1)).data[0]));
  const ia2 = await g.ia(s.token, "/estudantes");
  assert.equal(ia2.headers.get("x-cache"), "HIT");
  assert.ok(!("cpf" in (await j(ia2)).data[0]));
  assert.equal((await g.pessoa(MASTER, "/estudantes")).headers.get("x-cache"), "HIT");
});

test("limite de itens: a IA pede no máximo 100 por vez (a pessoa, 200)", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  assert.equal((await g.ia(s.token, "/estudantes?limit=100")).status, 200);
  assert.equal((await g.ia(s.token, "/estudantes?limit=101")).status, 400);
  assert.equal((await g.pessoa(MASTER, "/estudantes?limit=200")).status, 200);
  await g.ia(s.token, "/estudantes");
  assert.equal(g.chamadas.listar.at(-1)!.q.buscar, 51, "padrão de 50 (mais 1 para saber se há próxima página)");
});

// ------------------------------------------------------------------- revogar, listar, expirar
test("parar a IA tem efeito imediato; só o dono revoga; revogar de novo é 404", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  assert.equal((await g.ia(s.token, "/feriados")).status, 200);
  assert.equal((await g.pessoa(MASTER2, `/ia/sessoes/${s.id}/revogar`, { method: "POST" })).status, 404, "outro usuário não revoga");
  assert.equal((await g.ia(s.token, "/feriados")).status, 200, "e a sessão segue de pé");
  const rev = await g.pessoa(MASTER, `/ia/sessoes/${s.id}/revogar`, { method: "POST" });
  assert.equal(rev.status, 204);
  assert.equal(await rev.text(), "");
  const depois = await g.ia(s.token, "/feriados");
  assert.equal(depois.status, 401);
  assert.equal((await j(depois)).code, "NAO_AUTENTICADO");
  assert.equal((await g.pessoa(MASTER, `/ia/sessoes/${s.id}/revogar`, { method: "POST" })).status, 404);
  assert.equal((await g.pessoa(MASTER, "/ia/sessoes/nao-e-uuid/revogar", { method: "POST" })).status, 400);
});

test("botão de emergência: revogar todas as sessões de uma vez, sem mexer nas de outros usuários", async () => {
  const g = montar();
  const a = await g.autorizar(MASTER), b = await g.autorizar(MASTER), c = await g.autorizar(MASTER2);
  const r = await g.pessoa(MASTER, "/ia/sessoes/revogar-todas", { method: "POST" });
  assert.deepEqual(await j(r), { revogadas: 2 });
  assert.equal((await g.ia(a.token, "/feriados")).status, 401);
  assert.equal((await g.ia(b.token, "/feriados")).status, 401);
  assert.equal((await g.ia(c.token, "/feriados")).status, 200);
});

test("listar: só as próprias, sem token, e com o uso (chamadas e último uso)", async () => {
  const g = montar();
  const a = await g.autorizar(MASTER, { rotulo: "voz" });
  await g.autorizar(MASTER2);
  await g.ia(a.token, "/feriados"); await g.ia(a.token, "/estudantes"); await g.ia(a.token, "/turmas", { method: "POST", body: "{}" });
  await dorme(50);
  const lista = (await j(await g.pessoa(MASTER, "/ia/sessoes"))).data;
  assert.equal(lista.length, 1);
  assert.equal(lista[0].id, a.id);
  assert.equal(lista[0].rotulo, "voz");
  assert.equal(lista[0].chamadas, 3, "conta também a tentativa barrada");
  assert.ok(lista[0].ultimo_uso_em);
  assert.ok(!JSON.stringify(lista).includes("ia_"), "o token nunca volta na listagem");
  assert.ok(!("jwt" in lista[0]) && !("jwtCifrado" in lista[0]));
});

test("a sessão vence no prazo e some da listagem", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER, { duracao_min: 10 });
  g.relogio.avancar(9 * 60_000);
  assert.equal((await g.ia(s.token, "/feriados")).status, 200);
  g.relogio.avancar(2 * 60_000);
  assert.equal((await g.ia(s.token, "/feriados")).status, 401);
  assert.equal((await j(await g.pessoa(MASTER, "/ia/sessoes"))).data.length, 0);
});

// ------------------------------------------------------------------- limites da criação
test("a sessão nunca passa da validade do login, e login perto de vencer não autoriza a IA", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER, { duracao_min: 30 }, 600); // login com 10 min restantes
  const limite = Date.now() + (600 - 60) * 1000;
  assert.ok(Math.abs(Date.parse(s.expira_em) - limite) < 3000, `expira_em ${s.expira_em}`);
  const r = await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: "{}", expEmSeg: 60 });
  assert.equal(r.status, 400);
  assert.equal((await j(r)).code, "LOGIN_PERTO_DE_VENCER");
});

test("pedidos de sessão inválidos são recusados: prazo fora da faixa, nível maior, campo desconhecido, JSON ruim", async () => {
  const g = montar();
  const ruins: unknown[] = [{ duracao_min: 4 }, { duracao_min: 61 }, { duracao_min: "x" }, { duracao_min: 10.5 }, { nivel_max: 2 }, { nivel_max: 3 },
    { rotulo: "" }, { rotulo: "x".repeat(81) }, { rotulo: 5 }, { campo_novo: 1 }, [], "texto", "{nao json", { token: "ia_x" }];
  for (const corpo of ruins) {
    const r = await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: typeof corpo === "string" && corpo.startsWith("{nao") ? corpo : JSON.stringify(corpo) });
    assert.equal(r.status, 400, JSON.stringify(corpo));
    assert.equal((await j(r)).code, "PARAMETRO_INVALIDO", JSON.stringify(corpo));
  }
  assert.equal((await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: "x".repeat(3000) })).status, 400);
  assert.equal((await j(await g.pessoa(MASTER, "/ia/sessoes"))).data.length, 0, "nenhuma sessão foi criada");
});

// ------------------------------------------------------------------- tokens falsos
test("token da IA falso, adulterado ou mal formado: 401, sempre", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  const trocado = s.token.slice(0, -1) + (s.token.endsWith("A") ? "B" : "A");
  for (const t of [`ia_${"A".repeat(43)}`, "ia_", "ia_curto", trocado, `${s.token}x`, s.token.toUpperCase(), `ia_${"-".repeat(43)}`]) {
    const r = await g.ia(t, "/feriados");
    assert.equal(r.status, 401, t);
    assert.equal((await j(r)).code, "NAO_AUTENTICADO");
  }
  assert.equal((await g.ia(s.token, "/feriados")).status, 200);
});

test("com a IA desligada (sem serviço de sessões): token ia_ é recusado e /ia/sessoes responde 501", async () => {
  const g = montar({ semServico: true });
  assert.equal((await g.ia(`ia_${"A".repeat(43)}`, "/feriados")).status, 401);
  const r = await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: "{}" });
  assert.equal(r.status, 501);
  assert.equal((await g.pessoa(MASTER, "/feriados")).status, 200, "o resto do gateway segue normal");
});

test("login cifrado adulterado, ou chave trocada: a sessão deixa de servir", async () => {
  const base = criarArmazemMemoria();
  const estragar = { on: false };
  const armazem: ArmazemSessoesIa = { ...base, obterPorHash: async (h) => { const s = await base.obterPorHash(h); return s && estragar.on ? { ...s, jwtCifrado: s.jwtCifrado.slice(0, -3) + "AAA" } : s; } };
  const g = montar({ armazem });
  const s = await g.autorizar(MASTER);
  assert.equal((await g.ia(s.token, "/feriados")).status, 200);
  estragar.on = true;
  assert.equal((await g.ia(s.token, "/feriados")).status, 401, "texto cifrado adulterado");
  estragar.on = false;
  const outraChave = montar({ armazem: base, chave: chaveDeBase64(Buffer.alloc(32, 9).toString("base64")) });
  assert.equal((await outraChave.ia(s.token, "/feriados")).status, 401, "chave diferente não decifra");
  assert.throws(() => decifrar(cifrar("x", CHAVE), chaveDeBase64(Buffer.alloc(32, 1).toString("base64"))));
  assert.throws(() => chaveDeBase64("curta"));
});

test("se o armazém falhar, a IA NÃO é aceita (503) e nada é criado: falha fechando", async () => {
  const base = criarArmazemMemoria();
  const queda = { on: false };
  const falha = async () => { throw new Error("armazém caiu"); };
  const armazem: ArmazemSessoesIa = { ...base, obterPorHash: async (h) => (queda.on ? falha() : base.obterPorHash(h)), criar: async (s, h) => (queda.on ? falha() : base.criar(s, h)) };
  const g = montar({ armazem });
  const s = await g.autorizar(MASTER);
  queda.on = true;
  const r = await g.ia(s.token, "/feriados");
  assert.equal(r.status, 503);
  assert.equal((await j(r)).code, "SERVICO_INDISPONIVEL");
  assert.equal(r.headers.get("retry-after"), "5");
  assert.equal(g.chamadas.listar.length, 0, "nenhum dado pode sair sem conferir a sessão");
  const c = await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: "{}" });
  assert.equal(c.status, 503);
  assert.ok(!(await c.text()).includes("armazém caiu"), "o motivo interno não vaza");
});

// ------------------------------------------------------------------- limite de taxa e auditoria
test("limite próprio da IA, por sessão: uma sessão esgotada não afeta outra nem a pessoa", async () => {
  const g = montar({ limiteIa: 3 });
  const a = await g.autorizar(MASTER), b = await g.autorizar(MASTER);
  for (let i = 0; i < 3; i++) assert.equal((await g.ia(a.token, "/feriados")).status, 200);
  const r = await g.ia(a.token, "/feriados");
  assert.equal(r.status, 429);
  assert.equal((await j(r)).code, "LIMITE_EXCEDIDO");
  assert.equal(r.headers.get("ratelimit-limit"), "3");
  assert.ok(Number(r.headers.get("retry-after")) >= 1);
  assert.equal((await g.ia(b.token, "/feriados")).status, 200, "outra sessão tem a própria cota");
  assert.equal((await g.pessoa(MASTER, "/feriados")).status, 200, "a pessoa não é afetada");
});

test("auditoria: cada chamada da IA é registrada com a sessão e o usuário, sem token nem login", async () => {
  const g = montar();
  const s = await g.autorizar(MASTER);
  const jwt = await jwtDe(MASTER);
  await g.ia(s.token, "/estudantes?q=Ana");
  await g.ia(s.token, "/turmas", { method: "POST", body: "{}" });
  await g.gw(new Request("http://gw.test/v1/feriados", { headers: { Authorization: `Bearer ${jwt}` } }));
  const doIa = g.auditoria.filter((r) => r.via === "ia");
  assert.equal(doIa.length, 2);
  assert.ok(doIa.every((r) => r.sessao === s.id && r.usuario === MASTER));
  assert.deepEqual(doIa.map((r) => r.status), [200, 403]);
  assert.equal(g.auditoria.find((r) => r.via === "usuario" && r.caminho === "/v1/feriados")!.sessao, undefined);
  const tudo = JSON.stringify([g.auditoria, g.logs]);
  assert.ok(!tudo.includes(s.token) && !tudo.includes(jwt) && !tudo.includes("Ana"), "o registro vazou token, login ou texto de busca");
});

test("uma falha na auditoria não derruba a resposta", async () => {
  const g = montar();
  const gw2 = criarGateway({
    rotas: ROTAS_PADRAO, fonte: { contexto: async () => CTX[MASTER], listar: async () => ({ linhas: [] }), obter: async () => null },
    verificarJwt: comSegredo(SEGREDO), limitador: criarLimitador(), validarStepUp: validarTokenStepUp, ttlContextoMs: 0,
    auditoria: () => { throw new Error("auditoria fora"); },
  });
  const r = await gw2(new Request("http://gw.test/v1/feriados", { headers: { Authorization: `Bearer ${await jwtDe(MASTER)}` } }));
  assert.equal(r.status, 200);
  void g;
});

test("login expirado ou ausente não autoriza a IA", async () => {
  const g = montar();
  // 10 s vencido ainda cabe na tolerância de relógio de 30 s; 2 minutos não
  assert.equal((await g.pessoa(MASTER, "/ia/sessoes", { method: "POST", body: "{}", expEmSeg: -120 })).status, 401);
  const r = await g.gw(new Request("http://gw.test/v1/ia/sessoes", { method: "POST", body: "{}" }));
  assert.equal(r.status, 401);
});

test("recursos bloqueados para a IA: 403 só para a IA (lista e item); a pessoa não é afetada; o banco nem é consultado", async () => {
  const g = montar({ bloqueados: ["estudantes", "/turmas"] });
  const s = await g.autorizar(MASTER);
  for (const caminho of ["/estudantes", `/estudantes/${U(500)}`, "/turmas", `/turmas/${U(9)}`]) {
    const r = await g.ia(s.token, caminho);
    assert.equal(r.status, 403, caminho);
    const corpo = await j(r);
    assert.equal(corpo.code, "SEM_PERMISSAO");
    assert.match(corpo.detail, /não está liberado para a IA/);
  }
  assert.equal(g.chamadas.listar.length + g.chamadas.obter.length, 0, "nada pode ser lido de um recurso bloqueado");
  assert.equal((await g.ia(s.token, "/feriados")).status, 200, "os outros recursos seguem liberados");
  assert.equal((await g.pessoa(MASTER, "/estudantes")).status, 200, "a pessoa continua vendo tudo");
  assert.equal((await g.pessoa(MASTER, "/turmas")).status, 200);
});

test("política padrão da IA: financeiro, auditoria e texto livre bloqueados; 'vazio' libera tudo", async () => {
  const { RECURSOS_SENSIVEIS_IA_PADRAO, recursosBloqueadosDoAmbiente } = await import("../src/ia-politica.ts");
  assert.deepEqual(recursosBloqueadosDoAmbiente(undefined).sort(), [...RECURSOS_SENSIVEIS_IA_PADRAO].sort());
  for (const r of ["folhas", "valores-hora", "valores-estagio", "contestacoes", "logs-preditivos", "auditoria", "anotacoes", "backlog"]) {
    assert.ok(RECURSOS_SENSIVEIS_IA_PADRAO.includes(r), r);
  }
  assert.deepEqual(recursosBloqueadosDoAmbiente(""), []);
  assert.deepEqual(recursosBloqueadosDoAmbiente(" a , /b ,, c "), ["a", "b", "c"]);
  // todo nome da política existe no contrato (um erro de digitação deixaria o recurso liberado sem avisar)
  const existentes = new Set(ROTAS_PADRAO.filter((r) => r.tipo === "lista").map((r) => r.recurso!.slice(1)));
  for (const r of RECURSOS_SENSIVEIS_IA_PADRAO) assert.ok(existentes.has(r), `'${r}' não é um recurso do contrato`);
  const g = montar({ bloqueados: RECURSOS_SENSIVEIS_IA_PADRAO });
  const s = await g.autorizar(MASTER);
  for (const r of RECURSOS_SENSIVEIS_IA_PADRAO) assert.equal((await g.ia(s.token, `/${r}`)).status, 403, r);
});
