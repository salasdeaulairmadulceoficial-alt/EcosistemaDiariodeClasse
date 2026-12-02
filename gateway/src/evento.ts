import { randomUUID } from "node:crypto";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import gerada from "./topologia.generated.json" with { type: "json" };
import type { Evento, Topologia, Validador } from "./tipos.ts";

/** Topologia e schemas gerados a partir do contrato (python3 gerar_topologia.py ...). */
export const TOPOLOGIA_PADRAO = gerada as unknown as Topologia;

export function criarEvento<T extends Record<string, unknown>>(
  tipo: string,
  data: T,
  contexto: { tenantId: string; actorId: string; id?: string; ocorridoEm?: Date },
): Evento<T> {
  return {
    id: contexto.id ?? randomUUID(),
    type: tipo,
    occurred_at: (contexto.ocorridoEm ?? new Date()).toISOString(),
    tenant_id: contexto.tenantId,
    actor_id: contexto.actorId,
    data,
    version: 1,
  };
}

// O import do Ajv em ESM entrega a classe diretamente ou dentro de `.default`, conforme o carregador.
const Ajv = ((Ajv2020 as unknown as { default?: typeof Ajv2020 }).default ?? Ajv2020) as typeof Ajv2020;
const adicionarFormatos = ((addFormats as unknown as { default?: typeof addFormats }).default ?? addFormats) as typeof addFormats;

/** Valida os eventos contra os schemas do contrato (modo estrito: campo desconhecido é erro). */
export function criarValidador(topologia: Topologia = TOPOLOGIA_PADRAO): Validador {
  const ajv = new Ajv({ strict: true, allowUnionTypes: true, allErrors: false });
  adicionarFormatos(ajv);
  for (const s of Object.values(topologia.schemas)) ajv.addSchema(s);

  const funcoes = new Map<string, ReturnType<typeof ajv.compile>>();
  for (const tipo of Object.keys(topologia.eventos)) {
    const id = (topologia.schemas[tipo] as { $id: string }).$id;
    const fn = ajv.getSchema(id);
    if (!fn) throw new Error(`schema do evento ${tipo} não compilou`);
    funcoes.set(tipo, fn);
  }

  return {
    tipos: () => [...funcoes.keys()],
    validar(valor) {
      if (!valor || typeof valor !== "object" || Array.isArray(valor)) {
        return { ok: false, erro: "o corpo não é um objeto" };
      }
      const tipo = (valor as { type?: unknown }).type;
      if (typeof tipo !== "string") return { ok: false, erro: "campo 'type' ausente" };
      const fn = funcoes.get(tipo);
      if (!fn) return { ok: false, erro: `tipo de evento desconhecido: ${tipo}` };
      if (fn(valor)) return { ok: true, evento: valor as Evento };
      const e = fn.errors?.[0];
      return { ok: false, erro: e ? `${e.instancePath || "/"} ${e.message ?? "inválido"}` : "inválido" };
    },
  };
}
