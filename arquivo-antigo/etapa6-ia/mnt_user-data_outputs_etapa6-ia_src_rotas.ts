import type { Rota } from "./tipos.ts";
import gerado from "./rotas.generated.json" with { type: "json" };

/** Rotas geradas a partir do contrato (python3 gerar_rotas.py ...). */
export const ROTAS_PADRAO = gerado.rotas as unknown as Rota[];

export interface RotaCompilada {
  rota: Rota;
  re: RegExp;
  parametros: number;
}

export function compilarRotas(lista: Rota[]): RotaCompilada[] {
  return lista
    .map((rota) => ({
      rota,
      re: new RegExp(rota.regex),
      parametros: (rota.caminho.match(/\{/g) ?? []).length,
    }))
    .sort((a, b) => a.parametros - b.parametros); // caminhos fixos antes dos com parâmetro
}

export type Casamento =
  | { tipo: "ok"; rota: Rota; params: string[] }
  | { tipo: "metodo"; permitidos: string[] }
  | { tipo: "nenhum" };

export function casar(rotas: RotaCompilada[], metodo: string, caminho: string): Casamento {
  const permitidos = new Set<string>();
  for (const c of rotas) {
    const m = c.re.exec(caminho);
    if (!m) continue;
    if (c.rota.metodo === metodo) return { tipo: "ok", rota: c.rota, params: m.slice(1) };
    permitidos.add(c.rota.metodo);
  }
  return permitidos.size > 0
    ? { tipo: "metodo", permitidos: [...permitidos].sort() }
    : { tipo: "nenhum" };
}
