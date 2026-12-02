// Declara no RabbitMQ toda a topologia do contrato. Rode com um usuário ADMINISTRADOR.
//   AMQP_ADMIN_URL=amqps://admin:...@host/%2Fdiario  node --experimental-strip-types src/declarar.ts
// É seguro rodar de novo. Mudar o argumento de uma fila existente dá erro no broker (veja topologia.ts).

import amqp from "amqplib";
import { TOPOLOGIA_PADRAO } from "./evento.ts";
import { POLITICA_SAGA_PADRAO } from "./saga.ts";
import { declararTopologia } from "./topologia.ts";

const url = process.env.AMQP_ADMIN_URL;
if (!url) {
  console.error("Defina AMQP_ADMIN_URL (usuário administrador).");
  process.exit(1);
}
const conexao = await amqp.connect(url);
const canal = await conexao.createConfirmChannel();
const r = await declararTopologia(canal, TOPOLOGIA_PADRAO, { politicaSaga: POLITICA_SAGA_PADRAO });
console.log(`${r.filas.length} filas principais declaradas (cada uma com fila morta e filas de espera).`);
await conexao.close();
