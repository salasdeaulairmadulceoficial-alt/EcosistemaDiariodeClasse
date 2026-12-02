// Acesso real aos dados, via API do Supabase, SEMPRE com o token do próprio usuário:
// as regras de linha (RLS) do banco continuam valendo por trás do gateway.

import { createClient } from "@supabase/supabase-js";
import { ErroHttp } from "./problema.ts";
import type { ConsultaItem, ConsultaLista, Contexto, FonteDeDados } from "./tipos.ts";

export function criarFonteSupabase(cfg: { url: string; chavePublica: string }): FonteDeDados {
  const cliente = (token: string) =>
    createClient(cfg.url, cfg.chavePublica, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

  function falhar(error: { code?: string; message: string }): never {
    // 42501 = permissão negada pelo banco.
    if (error.code === "42501") throw new ErroHttp(403, "SEM_PERMISSAO", "O banco negou o acesso a este recurso.");
    throw new Error(error.message);
  }

  return {
    async contexto(token): Promise<Contexto | null> {
      const { data, error } = await cliente(token).rpc("auth_me");
      if (error || !data) return null;
      return data as Contexto;
    },

    async listar(token, q: ConsultaLista) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let c: any = cliente(token)
        .from(q.tabela)
        .select(q.colunas.join(","), q.contar ? { count: "exact" } : undefined);

      for (const x of q.condicoes) {
        c = x.op === "eq" ? c.eq(x.coluna, x.valor) : x.op === "gte" ? c.gte(x.coluna, x.valor) : c.lte(x.coluna, x.valor);
      }
      if (q.busca) {
        // Tira os caracteres que têm sentido especial na busca.
        const termo = q.busca.termo.replace(/[%_*\\",()]/g, " ").replace(/\s+/g, " ").trim();
        if (termo.length < 2) return { linhas: [], total: 0 };
        c = c.or(q.busca.colunas.map((col) => `${col}.ilike."*${termo}*"`).join(","));
      }
      for (const o of q.ordem) c = c.order(o.coluna, { ascending: !o.desc });
      c = c.range(q.offset, q.offset + q.buscar - 1);

      const { data, error, count } = await c;
      if (error) falhar(error);
      return { linhas: (data ?? []) as Record<string, unknown>[], ...(typeof count === "number" ? { total: count } : {}) };
    },

    async obter(token, q: ConsultaItem) {
      const { data, error } = await cliente(token)
        .from(q.tabela)
        .select(q.colunas.join(","))
        .eq("id", q.id)
        .maybeSingle();
      if (error) falhar(error);
      return (data ?? null) as Record<string, unknown> | null;
    },
  };
}
