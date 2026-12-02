# Etapa 4 — Redis no gateway

Esta pasta é o **projeto completo do gateway**: tudo o que a etapa 3 entregava (leituras de `/v1`) mais o Redis. Ela substitui a pasta `etapa3-gateway`.

## O que o Redis faz aqui

O contrato define dois papéis para o Redis, e é isso que está feito:

1. **Limite de taxa compartilhado.** 300 requisições por minuto por usuário, contadas no Redis. Antes, cada instância do gateway contava sozinha.
2. **Cache.**
   - O **contexto do usuário** (papel, titular), por 15 segundos, para todas as instâncias.
   - As **leituras de dados de referência** (feriados, catálogo de disciplinas, períodos letivos, padrões de disciplinas), por 120 segundos.
   - O **resultado das chamadas à IA** (extração de matrículas, diplomas, conteúdo), para não pagar de novo pelo mesmo pedido. Isto é o que reduz o consumo de tokens.

**O que o Redis não faz, de propósito:**
- **Idempotência.** O contrato diz que ela não usa Redis nesta versão. Quando as operações de escrita forem ligadas, a chave de idempotência (24 horas, mesma resposta) ficará numa tabela do banco, que não perde dados se o Redis reiniciar.
- **Tentativas de senha do step-up.** Ficam no banco, desde a etapa 2. Ali o certo é falhar fechando, e o Redis não garante isso.

## Se o Redis cair

| O que | O que acontece |
|---|---|
| Limite de taxa | Cada instância passa a contar sozinha, na memória (o limite fica menos preciso, mas continua existindo). Sai um aviso no log, no máximo um a cada 30 segundos. |
| Cache de leitura e de contexto | É ignorado: a requisição vai ao banco e funciona normalmente. |
| Cache de IA | A IA é chamada normalmente. |

O gateway nunca fica esperando o Redis: cada comando tem tempo limite de 250 ms, e com a conexão caída ele falha na hora.

## Como o cache de leitura é protegido

A chave de cada leitura guardada inclui: o **titular** da escola, a **tabela**, a **versão** da tabela, o **usuário**, o **papel** e um resumo da consulta. Por isso:

- Um usuário nunca recebe o que outro pediu, nem de outro papel. O RLS do banco pode mostrar linhas diferentes para cada um, e o cache respeita isso.
- O texto da busca (`q`) não aparece na chave, só um resumo dele.
- Pedido inválido (`400`) e inexistente (`404`) nunca são guardados.
- Só entram os recursos listados em `CACHE_LEITURA_PADRAO` (`src/servidor-node.ts`). **Não coloque ali notas, presença, folha ou valores de pagamento.**

**Invalidação.** `invalidarTabela(cache, titularId, tabela)` soma 1 na versão da tabela, e as leituras antigas deixam de ser lidas. Toda operação de escrita que passar pelo gateway deve chamar isso depois de gravar.

**Limite conhecido:** enquanto o app antigo ainda grava direto no banco, sem passar pelo gateway, o cache não fica sabendo. Por isso a validade é curta: uma mudança leva até 120 segundos para aparecer nesses quatro recursos.

## Cache das chamadas à IA

```ts
import { comCacheDeExtracao } from "./extracao-ia";

// dentro da função de servidor parseEnrollmentText, por exemplo:
const { valor } = await comCacheDeExtracao(
  cache,            // o mesmo cache do gateway (Redis)
  titularId,        // a escola: ninguém reaproveita resultado de outra
  "matriculas",     // um nome por função
  { content },      // a entrada que gera a resposta
  () => chamarIA(content),
  { ttlSeg: 3600 }, // padrão: 1 hora
);
```

- Só guarda sucesso, e resultados de até 1 MB.
- Duas chamadas iguais ao mesmo tempo, no mesmo processo, viram uma só.
- Funções candidatas: `parseEnrollmentText`, `generateProgrammaticContent`, `parseFichaMatriculaImage`, `parseConteudoPorDisciplina`, `parseDiplomaDocument`.

**LGPD:** o resultado costuma ter dados pessoais de alunos, e fica no Redis até a validade acabar. Mantenha a validade curta, use Redis com senha e TLS, e não aponte este Redis para nada que outras pessoas acessem.

## Onde rodar o Redis

- **Desenvolvimento:** `docker compose up -d` (veja `docker-compose.yml` e `.env.example`). Escuta só na própria máquina.
- **Produção:** um Redis gerenciado, na mesma região do gateway, com **senha** e **TLS** (`rediss://...`), sem porta aberta para a internet. Não há gravação em disco, porque cache e contadores não precisam sobreviver a um reinício. Todas as chaves têm validade e a política é `volatile-lru`.

**Atenção à hospedagem do gateway.** O Redis usa conexão TCP. Se o gateway rodar dentro do app numa plataforma serverless que não aceita TCP (confirme na sua hospedagem), ele não consegue falar com o Redis. Nesse caso há dois caminhos: rodar o gateway como servidor próprio (`src/servidor-node.ts`), ou usar um Redis com API HTTP, para o qual eu escrevo um adaptador pequeno (as interfaces `Cache` e `Limitador` já estão prontas para isso).

## Arquivos novos desta etapa

| Arquivo | Para quê |
|---|---|
| `src/redis-cliente.ts` | Conexão com tempos limites curtos e sem fila de espera. |
| `src/cache.ts` | Cache em memória (testes e uso sem Redis) e `invalidarTabela`. |
| `src/cache-redis.ts` | Cache no Redis, com prefixo `diario:`. |
| `src/limite-redis.ts` | Limitador compartilhado, atômico, com reserva em memória. |
| `src/extracao-ia.ts` | Cache das chamadas à IA. |
| `docker-compose.yml`, `.env.example` | Redis local e variáveis de ambiente. |

Alterados: `src/gateway.ts` (cache de contexto e de leitura), `src/tipos.ts`, `src/servidor-node.ts` (liga o Redis quando há `REDIS_URL`).

## Testes

```bash
npm install
npm test        # 62 testes
npm run tipos
```

Os testes usam um **Redis de verdade**: sobem um `redis-server` local na porta 6391, ou usam o que estiver em `REDIS_URL_TESTE`. Sem Redis instalado, esses testes são pulados e avisam. Cobrem:
- Duas instâncias dividindo o mesmo limite.
- 60 pedidos simultâneos com limite 20: passam exatamente 20.
- A janela expirando.
- Redis fora do ar, no limitador, no cache e no gateway.
- Cache separado por usuário e por papel.
- Chave sem o texto da busca.
- Invalidação.
- Item com `ETag`.
- Chamadas à IA repetidas, simultâneas e com falha.
- Um teste de ponta a ponta que sobe o servidor de verdade com Redis, confere as chaves criadas e o encerramento limpo.

**Não foi testado:** o `docker-compose.yml` (só a sintaxe), um Redis gerenciado com TLS, o seu Supabase de verdade e o modelo do TanStack Start. Os testes rodaram com Redis 7.0.

## Decisões para você revisar

- **120 segundos e quatro recursos.** Quanto maior a validade, mais tempo uma mudança feita pelo app antigo demora a aparecer. Pode aumentar quando as gravações passarem todas pelo gateway.
- **Limite de taxa sem Redis fica local, não bloqueado.** Escolhi não derrubar o sistema por causa do cache. O limite protege contra excesso de uso, não contra invasão.
- **Papel novo leva até 15 segundos para valer.** É o tempo do cache do contexto.
- **Idempotência no banco, não no Redis**, como o contrato manda. Na conversa por voz tínhamos falado em colocá-la no Redis. Se você preferir assim, eu mudo, mas ela perderia chaves se o Redis reiniciasse.

## O que vem depois

- **Etapa 5:** RabbitMQ, com os eventos e a saga.
- **Operações de escrita no gateway**, com idempotência no banco, `If-Match` e step-up nas exclusões. É nelas que `invalidarTabela` passa a ser chamado.
