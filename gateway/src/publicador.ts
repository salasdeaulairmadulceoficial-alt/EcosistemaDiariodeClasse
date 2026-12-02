import type { CanalConfirmado, Gerente } from "./conexao.ts";
import { EXCHANGE_COMANDOS, EXCHANGE_EVENTOS } from "./topologia.ts";
import { ErroEventoInvalido } from "./tipos.ts";
import type { Evento, Log, Validador } from "./tipos.ts";

export interface Publicador {
  /** Valida contra o contrato e envia ao broker. Só devolve depois da confirmação dele. */
  publicar(evento: Evento, opcoes?: { requestId?: string }): Promise<void>;
  publicarComando(
    chave: string,
    corpo: unknown,
    opcoes?: { exchange?: string; messageId?: string; tipo?: string; headers?: Record<string, unknown> },
  ): Promise<void>;
}

/** Envia e espera a confirmação do broker (publisher confirm). */
export function enviarConfirmado(
  canal: CanalConfirmado,
  exchange: string,
  chave: string,
  conteudo: Buffer,
  props: Record<string, unknown>,
  esperaMs = 5000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("o RabbitMQ não confirmou a mensagem a tempo")), esperaMs);
    try {
      canal.publish(exchange, chave, conteudo, props, (err) => {
        clearTimeout(t);
        err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve();
      });
    } catch (e) {
      clearTimeout(t);
      reject(e);
    }
  });
}

export function criarPublicador(
  gerente: Gerente,
  validador: Validador,
  opcoes: { log?: Log; esperaConfirmacaoMs?: number } = {},
): Publicador {
  const espera = opcoes.esperaConfirmacaoMs ?? 5000;
  return {
    async publicar(evento, o = {}) {
      const r = validador.validar(evento);
      if (!r.ok) throw new ErroEventoInvalido(String((evento as { type?: unknown })?.type ?? "?"), r.erro);

      const canal = await gerente.canalPublicacao();
      await enviarConfirmado(
        canal,
        EXCHANGE_EVENTOS,
        evento.type, // a chave de roteamento é o próprio tipo do evento
        Buffer.from(JSON.stringify(evento), "utf8"),
        {
          persistent: true, // sobrevive a reinício do broker
          contentType: "application/json",
          messageId: evento.id,
          type: evento.type,
          timestamp: Math.floor(Date.parse(evento.occurred_at) / 1000),
          headers: o.requestId ? { "x-request-id": o.requestId } : {},
        },
        espera,
      );
    },

    async publicarComando(chave, corpo, o = {}) {
      const canal = await gerente.canalPublicacao();
      await enviarConfirmado(
        canal,
        o.exchange ?? EXCHANGE_COMANDOS,
        chave,
        Buffer.from(JSON.stringify(corpo), "utf8"),
        {
          persistent: true,
          contentType: "application/json",
          ...(o.messageId ? { messageId: o.messageId } : {}),
          ...(o.tipo ? { type: o.tipo } : {}),
          headers: o.headers ?? {},
        },
        espera,
      );
    },
  };
}
