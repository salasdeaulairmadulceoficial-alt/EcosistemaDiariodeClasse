# Etapa 5 — Mensageria: RabbitMQ, eventos, caixa de saída e saga

Esta pasta entrega a parte assíncrona do contrato: os 16 eventos de domínio, as filas, a entrega confiável, a deduplicação e a saga de compensação. É um projeto à parte do gateway (etapas 3 e 4), porque roda em processos próprios.

## Como uma mensagem anda

```
função de negócio (no banco)
   └─ emitir_evento(...)  ── grava o evento na MESMA transação da mudança ──► tabela outbox_eventos
                                                                                   │
processo do relay ◄──────── lê o que ainda não saiu (reserva sem concorrência) ◄───┘
   └─ valida o evento pelo contrato ► publica em diario.events (com confirmação do RabbitMQ)
                                           │  chave de roteamento = tipo do evento
                    ┌──────────────────────┼──────────────────────┐
         diario.docentes.events   diario.financeiro.events   ...  (uma fila por consumidor)
                    │
consumidor ── valida ► deduplica (caixa de entrada, mesma transação) ► trata ► confirma (ack)
   ├─ falhou      ► fila de espera (5 s, 30 s, 5 min) ► volta sozinha
   ├─ esgotou     ► fila morta (.dlq) ► [saga] coordenador ► pedido "compensar" ► serviço emissor
   └─ inválida    ► fila morta direto (repetir não resolve)
```

## Garantias (e o que NÃO é garantido)

- **Pelo menos uma vez.** O mesmo evento pode chegar duas vezes (o relay pode cair entre publicar e marcar como enviado; o RabbitMQ pode reentregar). Por isso todo consumidor deduplica pelo `id` do envelope, na mesma transação do tratamento.
- **Nada se perde entre o banco e o RabbitMQ.** O evento é gravado junto com a mudança de negócio (caixa de saída). O relay só marca como enviado depois da confirmação do RabbitMQ.
- **Nada se perde dentro do RabbitMQ.** O `ack` só acontece depois de a cópia (espera ou morta) ser confirmada. Se isso falhar, a mensagem volta para a fila de origem.
- **Mensagem inválida nunca trava a fila.** Vai para a fila morta na hora, e o evento fora do contrato fica parado na caixa de saída, com o erro registrado.
- **Sem ordem estrita.** A ordem de criação é mantida para um relay e um consumidor, mas não entre transações concorrentes (uma que criou o evento antes e fez COMMIT depois pode sair depois de outra) nem entre mensagens tratadas ao mesmo tempo (`prefetch`). Os consumidores não podem depender de ordem. O contrato já diz isso.

## Arquivos

| Arquivo | Para quê |
|---|---|
| `gerar_topologia.py` | Gera `src/topologia.generated.json` do contrato: exchanges, filas, ligações, quem emite e quem consome cada evento, e os schemas dos eventos. `npm run topologia:verificar` falha se estiver desatualizado. |
| `sql/01_outbox.sql` | Caixa de saída: `emitir_evento`, reserva sem concorrência, confirmação, falha com espera crescente, limpeza e resumo. |
| `sql/02_inbox.sql` | Caixa de entrada: eventos já tratados por cada consumidor. |
| `sql/99_desfazer.sql` | Remove tudo (apaga eventos ainda não enviados). |
| `src/topologia.ts` | Declara exchanges, filas, fila morta e filas de espera. |
| `src/publicador.ts` | Publica com confirmação, validando pelo contrato antes. |
| `src/consumidor.ts` | Consome com nova tentativa, fila morta, deduplicação, parada limpa e reconexão. |
| `src/outbox.ts`, `src/relay-processo.ts` | O relay e o processo que o roda. |
| `src/saga.ts` | Coordenador da saga, serviço de compensação e política. |
| `src/permissoes.ts`, `rabbitmq/provisionar.ts` | Permissões mínimas por serviço (um usuário por serviço). |
| `src/fila-morta.ts` | Reprocessa a fila morta depois de corrigir o problema. |
| `src/declarar.ts` | Declara a topologia no broker (usuário administrador). |
| `docker-compose.yml`, `.env.example` | RabbitMQ local e variáveis. |

## Colocar para funcionar, na ordem

1. **Cópia de segurança do banco, e teste numa cópia.** Os scripts criam tabelas e funções novas, e nada existente é alterado, mas confira.
2. **SQL:** rode `sql/01_outbox.sql` e `sql/02_inbox.sql`.
3. **RabbitMQ:** `docker compose up -d` para desenvolvimento. Em produção, um serviço gerenciado com TLS (`amqps://`).
4. **Topologia:** `AMQP_ADMIN_URL=... npm run declarar` (pode rodar de novo, é seguro).
5. **Usuários:** `npm run provisionar /diario` imprime os comandos (um usuário por serviço, mais administrador e relay). Revise e rode.
6. **Relay:** rode o processo `npm run relay` (variáveis `AMQP_URL` e `DATABASE_URL`). Veja o monitoramento abaixo.
7. **Funções de negócio:** chame `emitir_evento` dentro da transação (exemplo abaixo).
8. **Consumidores:** um por fila, em cada serviço.

**Onde rodam os processos (relay e consumidores):** são processos que ficam ligados o tempo todo e falam com o RabbitMQ por TCP. Isso não cabe em funções serverless. Precisam de uma hospedagem que mantenha um processo rodando (uma máquina virtual, um contêiner). Enquanto o sistema for um monólito, um único processo pode hospedar o relay e todos os consumidores.

### Emitir um evento, no banco

Dentro da função de negócio, ainda na mesma transação (exemplo para `salvar_sequencia_atomica`; **não vi o corpo real dessa função**, adapte):

```sql
PERFORM public.emitir_evento(
  'cronograma.sequencia_salva', v_titular, auth.uid(),
  jsonb_build_object(
    'turma_id', _turma,
    'disciplinas', v_disciplinas   -- lista de { id, nome, turno, inicio, termino, professor_id, carga }
  ));
```

O `data` é conferido pelo contrato no relay. Se estiver fora do contrato, o evento fica **parado** na tabela (com o erro), e os outros seguem.

### Consumir, num serviço

```ts
import pg from "pg";
import { criarGerente } from "./conexao"; import { criarValidador } from "./evento";
import { consumirEventos } from "./consumidor"; import { criarRegistroPg } from "./processados";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const gerente = criarGerente(process.env.AMQP_URL!);   // usuário svc-docentes
consumirEventos({
  gerente, validador: criarValidador(),
  fila: "diario.docentes.events", consumidor: "docentes",
  registro: criarRegistroPg(pool),              // deduplica na mesma transação do tratamento
  async processar(evento, ctx) {
    // Faça as gravações com ctx.tx: se algo falhar, tudo (inclusive o registro) é desfeito.
    await ctx.tx!.query("...", [...]);
  },
});
```

Para erro que não adianta repetir, lance `ErroNaoRecuperavel` (vai direto para a fila morta). Qualquer outro erro é repetido (5 s, 30 s, 5 min) e, esgotadas as 4 execuções, vai para a fila morta.

## Saga: o envio de contrato

1. `docentes` emite `docentes.contrato_enviado`.
2. `cronograma` e `financeiro` tratam. Se um deles esgota as tentativas, a mensagem vai para a fila morta dele e o RabbitMQ entrega **uma cópia** ao coordenador da saga.
3. O coordenador confere a **política**: aquele consumidor é crítico para esse evento? Se sim, manda o comando `compensar` para `diario.docentes.compensacoes`.
4. `docentes` desfaz o que fez, **no próprio banco**, e emite `docentes.contrato_cancelado` pela caixa de saída, na mesma transação.

A compensação roda **uma vez por evento original**, mesmo que os dois consumidores falhem (a chave é `compensar:<id do evento>` e passa pela caixa de entrada).

**A política padrão cobre só o envio de contrato** (`consumidoresCriticos: cronograma, financeiro`). As outras três compensações do contrato (reposição, ocorrência, folha) desfazem dados importantes, e falha de um consumidor secundário não deveria apagá-los sozinha. Sem política, a falha só vai para a fila morta e vira alerta. **Preciso de uma decisão de negócio para ampliar.** O compensador de cada serviço deve conferir o estado local antes de desfazer (por exemplo, o contrato ainda está "enviado" e não foi aceito) e ser repetível sem efeito duplicado.

O compensador do `docentes` (a parte que mexe no banco real) é seu: aqui há só o ponto de encaixe, `Compensador`, e o exemplo dos testes.

## Monitoramento: o que olhar

- **Filas mortas** (`*.dlq`) com mensagens: alguma coisa falhou de vez. Corrija a causa e rode `reprocessarFilaMorta` (com usuário administrador).
- **`SELECT * FROM public.outbox_resumo()`**: `parados > 0` é evento que desistiu (fora do contrato ou falha repetida); `mais_antigo_seg` alto é o relay parado ou o RabbitMQ fora do ar.
- **Fila principal crescendo** sem parar: consumidor caído ou lento.
- O relay e os consumidores escrevem registros em JSON (`mensagem_morta`, `reenfileirado`, `outbox_publicacao_falhou`, `saga_compensacao_pedida`). O relay também faz uma manutenção a cada 6 horas: apaga eventos enviados há mais de 7 dias e registros de entrada com mais de 30.

## Segurança

- Um **usuário por serviço**, num vhost próprio, gerado do contrato. O serviço lê só as próprias filas, **não declara nem apaga nada** e só publica eventos com as chaves do próprio serviço (permissão de tópico): `docentes` não consegue publicar `financeiro.folha_fechada`. Confirmado contra o RabbitMQ real.
- **Ninguém logado forja evento:** `emitir_evento` e as funções do relay só executam com a chave de serviço (ou pelo dono do banco, dentro das funções de negócio).
- Senhas nunca saem nos comandos impressos (`$SENHA_<SERVICO>`). Use TLS em produção.

**Limites conhecidos, do próprio RabbitMQ:**
- Um serviço consegue **esvaziar a própria fila** (a permissão de leitura basta) e **consultar se uma fila existe**. Isso não dá acesso a mensagens de outro serviço.
- Todo serviço tem escrita em `diario.dlx` (o consumidor precisa dela para mandar à fila morta). Um serviço comprometido poderia **forjar uma mensagem morta**. O efeito se limita aos eventos com política de saga, e o compensador, conferindo o estado local, não desfaz o que não deve. O teste correspondente registra esse comportamento.

## Testes

```bash
npm install
npm test        # 56 testes
npm run tipos
npm run topologia:verificar
```

Os testes usam um **RabbitMQ e um PostgreSQL de verdade** (vhost `/teste`; o banco de teste é recriado). Sem eles, os testes que precisam são **pulados e avisam**: confira a linha `# skipped` do resultado. Configure com `AMQP_URL_TESTE` e `DATABASE_URL_TESTE`.

Cobrem, entre outros: os 16 eventos roteados exatamente aos consumidores do contrato; evento fora do contrato recusado antes do broker; nova tentativa com espera; fila morta com cabeçalhos; deduplicação com o banco e desfazer na falha; queda da conexão com mensagem em andamento; reserva sem concorrência (dois relays nunca pegam a mesma linha); relay caindo entre publicar e confirmar; RabbitMQ fora do ar; saga ponta a ponta, com a compensação rodando uma vez só; permissões mínimas; processo do relay com encerramento limpo; scripts rodando de verdade.

**Defeitos reais que os testes acharam e eu corrigi:** a ordem dos eventos no relay (milissegundos do JavaScript embaralhavam eventos criados juntos; agora há uma coluna de sequência) e o `parar()` do relay, que não acordava o laço.

**Não foi testado:** o `docker-compose.yml` (só a sintaxe), TLS, cluster e filas `quorum`, a conexão pelo pooler do Supabase, e a integração com as funções de negócio reais do seu banco. Os testes rodaram com RabbitMQ 3.12 e PostgreSQL 16.

## Decisões e propostas para você revisar

**Coisas que criei e que NÃO estão no contrato (precisam entrar nele se você aprovar):**
- A exchange `diario.retry` (só das filas de espera). Existe para os serviços reenviarem uma mensagem para esperar sem ter permissão de escrever na exchange padrão, que deixaria qualquer serviço escrever direto na fila de outro.
- As filas `diario.docentes.compensacoes`, `diario.cronograma.compensacoes` e `diario.financeiro.compensacoes`, e o `diario.saga.coordenador`.
- A política de saga padrão (só o envio de contrato) e o comando `compensar`.

**Pontos abertos:**
- **A fila `diario.relatorios.events`.** O contrato lista `relatorios` como consumidor, mas na tabela de serviços da seção 3 não há `svc-relatorios` (relatórios ficam em `svc-plataforma`). Mantive o nome do contrato; decida se renomeia para `plataforma`.
- **Ampliar a saga** para reposição, ocorrência e folha: exige decisão de negócio (veja acima).
- **Filas `quorum` em produção.** Recomendo, para não perder mensagens se um servidor cair. Não testei.
