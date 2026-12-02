# Diário de Classe Irmã Dulce — instruções para o Claude Code

Sistema de diário de classe do Centro de Formação Técnica Irmã Dulce (Salvador, BA).
Dono do projeto: **Luciano**. Ele não é desenvolvedor: explique em linguagem simples, diga o risco de cada passo e **pergunte antes de decidir regra de negócio**. Uma pergunta por vez.

## Objetivo

Expor o sistema por uma API (contrato v1) para que uma **IA, inclusive por voz**, se conecte com segurança. São três camadas:
1. **Aplicativo** (existe, em produção).
2. **RPA** (já pronto e conectado ao aplicativo).
3. **API** (em construção; é este trabalho).

A IA começa **só lendo**. Escrever e apagar vêm depois, com confirmação humana.

## Fontes da verdade

Leia só o que precisar. **Não carregue tudo de uma vez.** (Ajuste os caminhos ao repositório; sugestão: `docs/api/`.)

- `ESPECIFICACAO_API.md` — especificação v1.1.0. A seção 10 é o mapa do sistema atual para o v1.
- `openapi-v1.json` e `.yaml` — contrato-alvo: 96 caminhos, 177 operações, 142 schemas. Os eventos estão em `x-messaging`, os níveis de IA em `x-ia`.
- `openapi-atual.yaml` — inventário do que existe hoje (80 caminhos, 157 operações).
- `etapa1-seguranca/` até `etapa6-ia/` — material pronto de cada etapa, cada uma com `LEIAME.md`. `etapa3-gateway` (sem Redis) e `etapa4-redis` são versões anteriores; **use a `etapa6-ia`**, que é o gateway completo (inclui as etapas 3, 4 e 6).
- `etapa6-ia/especificacao-1.2.0/` e `etapa6-ia/contrato/` — contrato **1.2.0** (99 caminhos, 181 operações, 147 schemas): a 1.1.0 mais as sessões da IA. **Adotado pelo Luciano.** A pasta de especificação do projeto deve ter os arquivos da 1.2.0 (a 1.1.0 fica só como histórico).

## Regras que valem sempre

1. **Banco de produção:** nenhum SQL sem cópia de segurança e sem teste antes numa cópia. Peça confirmação antes de qualquer comando destrutivo (`DROP`, `TRUNCATE`, `DELETE` em massa, `REVOKE`).
2. **Uma etapa por vez**, em branch e PR separados, com testes. Não misture etapas.
3. **O material foi escrito sem ver este código.** Tudo marcado "modelo" ou "adaptar" precisa ser adaptado ao código real e testado aqui. Não copie às cegas.
4. **O contrato é a referência.** Não altere `openapi-v1.*` sem pedir. Depois de uma mudança aprovada, regenere os derivados (`gerar_rotas.py`, `gerar_topologia.py`) e rode os `--verificar`.
5. **Segredos:** nunca no repositório (`.env` no `.gitignore`). Nunca em log: senha, token de login e token de step-up.
6. **Não diga "pronto" sem rodar** os testes e a checagem de tipos (`tsc --noEmit`). Diga também o que **não** foi testado.
7. **Testes que usam serviços reais pulam se o serviço faltar**, e o resultado ainda parece verde. Confira sempre a linha `# skipped`.
8. Se faltar informação, **pergunte**. Não invente nome de tabela, coluna ou variável.

## Decisões já tomadas pelo Luciano

- **Níveis de operação para a IA** (`x-ia-nivel`): 0 fora do alcance da IA, 1 leitura, 2 confirmação humana, 3 step-up (senha de novo, válida por 5 minutos).
- **Todo `DELETE`** (inclusive anotações, backlog e o arquivar de disciplinas): step-up **e** confirmação humana (confirmação dupla). **Folha** (gerar, fechar, reabrir): step-up.
- **A IA nunca cria conta administrativa nem gera logins de professores** (nível 0): só o master, pelo sistema, nunca por voz. **Editar aceite** pelo master: só master, nível 3.
  - **Decisão do Luciano: isto fica para a FASE DA ESCRITA da IA.** Não aplique agora (a IA só lê, e as três operações já estão fora do alcance dela). Tem de estar aplicado **antes** de qualquer escrita pela IA.
- **Biometria vocal:** opcional, desligada por padrão, só para o usuário master, **sempre somada ao step-up** (nunca no lugar dele). Antes de ligar: base legal pela LGPD, retenção do áudio e plano para quando a voz falhar. Os arquivos hoje dizem "só documentada": concilie.
- **Master hoje** é identificado por e-mail fixo. O alvo é uma tabela protegida de papéis (`user_roles`), etapa 2.
- **Redis:** cache e limite de taxa. **Idempotência fica no banco**, como manda o contrato.
- **Eventos:** entrega pelo menos uma vez, sem ordem garantida; todo consumidor deduplica pelo `id`.
- **IA (etapa 6):** a IA não usa o login do usuário. A pessoa autoriza uma **sessão da IA** (token `ia_`, 5 a 60 min, nunca além do login, revogável na hora, sem step-up para parar). A sessão é **só leitura (`GET`)**, sem campos pessoais (CPF, RG, endereço, filiação, nascimento), e **bloqueia por padrão no gateway** financeiro, auditoria e textos livres. Se o armazenamento das sessões cair, a IA não entra (falha fechando).

## Próximos passos imediatos

1. **Claude Code:** etapa 1, depois etapa 2, depois etapa 6, cada uma testada em cópia antes. **A etapa 6 depende da 2** (`auth_me()` e `user_roles`) e a IA herda as falhas da etapa 1 se ela não for aplicada. Prompts em `PROMPT_INICIAL.md`.
2. **Botão no Lovable**, depois que o gateway estiver no ar. Prompt em `PROMPT_LOVABLE_BOTAO_IA.md`.
3. **Teste de ponta a ponta**, com o roteiro de `ROTEIRO_TESTE_PONTA_A_PONTA.md`.

## Ordem de aplicação

1. **Segurança no sistema atual** (`etapa1`). Tirar a execução anônima de 13 funções do banco; esconder `cad_professores.senha`; exigir master nas funções de backup. Risco: a parte B da senha quebra telas que fazem `SELECT *`.
2. **Autenticação** (`etapa2`). `user_roles`, `is_master()`, `auth_me()`, step-up de 5 minutos (5 tentativas por 15 minutos). Depois, trocar o e-mail fixo por `is_master()`, uma função ou política por vez.
3. **Gateway `/v1`** (`etapa6-ia`). Só as leituras estão ligadas (58 listas e consultas por id, `/auth/me` e as 4 operações de sessão da IA); as demais respondem `501`.
4. **Redis** (dentro da `etapa6-ia`): limite de taxa, cache do contexto, cache de 4 recursos de referência (120 s), cache das chamadas à IA e armazenamento das sessões da IA.
5. **Mensageria** (`etapa5-rabbitmq`). Caixa de saída e de entrada, relay, consumidores e saga.
6. **IA só leitura** (`etapa6-ia`): sessões, servidor MCP com 5 ferramentas de leitura, campos pessoais cortados. **Falta no app:** o botão "Autorizar a IA" e a tela "Minhas sessões da IA".

Depois disso: **escrita pela IA** (níveis 2 e 3), em que a confirmação da pessoa tem de acontecer **fora do controle da IA**, e as **operações de escrita** no gateway (idempotência no banco, `If-Match`, step-up nas exclusões).

## Decididos pelo Luciano (etapa 6)

- Recursos **bloqueados para a IA** (padrão): financeiro, `auditoria`, `anotacoes`, `backlog`. **E-mail e telefone liberados** para a IA.
- **Autorizar a IA sem pedir a senha de novo** (só leitura). Sessões de escrita vão exigir.
- Prazo padrão de 30 min (máximo 60) e 60 requisições por minuto por sessão: mantidos os padrões.
- **Contrato 1.2.0 adotado.**

## Pendências que dependem do Luciano (não decida sozinho)

- Aprovar o que a etapa 5 propôs e **não está no contrato**: exchange `diario.retry`, filas `diario.<servico>.compensacoes`, coordenador da saga e política de saga. Se aprovado, entram em `x-messaging`.
- Ampliar a **saga automática**: hoje só o envio de contrato. Reposição, ocorrência e folha exigem regra de negócio.
- A fila `diario.relatorios.events`: manter ou renomear para `plataforma` (relatórios ficam em `svc-plataforma`).
- Filtro `?vigentes=` de contratos (hoje `501`): definir a regra.
- Paginação: está por deslocamento; o contrato descreve por chave.
- **Hospedagem.** O gateway com Redis, o relay e os consumidores usam conexão TCP e ficam ligados o tempo todo. **Não cabem em funções serverless.**
- **Quem conduz a conversa com a IA** (o agente): o OmniRoute só fornece o modelo. Opções: o RPA, uma ferramenta pronta, ou um pequeno aplicativo de voz. **Ainda aberto.**
- **O botão "Autorizar a IA" no app** e o CORS: o gateway não tem CORS. Se o botão chamar o gateway direto do navegador, em outro endereço, falha. Caminho do prompt do Lovable: funções de servidor do próprio app repassam a chamada. Alternativa: criar CORS no gateway.
- **Qual assistente de IA** será usado: o servidor MCP é padrão aberto, mas cada assistente registra o servidor de um jeito, e alguns só aceitam servidor remoto (não existe aqui).

## Pressupostos NÃO verificados (confirme no código e corrija este arquivo)

- O app roda na plataforma Lovable, com TanStack Start (a API de validação é `.validator` ou `.inputValidator`, conforme a versão) e Supabase/PostgreSQL.
- Existem `requireSupabaseAuth` (middleware de login) e `supabaseAdmin` (cliente com chave de serviço); os nomes e caminhos dos imports nos modelos podem estar errados.
- Nomes das variáveis de ambiente (`SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`).
- PostgreSQL 15 ou superior (a visão `cad_professores_seguro` usa `security_invoker`).
- Como as migrações são aplicadas (Lovable ou Supabase CLI) e onde fica o e-mail fixo do master.
- Colunas usadas pelos scripts: `acessos_delegados` (`delegado_id`, `titular_id`, `papel`, `created_at`), `audit_trail` (`user_id`, `usuario_responsavel`, `acao`, `tabela_afetada`, `valor_novo`), `cad_professores.auth_user_id`.
- O corpo real das funções `salvar_sequencia_atomica`, `aplicar_reposicao_cronograma` etc., onde `emitir_evento` deve ser chamado.
- Os nomes dos módulos por papel em `auth_me()`.

## Comandos

- `etapa4-redis`: `npm install`, `npm test` (62 testes; precisa de `redis-server` ou `REDIS_URL_TESTE`), `npm run tipos`, `npm run rotas:verificar`.
- `etapa5-rabbitmq`: `npm install`, `npm test` (56 testes; precisa de RabbitMQ com o vhost `/teste` e de PostgreSQL; variáveis `AMQP_URL_TESTE` e `DATABASE_URL_TESTE`), `npm run tipos`, `npm run topologia:verificar`.
- `etapa6-ia`: `npm install`, `npm test` (109 testes; precisa de `redis-server` ou `REDIS_URL_TESTE`), `npm run tipos`, `npm run contrato:verificar`, `npm run rotas:verificar`, `npm run catalogo:verificar`.
- Regerar derivados do contrato: `npm run contrato`, `npm run rotas` e `npm run catalogo` (gateway e IA) e `npm run topologia` (mensageria).
- SQL das etapas 1 e 2: não há executor automático. Cada pasta traz diagnóstico (`00_`), aplicação e `desfazer`. Rode o diagnóstico primeiro e **mostre o resultado ao Luciano**.

## O que já foi e o que não foi testado

Os testes das etapas 4 a 6 rodaram contra Redis 7, RabbitMQ 3.12 e PostgreSQL 16 locais. **Nada rodou contra o Supabase real, contra um assistente de IA de verdade, nem contra este código.** Os SQL das etapas 1 e 2 só tiveram a sintaxe conferida. O `docker-compose.yml`, TLS, cluster e filas `quorum` não foram testados.

## Estilo

- Nomes de domínio, mensagens e comentários em **português**. TypeScript estrito.
- Erros da API em `application/problem+json`, com `code` estável.
- Mensagem ao usuário final, simples e sem jargão.
