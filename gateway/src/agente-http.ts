// Rota do agente: POST {prefixo}/agente/conversar
//
// Quem chama é uma função de SERVIDOR do app (Lovable), nunca o navegador, mandando:
//   Authorization: Bearer ia_...          (o código da sessão da IA que a pessoa autorizou)
//   { "mensagem": "texto", "historico": [ { "role": "user" | "assistant", "content": "..." } ],
//     "telas": [ { "id": "notas", "titulo": "Notas", "descricao": "opcional" } ],      <- 'telas' é opcional (navegação)
//     "formularios": [ { "id": "turma-nova", "titulo": "Nova turma",                    <- opcional (preparação)
//                        "campos": [ { "nome": "nome", "rotulo": "Nome", "tipo": "texto", "obrigatorio": true } ] } ] }
// e recebendo:
//   { "resposta": "texto", "acoes": [ { "tipo": "navegar", "destino": "notas", "titulo": "Notas" } ],
//     "ferramentas": [ { "nome": "abrir_tela", "ok": true } ], "passos": 2 }
//
// Só aceita token de sessão da IA. O login do usuário é recusado de propósito.
// Erros usam o mesmo formato do resto do gateway (application/problem+json).

import { createHash, randomUUID } from "node:crypto";
import { BASE_URL_PADRAO, conversar, FORMATO_ID_TELA, FORMATO_TOKEN_IA, MAX_TELAS, MODELO_PADRAO } from "./agente-ia.ts";
import type { ConfigAgente, MensagemHistorico, Tela } from "./agente-ia.ts";
import { validarFormularios } from "./preparar.ts";
import type { Formulario } from "./preparar.ts";
import { ErroHttp, respostaProblema } from "./problema.ts";
import type { Limitador } from "./tipos.ts";

const MAX_MENSAGEM = 2_000;
const MAX_ITEM_HISTORICO = 4_000;
const MAX_HISTORICO = 20;
const CABECALHOS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export interface OpcoesAgenteHttp {
  /** O gateway /v1 já montado: o agente fala com ele em memória, sem sair do processo. */
  gateway: (req: Request) => Promise<Response>;
  prefixo?: string;
  /** Sem isto o agente fica DESLIGADO e a rota responde 503. */
  agente?: ConfigAgente;
  /** Perguntas por minuto por sessão da IA. Cada pergunta gasta o modelo, então é bem menor que o limite do gateway. */
  limitador?: Limitador;
  log?: (r: Record<string, unknown>) => void;
}

export interface ConfigAgenteAmbiente extends ConfigAgente {
  limitePorMin: number;
}

/** Lê as variáveis de ambiente. Sem NVIDIA_API_KEY devolve undefined (agente desligado). */
export function agenteDoAmbiente(env: Record<string, string | undefined>): ConfigAgenteAmbiente | undefined {
  const chave = env.NVIDIA_API_KEY?.trim();
  if (!chave) return undefined;
  const numero = (v: string | undefined, padrao: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : padrao);
  return {
    chaveApi: chave,
    modelo: env.NEMOTRON_MODELO?.trim() || MODELO_PADRAO,
    baseUrl: env.NVIDIA_BASE_URL?.trim() || BASE_URL_PADRAO,
    maxPassos: numero(env.AGENTE_MAX_PASSOS, 6),
    limitePorMin: numero(env.AGENTE_LIMITE_POR_MIN, 10),
  };
}

function validar(corpo: unknown): { mensagem: string; historico: MensagemHistorico[]; telas: Tela[]; formularios: Formulario[] } {
  const invalido = (d: string) => new ErroHttp(400, "PARAMETRO_INVALIDO", d);
  if (!corpo || typeof corpo !== "object" || Array.isArray(corpo)) throw invalido("O corpo deve ser um objeto JSON.");
  const { mensagem, historico, telas, formularios } = corpo as { mensagem?: unknown; historico?: unknown; telas?: unknown; formularios?: unknown };
  if (typeof mensagem !== "string" || mensagem.trim().length === 0) throw invalido("Informe 'mensagem' (texto não vazio).");
  if (mensagem.length > MAX_MENSAGEM) throw invalido(`'mensagem' passa de ${MAX_MENSAGEM} caracteres.`);
  const h: MensagemHistorico[] = [];
  if (historico !== undefined) {
    if (!Array.isArray(historico) || historico.length > MAX_HISTORICO) throw invalido(`'historico' deve ser uma lista de até ${MAX_HISTORICO} itens.`);
    for (const item of historico) {
      const i = item as { role?: unknown; content?: unknown };
      if ((i?.role !== "user" && i?.role !== "assistant") || typeof i.content !== "string" || i.content.length > MAX_ITEM_HISTORICO) {
        throw invalido("Cada item do 'historico' precisa de role ('user' ou 'assistant') e content (texto de até 4000 caracteres).");
      }
      h.push({ role: i.role, content: i.content });
    }
  }
  const t: Tela[] = [];
  if (telas !== undefined) {
    if (!Array.isArray(telas) || telas.length > MAX_TELAS) throw invalido(`'telas' deve ser uma lista de até ${MAX_TELAS} itens.`);
    const vistos = new Set<string>();
    for (const item of telas) {
      const i = item as { id?: unknown; titulo?: unknown; descricao?: unknown };
      if (typeof i?.id !== "string" || !FORMATO_ID_TELA.test(i.id) || vistos.has(i.id)) {
        throw invalido("Cada tela precisa de um 'id' único (letras minúsculas, números e hífen, até 40 caracteres).");
      }
      if (typeof i.titulo !== "string" || i.titulo.trim().length === 0 || i.titulo.length > 60) throw invalido("Cada tela precisa de 'titulo' (texto de até 60 caracteres).");
      if (i.descricao !== undefined && (typeof i.descricao !== "string" || i.descricao.length > 160)) throw invalido("'descricao' da tela deve ser texto de até 160 caracteres.");
      vistos.add(i.id);
      t.push({ id: i.id, titulo: i.titulo.trim(), ...(typeof i.descricao === "string" && i.descricao.trim() ? { descricao: i.descricao.trim() } : {}) });
    }
  }
  return { mensagem: mensagem.trim(), historico: h, telas: t, formularios: validarFormularios(formularios) };
}

export function comAgente(op: OpcoesAgenteHttp): (req: Request) => Promise<Response> {
  const prefixo = op.prefixo ?? "/v1";
  const rota = `${prefixo}/agente/conversar`;
  const log = op.log ?? (() => {});
  // O agente chama o gateway direto, em memória. O endereço é só para montar a URL.
  const gatewayUrl = `http://interno${prefixo}`;
  const fetchGateway: typeof fetch = (entrada, init) => op.gateway(new Request(entrada as string, init));

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== rota) return op.gateway(req);

    const id = randomUUID();
    try {
      if (req.method !== "POST") throw new ErroHttp(405, "METODO_NAO_PERMITIDO", "Use POST.", { Allow: "POST" });
      if (!op.agente) throw new ErroHttp(503, "SERVICO_INDISPONIVEL", "O agente da IA está desligado neste servidor.");

      const auth = req.headers.get("authorization") ?? "";
      const token = /^Bearer (\S+)$/i.exec(auth)?.[1] ?? "";
      if (!FORMATO_TOKEN_IA.test(token)) {
        throw new ErroHttp(401, "NAO_AUTENTICADO", "Envie o código de sessão da IA (começa com ia_) em Authorization: Bearer.");
      }

      let corpo: unknown;
      try {
        corpo = await req.json();
      } catch {
        throw new ErroHttp(400, "PARAMETRO_INVALIDO", "O corpo não é um JSON válido.");
      }
      const { mensagem, historico, telas, formularios } = validar(corpo);

      if (op.limitador) {
        // A chave é um resumo do token: o token em si não fica guardado em lugar nenhum.
        const chave = `agente:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;
        const r = await op.limitador.consumir(chave, Date.now());
        if (!r.permitido) {
          throw new ErroHttp(429, "LIMITE_EXCEDIDO", "Perguntas demais em pouco tempo. Espere um instante.", { "Retry-After": String(r.reiniciaEmSeg) });
        }
      }

      const r = await conversar({ ...op.agente, log }, { token, gatewayUrl, fetchGateway, mensagem, historico, telas, formularios });
      return new Response(JSON.stringify(r), {
        status: 200,
        headers: { ...CABECALHOS, "Content-Type": "application/json; charset=utf-8", "X-Request-Id": id },
      });
    } catch (e) {
      if (e instanceof ErroHttp) return respostaProblema(e, id, { ...CABECALHOS, "X-Request-Id": id });
      log({ nivel: "erro", evento: "agente", erro: e instanceof Error ? e.message : String(e) });
      return respostaProblema(new ErroHttp(500, "ERRO_INTERNO", "Erro interno."), id, { ...CABECALHOS, "X-Request-Id": id });
    }
  };
}
