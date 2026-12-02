// Tipos compartilhados do gateway.

export type Papel = "master" | "administrativo" | "professor" | "delegado";
import type { ServicoSessoesIa } from "./ia-sessoes.ts";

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
  tipo: "lista" | "item" | "contexto" | "ia_criar" | "ia_listar" | "ia_revogar" | "ia_revogar_todas" | "outro";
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
  /** Campos pessoais que a IA nunca recebe (vêm de x-ia.minimizacao_de_dados do contrato). */
  omitirParaIa?: string[];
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

/**
 * Cache de chave e valor, com validade. Em produção é o Redis; sem Redis, a memória do processo.
 * Quem implementa DEVE lançar erro quando o armazenamento falhar: o gateway, nesse caso,
 * ignora o cache e atende a requisição direto no banco (nunca devolve dado de uma falha).
 */
export interface Cache {
  obter(chave: string): Promise<string | null>;
  guardar(chave: string, valor: string, ttlSeg: number): Promise<void>;
  apagar(chave: string): Promise<void>;
  /** Soma 1 e devolve o novo valor. Usado nos contadores de versão que invalidam o cache. */
  incrementar(chave: string): Promise<number>;
}

export interface Claims {
  sub: string;
  email?: string;
  /** Fim da validade do login, em segundos desde 1970. */
  exp?: number;
}

/** Uma linha por requisição, para o log e para a auditoria. Nunca leva token nem valores de busca. */
export interface RegistroAuditoria {
  rid: string;
  via: "usuario" | "ia";
  sessao?: string;
  usuario?: string;
  metodo: string;
  caminho: string;
  status: number;
  ms: number;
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
  /** Cache compartilhado (Redis). Sem ele, o contexto fica na memória do processo e as leituras não são guardadas. */
  cache?: Cache;
  /**
   * Recursos cujas leituras podem ser guardadas, com a validade em segundos. Ex.: { "/feriados": 120 }.
   * Só entra aqui dado de referência, que muda pouco. Exige `cache`.
   */
  cacheLeitura?: Record<string, number>;
  /** Sessões da IA. Sem isto, a IA fica desligada: tokens ia_ são recusados e as rotas /ia/* respondem 501. */
  sessoesIa?: ServicoSessoesIa;
  /** Limite de taxa das sessões da IA (chave: a sessão). Sem ele, usa o limitador comum. */
  limitadorIa?: Limitador;
  /**
   * Recursos que a IA não pode consultar, mesmo que o usuário possa (nomes como "folhas" ou "/folhas").
   * Esta é a trava de verdade: esconder no servidor MCP é só conforto, porque quem tiver o token e
   * conseguir fazer uma chamada HTTP direta passaria por cima.
   */
  recursosBloqueadosIa?: string[];
  /** Maior `limit` que a IA pode pedir. Padrão: 100. */
  limiteMaximoIa?: number;
  /** Chamado ao fim de cada requisição, para gravar a trilha de auditoria. Erros aqui são ignorados. */
  auditoria?: (registro: RegistroAuditoria) => void;
  agora?: () => number;
  log?: (registro: Record<string, unknown>) => void;
}

// ─────────────────────────────────────────────────────────────
// Tipos da mensageria (vindos da etapa 5, arquivo-antigo/etapa5-rabbitmq).
// ─────────────────────────────────────────────────────────────

/** Envelope comum de todo evento de domínio (contrato, seção 3.1). */
export interface Evento<T = Record<string, unknown>> {
  id: string;
  type: string;
  occurred_at: string;
  tenant_id: string;
  actor_id: string;
  data: T;
  version: 1;
}

export interface FilaEventos {
  nome: string;
  consumidor: string;
  ligacoes: string[];
}

export interface FilaComando {
  nome: string;
  exchange: string;
  chave: string;
  uso?: string;
}

export interface FilaCompensacao {
  nome: string;
  emissor: string;
  exchange: string;
  chave: string;
  origem: string;
}

export interface Topologia {
  versaoContrato: string;
  exchanges: { nome: string; tipo: "topic" | "direct" }[];
  filasEventos: FilaEventos[];
  filasComandos: FilaComando[];
  filasCompensacao: FilaCompensacao[];
  compensacoes: { ida: string; compensacao: string; emissor: string }[];
  eventos: Record<string, { emissor: string; consumidores: string[]; schema: string; compensacao: string | null }>;
  schemas: Record<string, Record<string, unknown>>;
}

export type Registro = Record<string, unknown>;

/** O que o consumidor precisa de uma transação de banco (um cliente do `pg` serve). */
export interface Tx {
  query(texto: string, valores?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}
export type Log = (registro: Registro) => void;

export type ResultadoValidacao =
  | { ok: true; evento: Evento }
  | { ok: false; erro: string };

export interface Validador {
  /** Confere o envelope e o `data` do tipo declarado, segundo o contrato. */
  validar(valor: unknown): ResultadoValidacao;
  tipos(): string[];
}

/** Erro de quem tentou publicar um evento que não segue o contrato. Nada é enviado ao broker. */
export class ErroEventoInvalido extends Error {
  tipo: string;
  constructor(tipo: string, detalhe: string) {
    super(`Evento '${tipo}' inválido: ${detalhe}`);
    this.name = "ErroEventoInvalido";
    this.tipo = tipo;
  }
}

/** Erro que não adianta tentar de novo (dado inválido, regra de negócio). Vai direto para a fila morta. */
export class ErroNaoRecuperavel extends Error {
  constructor(mensagem: string) {
    super(mensagem);
    this.name = "ErroNaoRecuperavel";
  }
}
