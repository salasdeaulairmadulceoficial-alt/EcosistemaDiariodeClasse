// Preparação de formulários: a IA preenche, a PESSOA confere e salva.
//
// O app diz quais formulários sabe preencher e quais campos cada um tem (o gateway não adivinha regra
// de negócio nem nome de coluna). A IA devolve só os valores; nada aqui grava no banco.
// Campos pessoais (CPF, RG, endereço, filiação, nascimento) são recusados, como nas consultas.

import { CATALOGO_PADRAO } from "./mcp-servidor.ts";
import { ErroHttp } from "./problema.ts";

export const NOME_FERRAMENTA_PREPARAR = "preparar_formulario";
export const MAX_FORMULARIOS = 10;
export const MAX_CAMPOS = 30;
export const MAX_OPCOES = 50;
const MAX_TEXTO = 500;

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const NOME = /^[a-z][a-z0-9_]{0,39}$/;
const TIPOS = ["texto", "numero", "inteiro", "data", "booleano", "opcao"] as const;
const PESSOAIS = new Set(CATALOGO_PADRAO.camposPessoaisOmitidos);

export type ValorCampo = string | number | boolean;

export interface Campo {
  nome: string;
  rotulo: string;
  tipo: (typeof TIPOS)[number];
  obrigatorio?: boolean;
  /** Só para tipo "opcao". */
  opcoes?: string[];
}

export interface Formulario {
  id: string;
  titulo: string;
  campos: Campo[];
}

const invalido = (d: string) => new ErroHttp(400, "PARAMETRO_INVALIDO", d);
const texto = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;

/** Confere a lista que o app mandou. */
export function validarFormularios(bruto: unknown): Formulario[] {
  if (bruto === undefined) return [];
  if (!Array.isArray(bruto) || bruto.length > MAX_FORMULARIOS) throw invalido(`'formularios' deve ser uma lista de até ${MAX_FORMULARIOS} itens.`);
  const ids = new Set<string>();
  return bruto.map((item) => {
    const f = item as { id?: unknown; titulo?: unknown; campos?: unknown };
    if (typeof f?.id !== "string" || !ID.test(f.id) || ids.has(f.id)) throw invalido("Cada formulário precisa de um 'id' único (minúsculas, números e hífen).");
    ids.add(f.id);
    if (!texto(f.titulo, 60)) throw invalido("Cada formulário precisa de 'titulo' (até 60 caracteres).");
    if (!Array.isArray(f.campos) || f.campos.length === 0 || f.campos.length > MAX_CAMPOS) throw invalido(`Cada formulário precisa de 1 a ${MAX_CAMPOS} campos.`);
    const nomes = new Set<string>();
    const campos = f.campos.map((x): Campo => {
      const c = x as { nome?: unknown; rotulo?: unknown; tipo?: unknown; obrigatorio?: unknown; opcoes?: unknown };
      if (typeof c?.nome !== "string" || !NOME.test(c.nome) || nomes.has(c.nome)) throw invalido("Cada campo precisa de um 'nome' único (minúsculas, números e _).");
      if (PESSOAIS.has(c.nome)) throw invalido(`O campo '${c.nome}' é dado pessoal e não pode ser preenchido pela IA.`);
      nomes.add(c.nome);
      if (!texto(c.rotulo, 60)) throw invalido("Cada campo precisa de 'rotulo' (até 60 caracteres).");
      const tipo = TIPOS.find((t) => t === c.tipo);
      if (!tipo) throw invalido(`'tipo' de campo deve ser um destes: ${TIPOS.join(", ")}.`);
      let opcoes: string[] | undefined;
      if (tipo === "opcao") {
        if (!Array.isArray(c.opcoes) || c.opcoes.length === 0 || c.opcoes.length > MAX_OPCOES || !c.opcoes.every((o) => texto(o, 80))) {
          throw invalido(`Campo do tipo 'opcao' precisa de 1 a ${MAX_OPCOES} 'opcoes' (texto).`);
        }
        opcoes = c.opcoes as string[];
      }
      return { nome: c.nome, rotulo: c.rotulo, tipo, obrigatorio: c.obrigatorio === true, ...(opcoes ? { opcoes } : {}) };
    });
    return { id: f.id, titulo: f.titulo.trim(), campos };
  });
}

function valorValido(c: Campo, v: unknown): v is ValorCampo {
  switch (c.tipo) {
    case "texto":
      return texto(v, MAX_TEXTO);
    case "numero":
      return typeof v === "number" && Number.isFinite(v);
    case "inteiro":
      return Number.isInteger(v);
    case "booleano":
      return typeof v === "boolean";
    case "opcao":
      return typeof v === "string" && (c.opcoes ?? []).includes(v);
    case "data": {
      if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
      const d = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }
  }
}

export type Conferencia = { ok: true; valores: Record<string, ValorCampo>; faltando: string[] } | { ok: false; erro: string };

/** Confere o que o MODELO mandou. Um valor errado recusa tudo: melhor perguntar de novo que preencher errado. */
export function conferirValores(f: Formulario, bruto: unknown): Conferencia {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return { ok: false, erro: "'valores' deve ser um objeto com os campos do formulário." };
  const porNome = new Map(f.campos.map((c) => [c.nome, c]));
  const valores: Record<string, ValorCampo> = {};
  for (const [nome, v] of Object.entries(bruto)) {
    const campo = porNome.get(nome);
    if (!campo) return { ok: false, erro: `O campo '${nome}' não existe. Use só: ${f.campos.map((c) => c.nome).join(", ")}.` };
    if (!valorValido(campo, v)) {
      const extra = campo.tipo === "opcao" ? ` Opções: ${(campo.opcoes ?? []).join(", ")}.` : campo.tipo === "data" ? " Use AAAA-MM-DD." : "";
      return { ok: false, erro: `Valor inválido para '${nome}' (tipo ${campo.tipo}).${extra}` };
    }
    valores[nome] = v;
  }
  if (Object.keys(valores).length === 0) return { ok: false, erro: "Nenhum campo preenchido. Pergunte os dados ao usuário." };
  const faltando = f.campos.filter((c) => c.obrigatorio && !(c.nome in valores)).map((c) => c.rotulo);
  return { ok: true, valores, faltando };
}

export function descreverFormularios(lista: Formulario[]): string {
  return lista
    .map((f) => `${f.id} (${f.titulo}): ` + f.campos.map((c) => `${c.nome}=${c.rotulo} [${c.tipo}${c.obrigatorio ? ", obrigatório" : ""}${c.opcoes ? `: ${c.opcoes.join(" | ")}` : ""}]`).join(", "))
    .join("; ");
}

export function ferramentaPreparar(lista: Formulario[]) {
  return {
    type: "function" as const,
    function: {
      name: NOME_FERRAMENTA_PREPARAR,
      description: "Pede ao app para abrir um formulário já preenchido. NÃO salva nada: a pessoa confere e salva.",
      parameters: {
        type: "object",
        properties: {
          formulario: { type: "string", enum: lista.map((f) => f.id), description: "Id do formulário." },
          valores: { type: "object", description: "Valores por nome de campo." },
        },
        required: ["formulario", "valores"],
      },
    },
  };
}
