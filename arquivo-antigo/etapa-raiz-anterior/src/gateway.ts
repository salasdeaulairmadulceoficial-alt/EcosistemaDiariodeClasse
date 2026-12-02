// Gateway /v1: o núcleo é uma função (Request) => Response, sem depender de framework.
// Ordem de cada requisição:
//   rota existe? -> token válido? -> limite de taxa -> contexto do usuário -> papel permitido?
//   -> step-up (se a operação exige) -> operação ligada? -> executa (com cache, se o recurso estiver liberado).

import { createHash, randomUUID } from "node:crypto";
import { codificarCursor, montarItem, montarLista } from "./consulta.ts";
import { ErroHttp, respostaProblema } from "./problema.ts";
import { casar, compilarRotas } from "./rotas.ts";
import type { AbrevPapel, Contexto, Dependencias, Papel, Rota } from "./tipos.ts";

const ABREV: Record<Papel, AbrevPapel> = { master: "M", administrativo: "A", professor: "P", delegado: "D" };
const ID_REQ = /^[A-Za-z0-9._-]{8,64}$/;
const TAMANHO_MAXIMO_CACHE = 512_000;

function idRequisicao(req: Request): string {
  const recebido = req.headers.get("x-request-id");
  return recebido && ID_REQ.test(recebido) ? recebido : randomUUID();
}

function tokenBearer(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m || m[1].length > 4096) {
    throw new ErroHttp(401, "NAO_AUTENTICADO", "Envie Authorization: Bearer <JWT>.", {
      "WWW-Authenticate": "Bearer",
    });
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

interface Resultado {
  corpo: unknown;
  etag?: string;
  cache?: "HIT" | "MISS";
}

export function criarGateway(deps: Dependencias): (req: Request) => Promise<Response> {
  const rotas = compilarRotas(deps.rotas);
  const prefixo = deps.prefixo ?? "/v1";
  const agora = deps.agora ?? Date.now;
  const ttl = deps.ttlContextoMs ?? 15_000;
  const cache = deps.cache;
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
    const ctx = await deps.fonte.contexto(token);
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
   * Chave da leitura guardada. Inclui o titular, a tabela, a versão da tabela (para invalidar),
   * o USUÁRIO e o PAPEL (o RLS pode mostrar linhas diferentes para cada um) e a consulta
   * normalizada. Devolve null se este recurso não usa cache ou se o cache falhar.
   */
  async function chaveLeitura(
    rota: Rota,
    ctx: Contexto,
    sub: string,
    papel: AbrevPapel,
    caminho: string,
    url: URL,
  ): Promise<{ chave: string; ttlSeg: number } | null> {
    const ttlSeg = cache && rota.recurso ? deps.cacheLeitura?.[rota.recurso] : undefined;
    if (!cache || !ttlSeg) return null;
    try {
      const versao = (await cache.obter(`ver:${ctx.titular_id}:${rota.tabela}`)) ?? "0";
      const consulta = new URLSearchParams(
        [...url.searchParams].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)),
      ).toString();
      const hash = createHash("sha256").update(`${rota.metodo} ${caminho}?${consulta}`).digest("base64url").slice(0, 32);
      return { chave: `rd:${ctx.titular_id}:${rota.tabela}:v${versao}:${sub}:${papel}:${hash}`, ttlSeg };
    } catch (e) {
      avisarCache(e);
      return null;
    }
  }

  async function executar(
    rota: Rota,
    params: string[],
    url: URL,
    caminho: string,
    token: string,
    ctx: Contexto,
    sub: string,
    papel: AbrevPapel,
  ): Promise<Resultado> {
    if (rota.tipo === "contexto") return { corpo: ctx };

    // A validação dos parâmetros vem ANTES do cache: pedido inválido nunca é guardado nem atendido por ele.
    const lista = rota.tipo === "lista" ? montarLista(rota, papel, url.searchParams) : null;
    const itemConsulta = rota.tipo === "item" ? montarItem(rota, papel, params[0]) : null;

    const ch = await chaveLeitura(rota, ctx, sub, papel, caminho, url);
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

  return async function tratar(req: Request): Promise<Response> {
    const inicio = agora();
    const rid = idRequisicao(req);
    const cab: Record<string, string> = { "X-Request-Id": rid, "Cache-Control": "no-store" };
    const url = new URL(req.url);
    let sub: string | undefined;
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
        throw new ErroHttp(405, "METODO_NAO_PERMITIDO", "Método não permitido para esta rota.", {
          Allow: cas.permitidos.join(", "),
        });
      }
      const { rota, params } = cas;

      // 1) token
      const token = tokenBearer(req);
      let claims;
      try {
        claims = await deps.verificarJwt(token);
      } catch {
        throw new ErroHttp(401, "NAO_AUTENTICADO", "Token inválido ou vencido.", {
          "WWW-Authenticate": 'Bearer error="invalid_token"',
        });
      }
      sub = claims.sub;

      // 2) limite de taxa
      const lim = await deps.limitador.consumir(sub, agora());
      cab["RateLimit-Limit"] = String(lim.limite);
      cab["RateLimit-Remaining"] = String(lim.restante);
      cab["RateLimit-Reset"] = String(lim.reiniciaEmSeg);
      if (!lim.permitido) {
        throw new ErroHttp(429, "LIMITE_EXCEDIDO", "Muitas requisições. Tente de novo em instantes.", {
          "Retry-After": String(lim.reiniciaEmSeg),
        });
      }

      // 3) quem é e qual o papel
      const ctx = await contextoDe(sub, token);
      const papel = ABREV[ctx.papel];
      if (!papel || !rota.papeis.includes(papel)) {
        throw new ErroHttp(403, "SEM_PERMISSAO", "Seu papel não permite esta operação.");
      }

      // 4) step-up
      if (rota.stepUp) {
        try {
          deps.validarStepUp(req.headers.get("x-step-up-token"), sub);
        } catch (e) {
          throw new ErroHttp(
            403,
            "STEP_UP_NECESSARIO",
            e instanceof Error ? e.message : "Confirmação de senha necessária (step-up).",
          );
        }
      }

      // 5) operação ligada?
      if (!rota.implementado) {
        throw new ErroHttp(501, "NAO_IMPLEMENTADO", "Esta operação do contrato ainda não foi ligada ao gateway.");
      }

      const r = await executar(rota, params, url, caminho, token, ctx, sub, papel);
      resposta = json(r.corpo, {
        ...cab,
        ...(r.etag ? { ETag: r.etag } : {}),
        ...(r.cache ? { "X-Cache": r.cache } : {}),
      });
    } catch (e) {
      if (e instanceof ErroHttp) {
        resposta = respostaProblema(e, rid, cab);
      } else {
        // Detalhes só no log do servidor; quem chama recebe uma mensagem genérica.
        deps.log?.({ nivel: "erro", rid, erro: e instanceof Error ? e.message : String(e) });
        resposta = respostaProblema(new ErroHttp(500, "ERRO_INTERNO", "Erro interno. Informe o código da requisição."), rid, cab);
      }
    }

    // O log não leva token nem valores de busca, só o caminho.
    deps.log?.({ rid, metodo: req.method, caminho: url.pathname, status: resposta.status, usuario: sub, ms: agora() - inicio });
    return resposta;
  };
}
