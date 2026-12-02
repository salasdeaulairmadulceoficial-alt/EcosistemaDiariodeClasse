// Converte os parâmetros da URL numa consulta segura, seguindo as convenções da seção 4 do contrato.

import { ErroHttp } from "./problema.ts";
import type {
  AbrevPapel,
  Condicao,
  ConsultaItem,
  ConsultaLista,
  FiltroDef,
  Rota,
} from "./tipos.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATA = /^\d{4}-\d{2}-\d{2}$/;

export const LIMITE_PADRAO = 50;
export const LIMITE_MAXIMO = 200;

export function ehUuid(s: string): boolean {
  return UUID.test(s);
}

function invalido(msg: string): never {
  throw new ErroHttp(400, "PARAMETRO_INVALIDO", msg);
}

function dataValida(s: string): boolean {
  if (!DATA.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function converter(def: FiltroDef, bruto: string): string | number | boolean {
  const nome = def.nome;
  if (bruto.length > 200) invalido(`Parâmetro '${nome}' longo demais.`);
  if (def.tipo === "boolean") {
    if (bruto === "true") return true;
    if (bruto === "false") return false;
    invalido(`Parâmetro '${nome}' deve ser true ou false.`);
  }
  if (def.tipo === "integer" || def.tipo === "number") {
    const n = Number(bruto);
    if (bruto.trim() === "" || !Number.isFinite(n) || (def.tipo === "integer" && !Number.isInteger(n))) {
      invalido(`Parâmetro '${nome}' deve ser numérico.`);
    }
    return n;
  }
  if (def.formato === "uuid" && !UUID.test(bruto)) invalido(`Parâmetro '${nome}' deve ser um UUID.`);
  if (def.formato === "date" && !dataValida(bruto)) invalido(`Parâmetro '${nome}' deve ser uma data AAAA-MM-DD.`);
  if (def.formato === "date-time" && Number.isNaN(Date.parse(bruto))) {
    invalido(`Parâmetro '${nome}' deve ser data e hora ISO 8601.`);
  }
  return bruto;
}

export function codificarCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
}

function decodificarCursor(c: string): number {
  try {
    const o = JSON.parse(Buffer.from(c, "base64url").toString("utf8")).o;
    if (Number.isInteger(o) && o >= 0 && o <= 10_000_000) return o;
  } catch {
    /* cai no erro abaixo */
  }
  return invalido("Cursor inválido.");
}

/**
 * Colunas que o papel pode ver neste recurso. Numa sessão da IA, some também todo campo pessoal
 * (documentos, endereço, filiação, nascimento): a IA não recebe, nem pode filtrar ou ordenar por eles.
 */
export function colunasVisiveis(rota: Rota, papel: AbrevPapel, viaIa = false): string[] {
  const omitidas = new Set(rota.omitirPorPapel?.[papel] ?? []);
  if (viaIa) for (const c of rota.omitirParaIa ?? []) omitidas.add(c);
  return (rota.colunas ?? []).filter((c) => !omitidas.has(c));
}

export function montarLista(
  rota: Rota,
  papel: AbrevPapel,
  params: URLSearchParams,
  opcoes: { viaIa?: boolean; limiteMaximo?: number } = {},
): { consulta: ConsultaLista; limite: number; offset: number } {
  const maximo = opcoes.limiteMaximo ?? LIMITE_MAXIMO;
  const colunas = colunasVisiveis(rota, papel, opcoes.viaIa ?? false);
  const visiveis = new Set(colunas);
  const filtros = (rota.filtros ?? []).filter((f) => visiveis.has(f.nome));

  const permitidos = new Set(["limit", "cursor", "sort", "count", ...filtros.map((f) => f.nome)]);
  const busca = (rota.busca ?? []).filter((c) => visiveis.has(c));
  if (busca.length > 0) permitidos.add("q");
  if (rota.intervalo) {
    permitidos.add("de");
    permitidos.add("ate");
  }
  if (rota.vigenteEm) permitidos.add("vigente_em");
  const naoSuportados = new Set(rota.naoSuportados ?? []);

  for (const nome of new Set(params.keys())) {
    if (naoSuportados.has(nome)) {
      throw new ErroHttp(501, "NAO_IMPLEMENTADO", `O filtro '${nome}' ainda não está disponível.`);
    }
    if (!permitidos.has(nome)) invalido(`Parâmetro '${nome}' não é aceito neste recurso.`);
    if (params.getAll(nome).length > 1) invalido(`Parâmetro '${nome}' repetido.`);
  }

  // limit e cursor
  let limite = Math.min(LIMITE_PADRAO, maximo);
  const l = params.get("limit");
  if (l !== null) {
    if (!/^\d+$/.test(l)) invalido("limit deve ser um número inteiro.");
    limite = Number(l);
    if (limite < 1 || limite > maximo) invalido(`limit deve estar entre 1 e ${maximo}.`);
  }
  const c = params.get("cursor");
  const offset = c === null ? 0 : decodificarCursor(c);

  // count
  const cnt = params.get("count");
  if (cnt !== null && cnt !== "exact") invalido("count só aceita o valor 'exact'.");

  // sort
  const ordem: { coluna: string; desc: boolean }[] = [];
  const s = params.get("sort");
  if (s !== null) {
    const itens = s.split(",").map((x) => x.trim());
    if (itens.length > 3 || itens.some((x) => x === "")) invalido("sort aceita de 1 a 3 campos separados por vírgula.");
    for (const it of itens) {
      const desc = it.startsWith("-");
      const coluna = desc ? it.slice(1) : it;
      if (!visiveis.has(coluna)) invalido(`Não é possível ordenar por '${coluna}'.`);
      if (!ordem.some((o) => o.coluna === coluna)) ordem.push({ coluna, desc });
    }
  }
  // Desempate fixo, para a paginação não repetir nem pular linhas.
  if (ordem.length === 0 && rota.ordemPadrao && rota.ordemPadrao !== "id") {
    ordem.push({ coluna: rota.ordemPadrao, desc: false });
  }
  if (!ordem.some((o) => o.coluna === "id")) ordem.push({ coluna: "id", desc: false });

  // filtros por igualdade
  const condicoes: Condicao[] = [];
  for (const f of filtros) {
    const v = params.get(f.nome);
    if (v !== null) condicoes.push({ coluna: f.nome, op: "eq", valor: converter(f, v) });
  }

  // intervalo de datas
  if (rota.intervalo) {
    const def: FiltroDef = { nome: "", tipo: "string", formato: "date" };
    const de = params.get("de");
    const ate = params.get("ate");
    if (de !== null) condicoes.push({ coluna: rota.intervalo, op: "gte", valor: converter({ ...def, nome: "de" }, de) });
    if (ate !== null) condicoes.push({ coluna: rota.intervalo, op: "lte", valor: converter({ ...def, nome: "ate" }, ate) });
    if (de !== null && ate !== null && de > ate) invalido("'de' não pode ser depois de 'ate'.");
  }

  // vigente em uma data
  if (rota.vigenteEm) {
    const v = params.get("vigente_em");
    if (v !== null) {
      const valor = converter({ nome: "vigente_em", tipo: "string", formato: "date" }, v);
      condicoes.push({ coluna: rota.vigenteEm[0], op: "lte", valor });
      condicoes.push({ coluna: rota.vigenteEm[1], op: "gte", valor });
    }
  }

  // busca textual
  let buscaTexto: ConsultaLista["busca"] = null;
  const q = params.get("q");
  if (q !== null) {
    const termo = q.trim();
    if (termo.length < 2) invalido("q precisa ter pelo menos 2 caracteres.");
    if (termo.length > 100) invalido("q longo demais.");
    buscaTexto = { colunas: busca, termo };
  }

  return {
    limite,
    offset,
    consulta: {
      tabela: rota.tabela as string,
      colunas,
      condicoes,
      busca: buscaTexto,
      ordem,
      offset,
      buscar: limite + 1,
      contar: cnt === "exact",
    },
  };
}

export function montarItem(rota: Rota, papel: AbrevPapel, id: string, viaIa = false): ConsultaItem {
  if (!UUID.test(id)) invalido("O identificador deve ser um UUID.");
  return { tabela: rota.tabela as string, colunas: colunasVisiveis(rota, papel, viaIa), id };
}
