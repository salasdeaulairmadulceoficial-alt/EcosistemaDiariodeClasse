# Etapa 3 — Gateway `/v1` (leitura)

A entrada única do contrato v1. Nesta etapa ela **liga as operações de leitura**: 29 listas, 29 consultas por id e `GET /auth/me`. As outras 118 operações do contrato já estão na tabela de rotas, com papéis, nível de IA e regra de step-up, mas respondem `501 NAO_IMPLEMENTADO` até serem ligadas. Quem não tem papel para a operação continua recebendo `403`, e o step-up é cobrado antes do `501`.

**Dependência da etapa 2:** o gateway chama a função `auth_me()` do banco. Aplique o `01_tabela_papeis.sql` antes.

## Como funciona

O núcleo é uma função `(Request) => Response`, sem depender de framework. Cada requisição passa por esta ordem:

1. A rota existe? (`404`, ou `405` com `Allow`)
2. O token é válido? Assinatura, `exp`, `aud=authenticated` e papel de usuário logado. (`401`)
3. Limite de taxa: 300 por minuto por usuário, com `RateLimit-*` e `Retry-After`. (`429`)
4. Quem é o usuário, pelo `auth_me()`. (`403 SEM_ACESSO`)
5. O papel pode esta operação? (`403 SEM_PERMISSAO`)
6. A operação exige step-up? Confere o `X-Step-Up-Token`. (`403 STEP_UP_NECESSARIO`)
7. A operação está ligada? (`501`)
8. Executa, **sempre com o token do próprio usuário**, para o RLS do banco continuar valendo por trás do gateway.

Erros saem em `application/problem+json` com `code` estável. Erros internos devolvem mensagem genérica e o código da requisição; o motivo vai só para o log.

**A tabela de rotas vem do contrato.** `gerar_rotas.py` lê o `openapi-v1.json` e gera `src/rotas.generated.json`. Se o contrato mudar, rode `npm run rotas`; o comando `npm run rotas:verificar` falha se o arquivo estiver desatualizado, e serve para a revisão automática de mudanças.

## Arquivos

| Arquivo | Para quê |
|---|---|
| `gerar_rotas.py` | Gera a tabela de rotas a partir do contrato e acusa erros (coluna que não existe, filtro sem schema). |
| `src/gateway.ts` | Núcleo: a ordem das etapas acima. |
| `src/consulta.ts` | Valida e converte `limit`, `cursor`, `sort`, filtros, `de`/`ate`, `q`, `count`. Parâmetro desconhecido é `400`. |
| `src/jwt.ts` | Verifica o token (segredo HS256 ou JWKS), com os algoritmos fixados. |
| `src/limite.ts` | Limitador de taxa em memória. |
| `src/step-up.ts` | Mesmo código da etapa 2 (`03_token_step_up.ts`). |
| `src/dados-supabase.ts` | Acesso real aos dados, em nome do usuário. |
| `src/servidor-node.ts` | Servidor Node independente, para rodar fora do app ou testar. |
| `adaptadores/tanstack-start.ts` | **Modelo** para rodar dentro do app, como rota `/api/v1/$`. |
| `test/` | 35 testes. |

## Rodar

```bash
npm install
npm test            # 35 testes
npm run tipos       # checagem de tipos
npm run rotas:verificar
```

Variáveis de ambiente do servidor: `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `STEP_UP_SECRET` (o mesmo da etapa 2) e, se o projeto usa segredo HS256, `SUPABASE_JWT_SECRET`. Sem esta última, o gateway usa as chaves públicas (JWKS) do projeto.

## O que foi testado

Os 35 testes cobrem: token errado de seis jeitos (outro segredo, audiência, vencido, papel `anon`, lixo, troca de algoritmo), papéis, `auth_me`, paginação, validação de cada parâmetro, filtros tipados, busca, colunas omitidas por papel, ETag, `404`, `405`, rota fixa antes de rota com parâmetro, step-up (ausente, de outro usuário, vencido, correto), limite de taxa, erro interno sem vazar detalhe, `X-Request-Id` e log sem token. O adaptador do Supabase foi testado contra um servidor falso da API de dados: confere que o **token do usuário vai ao banco**, o formato dos filtros, da ordem e do intervalo, e que uma busca com caracteres especiais não injeta filtros.

**Não foi testado contra o seu Supabase de verdade**, nem o modelo do TanStack Start. Teste numa cópia antes.

## Decisões para você revisar

- **Paginação por deslocamento, não por chave.** O contrato descreve o cursor como "keyset por `created_at`, `id`". Eu implementei por deslocamento, que funciona com qualquer `sort`. O cliente não percebe, porque o cursor é opaco. O custo: se linhas forem inseridas entre duas páginas, pode repetir ou pular uma, e deslocamentos muito grandes ficam lentos. Para listas de escola isso costuma bastar.
- **Contexto do usuário guardado por 15 segundos.** Evita uma chamada ao banco por requisição. Uma mudança de papel leva até 15 segundos para valer. Configurável em `ttlContextoMs`.
- **Limite de taxa é por instância.** Com mais de uma instância, o limite real fica maior. A versão compartilhada é a etapa 4 (Redis).
- **`?vigentes=` em contratos devolve `501`.** A regra de negócio ainda não está definida; prefiro recusar a ignorar em silêncio.
- **A autorização é a soma de duas travas:** o papel da operação (do contrato) e o RLS do banco. Vale a mais restritiva.
- **Colunas omitidas por papel** só existem em estudantes e professores, como no contrato. A `senha` de professores nunca sai, para nenhum papel.

## O que ainda não existe

- **Operações de escrita** (níveis 2 e 3), com `Idempotency-Key`, `If-Match` e o step-up nas exclusões. É a continuação desta etapa.
- **Oito leituras fora do padrão:** `/backups`, `/backups/agendamento`, `/contas-administrativas`, `/turmas/{id}/sequencia`, o PDF do informativo, o documento do diploma e os dois relatórios.
- **CORS.** Quem chama de outro domínio, num navegador, precisa dele. A IA e os servidores não precisam.
- **Limite por IP** para quem ainda não tem token. Peça isso na borda (provedor de hospedagem).
- **`If-None-Match` e `304`.** O `ETag` já sai, mas o gateway ainda não o compara.
- **Marca de "chamada vinda da IA".** A etapa 6 define como o gateway reconhece a IA para aplicar os níveis de operação (0 a 3) só a ela.
