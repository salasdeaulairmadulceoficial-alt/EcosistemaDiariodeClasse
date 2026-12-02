// Tipos compartilhados do gateway.

export type Papel = "master" | "administrativo" | "professor" | "delegado";
export type AbrevPapel = "M" | "A" | "P" | "D" | "S";

/** O que GET /auth/me devolve (função auth_me() do banco, etapa 2). */
export interface Contexto {
  user_id: string;
  email: string;
  papel: Papel;
  titular_id: string;
  professor_id: string | null;
  modulos: string[];
}

export interface FiltroDef {
  nome: string;
  tipo: "string" | "integer" | "number" | "boolean";
  formato?: "uuid" | "date" | "date-time";
}

/** Uma operação do contrato, gerada por gerar_rotas.py. */
export interface Rota {
  metodo: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  caminho: string;
  regex: string;
  papeis: AbrevPapel[];
  nivelIa: 0 | 1 | 2 | 3;
  confirmacao: string;
  stepUp: boolean;
  idempotencia: boolean;
  resumo: string;
  tipo: "lista" | "item" | "contexto" | "outro";
  implementado: boolean;
  recurso?: string;
  tabela?: string;
  schema?: string;
  colunas?: string[];
  omitirPorPapel?: Record<string, string[]>;
  filtros?: FiltroDef[];
  intervalo?: string | null;
  busca?: string[] | null;
  vigenteEm?: string[] | null;
  naoSuportados?: string[] | null;
  ordemPadrao?: string;
}

export interface Condicao {
  coluna: string;
  op: "eq" | "gte" | "lte";
  valor: string | number | boolean;
}

export interface ConsultaLista {
  tabela: string;
  colunas: string[];
  condicoes: Condicao[];
  busca: { colunas: string[]; termo: string } | null;
  ordem: { coluna: string; desc: boolean }[];
  offset: number;
  /** Quantas linhas buscar: o limite pedido + 1, para saber se há próxima página. */
  buscar: number;
  contar: boolean;
}

export interface ConsultaItem {
  tabela: string;
  colunas: string[];
  id: string;
}

/** Acesso aos dados. Sempre em nome do usuário (token dele), para o RLS valer. */
export interface FonteDeDados {
  contexto(token: string): Promise<Contexto | null>;
  listar(
    token: string,
    consulta: ConsultaLista,
  ): Promise<{ linhas: Record<string, unknown>[]; total?: number }>;
  obter(token: string, consulta: ConsultaItem): Promise<Record<string, unknown> | null>;
}

export interface ResultadoLimite {
  permitido: boolean;
  limite: number;
  restante: number;
  reiniciaEmSeg: number;
}

/** Limitador de taxa. Na etapa 4 troca-se a versão em memória pela do Redis. */
export interface Limitador {
  consumir(chave: string, agoraMs: number): ResultadoLimite | Promise<ResultadoLimite>;
}

export interface Claims {
  sub: string;
  email?: string;
}

export type VerificadorJwt = (token: string) => Promise<Claims>;

export interface Dependencias {
  rotas: Rota[];
  fonte: FonteDeDados;
  verificarJwt: VerificadorJwt;
  limitador: Limitador;
  /** Lança erro se o token de step-up for inválido. */
  validarStepUp: (token: string | null | undefined, userId: string) => void;
  /** Prefixo da URL. Contrato: "/v1". No TanStack Start: "/api/v1". */
  prefixo?: string;
  /** Por quanto tempo guardar o contexto do usuário, em ms. 0 desliga. Padrão: 15000. */
  ttlContextoMs?: number;
  agora?: () => number;
  log?: (registro: Record<string, unknown>) => void;
}
