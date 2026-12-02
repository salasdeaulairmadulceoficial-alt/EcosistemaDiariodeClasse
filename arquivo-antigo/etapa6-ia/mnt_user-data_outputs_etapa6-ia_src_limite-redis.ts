import type { Redis } from "ioredis";
import { criarLimitador } from "./limite.ts";
import type { Limitador, ResultadoLimite } from "./tipos.ts";

// Conta e define a validade numa só operação do Redis, sem brecha entre os dois passos.
const SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local t = redis.call('PTTL', KEYS[1])
if t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); t = tonumber(ARGV[1]) end
return {n, t}
`;

/**
 * Limitador de taxa compartilhado entre todas as instâncias do gateway (janela fixa por usuário).
 *
 * Se o Redis falhar, o limitador NÃO derruba o gateway: passa a contar na memória de cada
 * instância (limite menos preciso, mas ainda existe) e registra o aviso. Escolhi isso porque
 * o limite de taxa protege contra excesso de uso, não contra invasão. O limite de tentativas
 * de senha do step-up é outro e fica no banco (etapa 2), onde falha fechando.
 */
export function criarLimitadorRedis(
  redis: Redis,
  opcoes: {
    limite?: number;
    janelaMs?: number;
    prefixo?: string;
    reserva?: Limitador;
    log?: (r: Record<string, unknown>) => void;
  } = {},
): Limitador {
  const limite = opcoes.limite ?? 300;
  const janelaMs = opcoes.janelaMs ?? 60_000;
  const prefixo = opcoes.prefixo ?? "diario:";
  const reserva = opcoes.reserva ?? criarLimitador({ limite, janelaMs });
  let ultimoAviso = Number.NEGATIVE_INFINITY;

  return {
    async consumir(chave, agoraMs): Promise<ResultadoLimite> {
      try {
        const r = (await redis.eval(SCRIPT, 1, `${prefixo}rl:${chave}`, String(janelaMs))) as [number, number];
        const n = Number(r[0]);
        return {
          permitido: n <= limite,
          limite,
          restante: Math.max(0, limite - n),
          reiniciaEmSeg: Math.max(1, Math.ceil(Number(r[1]) / 1000)),
        };
      } catch (e) {
        if (agoraMs - ultimoAviso > 30_000) {
          ultimoAviso = agoraMs;
          opcoes.log?.({ nivel: "aviso", evento: "limite_redis_indisponivel", erro: e instanceof Error ? e.message : String(e) });
        }
        return reserva.consumir(chave, agoraMs);
      }
    },
  };
}
