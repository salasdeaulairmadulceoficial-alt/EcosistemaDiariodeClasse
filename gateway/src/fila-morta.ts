// Reprocessamento de mensagens da fila morta (depois de corrigir a causa do problema).
// Devolve cada mensagem à fila de origem, como se fosse nova. Se ela já tinha sido tratada,
// a caixa de entrada (deduplicação) impede o efeito duplicado.
//
// Usa a exchange padrão do RabbitMQ, então exige um usuário ADMINISTRADOR: os usuários dos
// serviços não têm essa permissão, de propósito.

import type { CanalConfirmado } from "./conexao.ts";
import { enviarConfirmado } from "./publicador.ts";
import { nomeFilaMorta } from "./topologia.ts";

const MARCAS_DA_MORTE = /^x-(tentativa|tentativas|motivo|erro|ultimo-erro|fila-origem|morreu-em|death|first-death-|last-death-)/;

export async function reprocessarFilaMorta(
  canal: CanalConfirmado,
  fila: string,
  opcoes: { max?: number } = {},
): Promise<number> {
  const max = opcoes.max ?? 100;
  let n = 0;
  while (n < max) {
    const m = await canal.get(nomeFilaMorta(fila), { noAck: false });
    if (!m) break;
    const p = m.properties;
    try {
      await enviarConfirmado(canal, "", fila, m.content, {
        persistent: true,
        contentType: p.contentType ?? "application/json",
        ...(p.messageId ? { messageId: p.messageId } : {}),
        ...(p.type ? { type: p.type } : {}),
        ...(p.timestamp ? { timestamp: p.timestamp } : {}),
        // sai sem as marcas de morte: a contagem de tentativas recomeça do zero
        headers: Object.fromEntries(Object.entries(p.headers ?? {}).filter(([k]) => !MARCAS_DA_MORTE.test(k))),
      });
      canal.ack(m);
      n++;
    } catch (e) {
      canal.nack(m, false, true); // não perde a mensagem
      throw e;
    }
  }
  return n;
}
