// Permissões mínimas por serviço no RabbitMQ (um usuário por serviço, num vhost próprio).
//
// O que cada serviço pode:
//   - LER só as próprias filas (eventos e, se emite eventos com compensação, a de compensação)
//   - ESCREVER nas exchanges de eventos, comandos, mortas e de espera
//   - publicar eventos SÓ com as chaves do próprio serviço (permissão de tópico): o serviço
//     'docentes' só consegue publicar 'docentes.*', então não dá para forjar evento de outro
//   - NÃO declara nem apaga nada: a topologia é criada por um usuário administrador

import type { Topologia } from "./tipos.ts";
import { EXCHANGE_COMANDOS, EXCHANGE_EVENTOS, EXCHANGE_MORTAS, EXCHANGE_RETRY } from "./topologia.ts";

export interface PermissoesServico {
  servico: string;
  usuario: string;
  configure: string;
  write: string;
  read: string;
  /** Chaves de roteamento que pode publicar em diario.events. */
  chavesEventos: string;
}

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function servicosDaTopologia(t: Topologia): string[] {
  const s = new Set<string>();
  for (const f of t.filasEventos) s.add(f.consumidor);
  for (const e of Object.values(t.eventos)) s.add(e.emissor);
  for (const f of t.filasCompensacao) s.add(f.emissor);
  return [...s].sort();
}

export function permissoesPorServico(t: Topologia): PermissoesServico[] {
  return servicosDaTopologia(t).map((servico) => {
    const filas = [
      ...t.filasEventos.filter((f) => f.consumidor === servico).map((f) => f.nome),
      ...t.filasCompensacao.filter((f) => f.emissor === servico).map((f) => f.nome),
    ];
    return {
      servico,
      usuario: `svc-${servico}`,
      configure: "^$",
      write: `^(${[EXCHANGE_EVENTOS, EXCHANGE_COMANDOS, EXCHANGE_MORTAS, EXCHANGE_RETRY].map(escapar).join("|")})$`,
      read: filas.length ? `^(${filas.map(escapar).join("|")})$` : "^$",
      chavesEventos: `^${escapar(servico)}\\.`,
    };
  });
}

/** Comandos do rabbitmqctl, para você REVISAR e rodar. Não executa nada. */
export function comandosRabbitmqctl(t: Topologia, vhost: string): string[] {
  const aspas = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const cmds = [`rabbitmqctl add_vhost ${aspas(vhost)}`];
  for (const p of permissoesPorServico(t)) {
    cmds.push(
      `rabbitmqctl add_user ${aspas(p.usuario)} "$SENHA_${p.servico.toUpperCase()}"`,
      `rabbitmqctl set_permissions -p ${aspas(vhost)} ${aspas(p.usuario)} ${aspas(p.configure)} ${aspas(p.write)} ${aspas(p.read)}`,
      `rabbitmqctl set_topic_permissions -p ${aspas(vhost)} ${aspas(p.usuario)} ${aspas(EXCHANGE_EVENTOS)} ${aspas(p.chavesEventos)} ${aspas("^$")}`,
    );
  }
  return cmds;
}
