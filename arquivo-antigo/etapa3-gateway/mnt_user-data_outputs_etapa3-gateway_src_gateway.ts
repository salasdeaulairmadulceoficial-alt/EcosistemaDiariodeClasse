// Gateway /v1: o núcleo é uma função (Request) => Response, sem depender de framework.
// Ordem de cada requisição:
//   rota existe? -> token válido? -> limite de taxa -> contexto do usuário -> papel permitido?
//   -> step-up (se a operação exige) -> operação ligada? -> executa.

import { createHash, randomUUID } from "node:crypto";
import { colunasVisiveis, codificarCursor, ehUuid, montarItem, montarLista } from "./consulta.ts";
import { ErroHttp, respostaProblema } from "./problema.ts";
import { casar, compilarRotas } from "./rotas.ts";
import type { AbrevPapel, Contexto, Dependencias, Papel, Rota } from "./tipos.ts";

const ABREV: Record<Papel, AbrevPapel> = { master: "M", administrativo: "A", professor: "P", delegado: "D" };
const ID_REQ = /^[A-Za-z0-9._-]{8,64}$/;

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

export function criarGateway(deps: Dependencias): (req: Request) => Promise<Response> {
  const rotas = compilarRotas(deps.rotas);
  const prefixo = deps.prefixo ?? "/v1";
  const agora = deps.agora ?? Date.now;
  const ttl = deps.ttlContextoMs ?? 15_000;
  const cache = new Map<string, { ctx: Contexto; ate: number }>();

  async function contextoDe(sub: string, token: string): Promise<Contexto> {
    const guardado = cache.get(sub);
    if (ttl > 0 && guardado && guardado.ate > agora()) return guardado.ctx;
    const ctx = await deps.fonte.contexto(token);
    if (!ctx) throw new ErroHttp(403, "SEM_ACESSO", "Este usuário não tem acesso liberado ao sistema.");
    if (ttl > 0) cache.set(sub, { ctx, ate: agora() + ttl });
    return ctx;
  }

  async function executar(
    req: Request,
    rota: Rota,
    params: string[],
    url: URL,
    token: string,
    ctx: Contexto,
    papel: AbrevPapel,
    cab: Record<string, string>,
  ): Promise<Response> {
    if (rota.tipo === "contexto") return json(ctx, cab);

    if (rota.tipo === "lista") {
      const { consulta, limite, offset } = montarLista(rota, papel, url.searchParams);
      const { linhas, total } = await deps.fonte.listar(token, consulta);
      const temMais = linhas.length > limite;
      const pagina: Record<string, unknown> = {
        limit: limite,
        nextCursor: temMais ? codificarCursor(offset + limite) : null,
      };
      if (consulta.contar && typeof total === "number") pagina.total = total;
      return json({ data: linhas.slice(0, limite), page: pagina }, cab);
    }

    // item
    const consulta = montarItem(rota, papel, params[0]);
    const linha = await deps.fonte.obter(token, consulta);
    if (!linha) throw new ErroHttp(404, "NAO_ENCONTRADO", "Recurso não encontrado.");
    return json(linha, { ...cab, ETag: etag(linha) });
  }

  return async function tratar(req: Request): Promise<Response> {
    const inicio = agora();
    const rid = idRequisicao(req);
    const cab: Record<string, string> = { "X-Request-Id": rid, "Cache-Control": "no-store" };
    const url = new URL(req.url);
    let status = 500;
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

      resposta = await executar(req, rota, params, url, token, ctx, papel, cab);
    } catch (e) {
      if (e instanceof ErroHttp) {
        resposta = respostaProblema(e, rid, cab);
      } else {
        // Detalhes só no log do servidor; quem chama recebe uma mensagem genérica.
        deps.log?.({ nivel: "erro", rid, erro: e instanceof Error ? e.message : String(e) });
        resposta = respostaProblema(new ErroHttp(500, "ERRO_INTERNO", "Erro interno. Informe o código da requisição."), rid, cab);
      }
    }

    status = resposta.status;
    // O log não leva token nem valores de busca, só o caminho.
    deps.log?.({ rid, metodo: req.method, caminho: url.pathname, status, usuario: sub, ms: agora() - inicio });
    return resposta;
  };
}

export { ehUuid, colunasVisiveis };
