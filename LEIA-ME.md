# Correções propostas (revisão de 05/12/2026)

Estes arquivos são **cópias corrigidas**. Os originais não foram alterados (o conector do Drive só edita o que ele mesmo cria). Para valer no Render, os arquivos precisam ir para o **repositório do GitHub**, em branch própria.

| Arquivo desta pasta | Vai para | O que muda |
|---|---|---|
| `servidor-node.ts` | `gateway/src/servidor-node.ts` | `/healthz` e `/readyz`; `try/catch` (requisição malformada não derruba mais o processo); teto de corpo (413); timeouts; encerramento com prazo; `IA_RECURSOS_BLOQUEADOS` vazia deixa de liberar tudo; validação de todas as variáveis de uma vez |
| `docker-compose.yml` | raiz do repositório | healthcheck do gateway, `init`, `stop_grace_period`, `REDIS_OBRIGATORIO`, `MAX_CORPO_BYTES` |
| `.env.example` | raiz do repositório | variáveis novas; aviso sobre a senha do Redis; nova regra de `IA_RECURSOS_BLOQUEADOS` |

## Mudança de comportamento que exige atenção
- **`IA_RECURSOS_BLOQUEADOS=` (vazia) agora usa o padrão seguro.** Antes liberava tudo. Para liberar tudo, escreva `nenhum`. Se algum ambiente seu depende de "vazia = libera", ajuste antes de publicar.
- **`REDIS_OBRIGATORIO`**: no compose vale `true` por padrão (o Redis do compose existe). No Render, só ligue depois de ter o Redis configurado, senão o gateway se recusa a subir.
- `STEP_UP_SECRET` com menos de 32 caracteres gera apenas aviso no log, não derruba a partida.

## No Render
- *Health Check Path*: `/healthz`.
- O RPA deve ser *Cron Job* ou *Background Worker*, nunca *Web Service*.

## NÃO foi testado
Nada disto foi executado. Antes de publicar: `npm run tipos`, `npm test` (confira a linha `# skipped`) e `docker compose up -d --build` seguido de `curl http://127.0.0.1:8787/healthz`. Confira também se algum teste existente chama `montarGatewayDoAmbiente` ou depende do corpo do `servidor-node.ts` original.

## Ainda por fazer (precisa de você ou de mais arquivos)
- Dockerfile multi-estágio do gateway (depende do `tsconfig.json` gerar saída compilada).
- Dockerfile do RPA com dependências travadas.
- Trocar o `AUTH_TOKEN` do RPA e tirar `rpa/.env`, `.git`, `.gitbackup` e `node_modules` do Drive.
