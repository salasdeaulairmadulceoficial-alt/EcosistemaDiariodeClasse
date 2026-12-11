// Gateway /v1: o núcleo é uma função (Request) => Response, sem depender de framework.
// Ordem de cada requisição:
//   rota existe? -> quem chama (usuário ou sessão da IA)? -> limite de taxa -> nível (só IA)
//   -> contexto do usuário -> papel permitido? -> step-up (se exige) -> operação ligada? -> executa.

import { decodeJwt } from "jose";
import { createHash, randomUUID } from "node:crypto";
import { codificarCursor, ehUuid, montarItem, montarLista } from "./consulta.ts";
import { ehTokenIa, ErroSessaoIa } from "./ia-sessoes.ts";
import type { SessaoIa } from "./ia-sessoes.ts";
import { ErroHttp, respostaProblema } from "./problema.ts";
import { casar, compilarRotas } from "./rotas.ts";
import type { AbrevPapel, Claims, Contexto, Dependencias, Papel, RegistroAuditoria, Rota } from "./tipos.ts";

const ABREV: Record<Papel, AbrevPapel> = { master: "M", administrativo: "A", professor: "P", delegado: "D" };
const ID_REQ = /^[A-Za-z0-9._-]{8,64}$/;
const TAMANHO_MAXIMO_CACHE = 512_000;
const LIMITE_MAXIMO_IA = 100;

function idRequisicao(req: Request): string {
  const recebido = req.headers.get("x-request-id");
  return recebido && ID_REQ.test(recebido) ? recebido : randomUUID();
}

function tokenBearer(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m || m[1].length > 4096) {
    throw new ErroHttp(401, "NAO_AUTENTICADO", "Envie Authorization: Bearer <token>.", { "WWW-Authenticate": "Bearer" });
  }
  return m[1];
}

function json(corpo: unknown, cab: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: { ...cab, "Content-Type": "application/json; charset=utf-8" },
  });
}

function etag(linha: unknown): string {
  return `W/"${createHash("sha256").update(JSON.stringify(linha)).digest("base64url").slice(0, 27)}"`;
}

/** Lê o corpo de um pedido de sessão da IA: pequeno, JSON, só os campos conhecidos. */
async function corpoDaSessao(req: Request): Promise<Record<string, unknown>> {
  const texto = await req.text();
  if (texto.length > 2000) throw new ErroHttp(400, "PARAMETRO_INVALIDO", "Corpo grande demais.");
  if (texto.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(texto);
  } catch {
    throw new ErroHttp(400, "PARAMETRO_INVALIDO", "O corpo não é um JSON válido.");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ErroHttp(400, "PARAMETRO_INVALIDO", "O corpo deve ser um objeto.");
  for (const k of Object.keys(v)) {
    if (!["nivel_max", "duracao_min", "rotulo"].includes(k)) throw new ErroHttp(400, "PARAMETRO_INVALIDO", `O campo '${k}' não é aceito.`);
  }
  return v as Record<string, unknown>;
}

interface Resultado {
  corpo: unknown;
  etag?: string;
  cache?: "HIT" | "MISS";
}

/**
 * Por que o login foi recusado, sem expor o token. Códigos da biblioteca jose, por exemplo:
 * ERR_JWT_CLAIM_VALIDATION_FAILED (claim "iss" = projeto errado; "aud" = público errado), ERR_JWT_EXPIRED,
 * ERR_JWS_SIGNATURE_VERIFICATION_FAILED (chave ou segredo errado), ERR_JWKS_NO_MATCHING_KEY.
 * Quando o problema é o "iss", registra também o emissor que veio no token (é um endereço público do projeto).
 */
export function motivoDoLoginRecusado(token: string, e: unknown): Record<string, unknown> {
  const x = (e ?? {}) as { code?: unknown; name?: unknown; claim?: unknown };
  const r: Record<string, unknown> = { motivo: typeof x.code === "string" ? x.code : typeof x.name === "string" ? x.name : "desconhecido" };
  if (typeof x.claim === "string") r.claim = x.claim;
  if (x.claim === "iss") {
    try {
      const iss = decodeJwt(token).iss;
      if (typeof iss === "string") r.iss_do_token = iss.slice(0, 200);
    } catch { /* token ilegível: segue sem o emissor */ }
  }
  return r;
}

export function criarGateway(deps: Dependencias): (req: Request) => Promise<Response> {
  const rotas = compilarRotas(deps.rotas);
  const prefixo = deps.prefixo ?? "/v1";
  const agora = deps.agora ?? Date.now;
  const ttl = deps.ttlContextoMs ?? 15_000;
  const cache = deps.cache;
  const limiteMaximoIa = deps.limiteMaximoIa ?? LIMITE_MAXIMO_IA;
  const bloqueadosIa = new Set((deps.recursosBloqueadosIa ?? []).map((n) => (n.startsWith("/") ? n : `/${n}`)));
  const ctxMemoria = new Map<string, { ctx: Contexto; ate: number }>();
  let ultimoAvisoCache = Number.NEGATIVE_INFINITY;

  /** O cache nunca pode derrubar uma requisição: se falhar, segue sem ele e registra o aviso. */
  function avisarCache(e: unknown): void {
    const t = agora();
    if (t - ultimoAvisoCache < 30_000) return;
    ultimoAvisoCache = t;
    deps.log?.({ nivel: "aviso", evento: "cache_indisponivel", erro: e instanceof Error ? e.message : String(e) });
  }

  async function contextoDe(sub: string, token: string): Promise<Contexto> {
    const chave = `ctx:${sub}`;
    if (ttl > 0) {
      if (cache) {
        try {
          const g = await cache.obter(chave);
          if (g) return JSON.parse(g) as Contexto;
        } catch (e) {
          avisarCache(e);
        }
      } else {
        const g = ctxMemoria.get(sub);
        if (g && g.ate > agora()) return g.ctx;
      }
    }
    // auth.me: consulta ao banco quem é o usuário e qual o papel dele.
    // Só um "não" explícito do banco (resposta vazia) vira 403 SEM_ACESSO.
    // Falha ao consultar (404 por função ausente, rede, erro 5xx) NUNCA vira "sem acesso":
    // vira 503, com o motivo no log, e nada é guardado no cache.
    let ctx: Contexto | null;
    try {
      ctx = await deps.fonte.contexto(token);
    } catch (e) {
      deps.log?.({ nivel: "erro", evento: "auth_me_falhou", sub, erro: e instanceof Error ? e.message : String(e) });
      throw new ErroHttp(503, "SERVICO_INDISPONIVEL", "Não foi possível confirmar seu acesso agora. Tente de novo em instantes.", { "Retry-After": "5" });
    }
    if (!ctx) throw new ErroHttp(403, "SEM_ACESSO", "Este usuário não tem acesso liberado ao sistema.");
    if (ttl > 0) {
      if (cache) {
        try {
          await cache.guardar(chave, JSON.stringify(ctx), Math.max(1, Math.ceil(ttl / 1000)));
        } catch (e) {
          avisarCache(e);
        }
      } else {
        ctxMemoria.set(sub, { ctx, ate: agora() + ttl });
      }
    }
    return ctx;
  }

  /**
   * Chave da leitura guardada. Inclui titular, tabela, versão da tabela (para invalidar), USUÁRIO, PAPEL,
   * se a chamada é da IA (a IA recebe menos campos) e a consulta normalizada.
   */
  async function chaveLeitura(
    rota: Rota, ctx: Contexto, sub: string, papel: AbrevPapel, viaIa: boolean, caminho: string, url: URL,
  ): Promise<{ chave: string; ttlSeg: number } | null> {
    const ttlSeg = cache && rota.recurso ? deps.cacheLeitura?.[rota.recurso] : undefined;
    if (!cache || !ttlSeg) return null;
    try {
      const versao = (await cache.obter(`ver:${ctx.titular_id}:${rota.tabela}`)) ?? "0";
      const consulta = new URLSearchParams(
        [...url.searchParams].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)),
      ).toString();
      const hash = createHash("sha256").update(`${rota.metodo} ${caminho}?${consulta}`).digest("base64url").slice(0, 32);
      return { chave: `rd:${ctx.titular_id}:${rota.tabela}:v${versao}:${sub}:${papel}:${viaIa ? "ia" : "u"}:${hash}`, ttlSeg };
    } catch (e) {
      avisarCache(e);
      return null;
    }
  }

  async function executar(
    rota: Rota, params: string[], url: URL, caminho: string, token: string, ctx: Contexto, sub: string, papel: AbrevPapel, viaIa: boolean,
  ): Promise<Resultado> {
    if (rota.tipo === "contexto") return { corpo: ctx };

    // A validação dos parâmetros vem ANTES do cache: pedido inválido nunca é guardado nem atendido por ele.
    const lista = rota.tipo === "lista"
      ? montarLista(rota, papel, url.searchParams, { viaIa, ...(viaIa ? { limiteMaximo: limiteMaximoIa } : {}) })
      : null;
    const itemConsulta = rota.tipo === "item" ? montarItem(rota, papel, params[0], viaIa) : null;

    const ch = await chaveLeitura(rota, ctx, sub, papel, viaIa, caminho, url);
    if (ch && cache) {
      try {
        const g = await cache.obter(ch.chave);
        if (g) {
          const { corpo, etag: e } = JSON.parse(g) as { corpo: unknown; etag?: string };
          return { corpo, ...(e ? { etag: e } : {}), cache: "HIT" };
        }
      } catch (e) {
        avisarCache(e);
      }
    }

    let resultado: Resultado;
    if (lista) {
      const { consulta, limite, offset } = lista;
      const { linhas, total } = await deps.fonte.listar(token, consulta);
      const pagina: Record<string, unknown> = {
        limit: limite,
        nextCursor: linhas.length > limite ? codificarCursor(offset + limite) : null,
      };
      if (consulta.contar && typeof total === "number") pagina.total = total;
      resultado = { corpo: { data: linhas.slice(0, limite), page: pagina } };
    } else {
      const linha = await deps.fonte.obter(token, itemConsulta!);
      if (!linha) throw new ErroHttp(404, "NAO_ENCONTRADO", "Recurso não encontrado."); // 404 nunca é guardado
      resultado = { corpo: linha, etag: etag(linha) };
    }

    if (ch && cache) {
      resultado.cache = "MISS";
      const texto = JSON.stringify({ corpo: resultado.corpo, ...(resultado.etag ? { etag: resultado.etag } : {}) });
      if (texto.length <= TAMANHO_MAXIMO_CACHE) {
        try {
          await cache.guardar(ch.chave, texto, ch.ttlSeg);
        } catch (e) {
          avisarCache(e);
        }
      }
    }
    return resultado;
  }

  /** Operações /ia/sessoes*. Só chegam aqui chamadas de gente (a IA é barrada pelo nível 0). */
  async function sessoesDaIa(rota: Rota, params: string[], req: Request, sub: string, jwt: string, exp: number | undefined, cab: Record<string, string>): Promise<Response> {
    const svc = deps.sessoesIa;
    if (!svc) throw new ErroHttp(501, "NAO_IMPLEMENTADO", "As sessões da IA não estão configuradas neste gateway.");
    try {
      if (rota.tipo === "ia_criar") {
        const c = await corpoDaSessao(req);
        const { token, sessao } = await svc.criar({
          sub, jwt, ...(exp !== undefined ? { jwtExp: exp } : {}),
          ...(c.nivel_max !== undefined ? { nivelMax: c.nivel_max as number } : {}),
          ...(c.duracao_min !== undefined ? { duracaoMin: c.duracao_min as number } : {}),
          ...(c.rotulo !== undefined ? { rotulo: c.rotulo as string } : {}),
        });
        return json({ id: sessao.id, token, nivel_max: sessao.nivel_max, criada_em: sessao.criada_em, expira_em: sessao.expira_em, rotulo: sessao.rotulo }, cab, 201);
      }
      if (rota.tipo === "ia_listar") return json({ data: await svc.listar(sub) }, cab);
      if (rota.tipo === "ia_revogar_todas") return json({ revogadas: await svc.revogarTodas(sub) }, cab);
      // ia_revogar
      if (!ehUuid(params[0])) throw new ErroHttp(400, "PARAMETRO_INVALIDO", "O identificador deve ser um UUID.");
      if (!(await svc.revogar(sub, params[0]))) throw new ErroHttp(404, "NAO_ENCONTRADO", "Sessão não encontrada.");
      return new Response(null, { status: 204, headers: cab });
    } catch (e) {
      if (e instanceof ErroSessaoIa) throw new ErroHttp(400, e.codigo, e.message);
      if (e instanceof ErroHttp) throw e;
      deps.log?.({ nivel: "erro", evento: "sessao_ia_armazem_falhou", erro: e instanceof Error ? e.message : String(e) });
      throw new ErroHttp(503, "SERVICO_INDISPONIVEL", "Não foi possível acessar as sessões da IA agora.", { "Retry-After": "5" });
    }
  }

  return async function tratar(req: Request): Promise<Response> {
    const inicio = agora();
    const rid = idRequisicao(req);
    const cab: Record<string, string> = { "X-Request-Id": rid, "Cache-Control": "no-store" };
    const url = new URL(req.url);
    let sub: string | undefined;
    let ia: SessaoIa | undefined;
    let resposta: Response;

    try {
      if (!(url.pathname === prefixo || url.pathname.startsWith(prefixo + "/"))) {
        throw new ErroHttp(404, "NAO_ENCONTRADO", "Rota inexistente.");
      }
      let caminho = url.pathname.slice(prefixo.length) || "/";
      if (caminho.length > 1 && caminho.endsWith("/")) caminho = caminho.slice(0, -1);

      const cas = casar(rotas, req.method, caminho);
      if (cas.tipo === "nenhum") throw new ErroHttp(404, "NAO_ENCONTRADO", "Rota inexistente.");
      if (cas.tipo === "metodo") {
        throw new ErroHttp(405, "METODO_NAO_PERMITIDO", "Método não permitido para esta rota.", { Allow: cas.permitidos.join(", ") });
      }
      const { rota, params } = cas;

      // 1) quem chama: o usuário (login) ou uma sessão da IA (token ia_)
      const token = tokenBearer(req);
      let tokenBanco = token;
      let claims: Claims | undefined;
      if (ehTokenIa(token)) {
        const recusada = () => new ErroHttp(401, "NAO_AUTENTICADO", "Sessão da IA inválida, vencida ou revogada.", { "WWW-Authenticate": 'Bearer error="invalid_token"' });
        if (!deps.sessoesIa) throw recusada();
        let s: SessaoIa | null;
        try {
          s = await deps.sessoesIa.validar(token);
        } catch (e) {
          // Sem como conferir, NÃO aceita: falha fechando.
          deps.log?.({ nivel: "erro", evento: "sessao_ia_armazem_falhou", erro: e instanceof Error ? e.message : String(e) });
          throw new ErroHttp(503, "SERVICO_INDISPONIVEL", "Não foi possível conferir a sessão da IA agora.", { "Retry-After": "5" });
        }
        if (!s) throw recusada();
        ia = s;
        sub = s.sub;
        tokenBanco = s.jwt; // a IA fala com o banco COMO o usuário que a autorizou: o RLS continua valendo
        void deps.sessoesIa.registrarUso(s.id).catch(() => {});
      } else {
        try {
          claims = await deps.verificarJwt(token);
        } catch (e) {
          // Só o MOTIVO vai para o log (nunca o token). Sem isto, "401 Token inválido" não dizia por quê.
          deps.log?.({ nivel: "aviso", evento: "login_recusado", rid, ...motivoDoLoginRecusado(token, e) });
          throw new ErroHttp(401, "NAO_AUTENTICADO", "Token inválido ou vencido.", { "WWW-Authenticate": 'Bearer error="invalid_token"' });
        }
        sub = claims.sub;
      }

      // 2) limite de taxa (a IA tem o dela, por sessão)
      const limitador = ia ? deps.limitadorIa ?? deps.limitador : deps.limitador;
      const lim = await limitador.consumir(ia ? `ia:${ia.id}` : sub, agora());
      cab["RateLimit-Limit"] = String(lim.limite);
      cab["RateLimit-Remaining"] = String(lim.restante);
      cab["RateLimit-Reset"] = String(lim.reiniciaEmSeg);
      if (!lim.permitido) {
        throw new ErroHttp(429, "LIMITE_EXCEDIDO", "Muitas requisições. Tente de novo em instantes.", { "Retry-After": String(lim.reiniciaEmSeg) });
      }

      // 3) nível: a IA só chama operações de nível 1 (o nível da sessão). Vem antes de qualquer consulta.
      if (ia && (rota.nivelIa < 1 || rota.nivelIa > ia.nivelMax)) {
        throw new ErroHttp(
          403, "NIVEL_IA_INSUFICIENTE",
          rota.nivelIa === 0
            ? "Esta operação não pode ser feita pela IA. Uma pessoa precisa fazê-la."
            : `Esta operação exige nível ${rota.nivelIa} e a sessão da IA só permite até o nível ${ia.nivelMax}. Peça para uma pessoa fazê-la.`,
        );
      }

      // 3b) sessão de nível 1 é SÓ LEITURA: nenhum POST, PUT, PATCH ou DELETE, mesmo que o contrato
      // marque a operação como nível 1 (prévias e importações por IA). Mais estrito que o contrato, de propósito.
      if (ia && ia.nivelMax <= 1 && rota.metodo !== "GET") {
        throw new ErroHttp(403, "NIVEL_IA_INSUFICIENTE", "Nesta versão a IA só consulta dados (operações de leitura). Uma pessoa precisa fazer esta operação.");
      }

      // 3c) recursos que a IA não pode ler, mesmo que o usuário possa (financeiro, auditoria, texto livre)
      if (ia && rota.recurso && bloqueadosIa.has(rota.recurso)) {
        throw new ErroHttp(403, "SEM_PERMISSAO", "Este recurso não está liberado para a IA. Uma pessoa precisa consultá-lo pelo sistema.");
      }

      // 4) quem é e qual o papel
      const ctx = await contextoDe(sub, tokenBanco);
      const papel = ABREV[ctx.papel];
      if (!papel || !rota.papeis.includes(papel)) {
        throw new ErroHttp(403, "SEM_PERMISSAO", "Seu papel não permite esta operação.");
      }

      // 5) step-up
      if (rota.stepUp) {
        try {
          deps.validarStepUp(req.headers.get("x-step-up-token"), sub);
        } catch (e) {
          throw new ErroHttp(403, "STEP_UP_NECESSARIO", e instanceof Error ? e.message : "Confirmação de senha necessária (step-up).");
        }
      }

      // 6) operação ligada?
      if (!rota.implementado) {
        throw new ErroHttp(501, "NAO_IMPLEMENTADO", "Esta operação do contrato ainda não foi ligada ao gateway.");
      }

      if (rota.tipo.startsWith("ia_")) {
        resposta = await sessoesDaIa(rota, params, req, sub, tokenBanco, claims?.exp, cab);
      } else {
        const r = await executar(rota, params, url, caminho, tokenBanco, ctx, sub, papel, Boolean(ia));
        resposta = json(r.corpo, { ...cab, ...(r.etag ? { ETag: r.etag } : {}), ...(r.cache ? { "X-Cache": r.cache } : {}) });
      }
    } catch (e) {
      if (e instanceof ErroHttp) {
        resposta = respostaProblema(e, rid, cab);
      } else {
        // Detalhes só no log do servidor; quem chama recebe uma mensagem genérica.
        deps.log?.({ nivel: "erro", rid, erro: e instanceof Error ? e.message : String(e) });
        resposta = respostaProblema(new ErroHttp(500, "ERRO_INTERNO", "Erro interno. Informe o código da requisição."), rid, cab);
      }
    }

    // O registro não leva token nem valores de busca, só o caminho.
    const registro: RegistroAuditoria = {
      rid, via: ia ? "ia" : "usuario", ...(ia ? { sessao: ia.id } : {}), ...(sub ? { usuario: sub } : {}),
      metodo: req.method, caminho: url.pathname, status: resposta.status, ms: agora() - inicio,
    };
    deps.log?.({ ...registro });
    try {
      deps.auditoria?.(registro);
    } catch {
      /* a auditoria não pode derrubar a resposta */
    }
    return resposta;
  };
}
