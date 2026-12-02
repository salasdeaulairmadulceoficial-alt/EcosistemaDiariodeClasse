// Processo do relay da caixa de saída: lê os eventos gravados no banco e publica no RabbitMQ.
// Rode UM processo (ou vários: as reservas impedem que dois peguem o mesmo evento).
//
//   AMQP_URL=amqps://svc-relay:...@host/%2Fdiario  DATABASE_URL=postgres://...  \
//     node --experimental-strip-types src/relay-processo.ts
//
// O usuário do RabbitMQ do relay publica eventos de QUALQUER serviço, então precisa de permissão de
// tópico ampla em diario.events (veja o LEIAME). O usuário do banco precisa executar as funções
// outbox_* (a chave de serviço ou o dono do banco).

import pg from "pg";
import { criarGerente } from "./conexao.ts";
import { criarValidador } from "./evento.ts";
import { criarOutboxPg, criarRelay } from "./outbox.ts";
import { criarPublicador } from "./publicador.ts";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável de ambiente ausente: ${nome}`);
  return v;
}
const log = (r: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), ...r }));

const pool = new pg.Pool({ connectionString: exigir("DATABASE_URL"), max: 3 });
pool.on("error", (e) => log({ nivel: "erro", evento: "pg_pool_erro", erro: e.message }));
const gerente = criarGerente(exigir("AMQP_URL"), { nome: "relay-outbox", log });
const validador = criarValidador();
const relay = criarRelay({
  store: criarOutboxPg(pool),
  publicador: criarPublicador(gerente, validador, { log }),
  validador,
  log,
  ...(process.env.RELAY_LOTE ? { lote: Number(process.env.RELAY_LOTE) } : {}),
  ...(process.env.RELAY_INTERVALO_MS ? { intervaloMs: Number(process.env.RELAY_INTERVALO_MS) } : {}),
});

// Manutenção a cada 6 horas: apaga eventos enviados há mais de 7 dias e registros de entrada com mais de 30.
async function manutencao() {
  try {
    const a = await pool.query("SELECT public.outbox_limpar(7) AS n");
    const b = await pool.query("SELECT public.inbox_limpar(30) AS n");
    const r = await pool.query("SELECT * FROM public.outbox_resumo()");
    log({ evento: "manutencao", outboxApagados: a.rows[0].n, inboxApagados: b.rows[0].n, pendentes: Number(r.rows[0].pendentes), parados: Number(r.rows[0].parados) });
  } catch (e) {
    log({ nivel: "aviso", evento: "manutencao_falhou", erro: e instanceof Error ? e.message : String(e) });
  }
}
const timer = setInterval(() => void manutencao(), 6 * 3600 * 1000);

relay.iniciar();
log({ evento: "relay_iniciado" });

let saindo = false;
async function sair() {
  if (saindo) return;
  saindo = true;
  clearInterval(timer);
  await relay.parar();
  await gerente.fechar();
  await pool.end().catch(() => {});
  log({ evento: "relay_encerrado" });
  process.exit(0);
}
process.on("SIGTERM", () => void sair());
process.on("SIGINT", () => void sair());
