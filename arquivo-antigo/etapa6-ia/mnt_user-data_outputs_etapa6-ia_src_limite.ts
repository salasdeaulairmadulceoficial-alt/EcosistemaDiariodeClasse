import type { Limitador } from "./tipos.ts";

/**
 * Limitador em memória, por janela fixa. Padrão do contrato: 300 requisições por minuto por usuário.
 * ATENÇÃO: cada instância do gateway conta sozinha. Com mais de uma instância (ou em ambiente
 * serverless) o limite real fica maior. A versão compartilhada, com Redis, é a etapa 4.
 */
export function criarLimitador(opcoes: { limite?: number; janelaMs?: number } = {}): Limitador {
  const limite = opcoes.limite ?? 300;
  const janela = opcoes.janelaMs ?? 60_000;
  const janelas = new Map<string, { inicio: number; n: number }>();
  let ultimaLimpeza = 0;

  return {
    consumir(chave, agoraMs) {
      if (agoraMs - ultimaLimpeza > janela) {
        for (const [k, v] of janelas) if (agoraMs - v.inicio >= janela) janelas.delete(k);
        ultimaLimpeza = agoraMs;
      }
      const inicio = Math.floor(agoraMs / janela) * janela;
      let j = janelas.get(chave);
      if (!j || j.inicio !== inicio) {
        j = { inicio, n: 0 };
        janelas.set(chave, j);
      }
      j.n += 1;
      return {
        permitido: j.n <= limite,
        limite,
        restante: Math.max(0, limite - j.n),
        reiniciaEmSeg: Math.max(1, Math.ceil((inicio + janela - agoraMs) / 1000)),
      };
    },
  };
}
