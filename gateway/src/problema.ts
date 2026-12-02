// Erros no formato RFC 9457 (application/problem+json), com código estável.

export type CodigoErro =
  | "NAO_AUTENTICADO"
  | "SEM_ACESSO"
  | "SEM_PERMISSAO"
  | "NIVEL_IA_INSUFICIENTE"
  | "LOGIN_PERTO_DE_VENCER"
  | "SERVICO_INDISPONIVEL"
  | "STEP_UP_NECESSARIO"
  | "NAO_ENCONTRADO"
  | "METODO_NAO_PERMITIDO"
  | "PARAMETRO_INVALIDO"
  | "LIMITE_EXCEDIDO"
  | "NAO_IMPLEMENTADO"
  | "ERRO_INTERNO";

const TITULOS: Record<number, string> = {
  400: "Requisição inválida",
  401: "Não autenticado",
  403: "Acesso negado",
  404: "Não encontrado",
  405: "Método não permitido",
  429: "Limite de requisições excedido",
  500: "Erro interno",
  503: "Serviço indisponível",
  501: "Não implementado",
};

export class ErroHttp extends Error {
  status: number;
  codigo: CodigoErro;
  cabecalhos: Record<string, string>;

  constructor(
    status: number,
    codigo: CodigoErro,
    detalhe: string,
    cabecalhos: Record<string, string> = {},
  ) {
    super(detalhe);
    this.status = status;
    this.codigo = codigo;
    this.cabecalhos = cabecalhos;
  }
}

export function respostaProblema(
  erro: ErroHttp,
  requestId: string,
  cabecalhosBase: Record<string, string>,
): Response {
  const corpo = {
    type: "about:blank",
    title: TITULOS[erro.status] ?? "Erro",
    status: erro.status,
    detail: erro.message,
    code: erro.codigo,
    instance: requestId,
  };
  return new Response(JSON.stringify(corpo), {
    status: erro.status,
    headers: {
      ...cabecalhosBase,
      ...erro.cabecalhos,
      "Content-Type": "application/problem+json; charset=utf-8",
    },
  });
}
