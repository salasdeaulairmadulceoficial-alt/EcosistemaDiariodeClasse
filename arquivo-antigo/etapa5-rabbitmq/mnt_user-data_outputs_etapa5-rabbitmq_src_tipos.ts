// Tipos compartilhados da mensageria.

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
