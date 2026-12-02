// Imprime os comandos para criar o vhost e um usuário por serviço, com as permissões mínimas.
// NÃO executa nada: revise e rode você mesmo.
//   node --experimental-strip-types gateway/src/provisionar.ts /diario
// Defina antes as variáveis SENHA_DOCENTES, SENHA_FINANCEIRO etc. (uma senha forte por serviço).

import { TOPOLOGIA_PADRAO } from "./evento.ts";
import { comandosRabbitmqctl } from "./permissoes.ts";

const vhost = process.argv[2] ?? "/diario";
console.log(`# Vhost ${vhost}: um usuário por serviço, permissões mínimas (geradas do contrato ${TOPOLOGIA_PADRAO.versaoContrato})`);
console.log("# Antes: export SENHA_<SERVICO>=... para cada serviço.");
for (const c of comandosRabbitmqctl(TOPOLOGIA_PADRAO, vhost)) console.log(c);
console.log("");
console.log("# Usuário administrador (declara a topologia e reprocessa filas mortas) e usuário do relay:");
console.log(`rabbitmqctl add_user diario-admin "$SENHA_ADMIN"`);
console.log(`rabbitmqctl set_user_tags diario-admin administrator`);
console.log(`rabbitmqctl set_permissions -p ${vhost} diario-admin ".*" ".*" ".*"`);
console.log(`rabbitmqctl add_user svc-relay "$SENHA_RELAY"`);
console.log(`rabbitmqctl set_permissions -p ${vhost} svc-relay "^$" "^diario\\.events$" "^$"`);
console.log(`rabbitmqctl set_topic_permissions -p ${vhost} svc-relay diario.events "^[a-z]+\\.[a-z_]+$" "^$"`);
