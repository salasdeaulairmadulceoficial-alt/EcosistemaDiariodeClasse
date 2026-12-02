# Etapa 6 — A IA conectada, só para leitura

Esta pasta é o **gateway completo** (etapas 3, 4 e 6) e **substitui** a `etapa4-redis`. Ela acrescenta o que faz uma IA consultar o sistema com segurança: sessões que a pessoa autoriza e pode cancelar na hora, um servidor de ferramentas (MCP) só de leitura, e o corte dos campos pessoais.

## Como funciona

```
A PESSOA (logada no app) ──► POST /v1/ia/sessoes ──► recebe um token ia_... (mostrado UMA vez, vale até 30 min)
                                                              │
ASSISTENTE DE IA ──► servidor MCP (src/mcp-stdio.ts, com o token) ──► gateway /v1 ──► banco
                                                              │              │
                              só GET, só nível 1, sem campos pessoais, sem os recursos sensíveis,
                              com o limite e o registro próprios, e o banco recebe o login da PESSOA
```

- A IA **nunca recebe o login do usuário**: recebe um token próprio, curto e revogável.
- O gateway fala com o banco **com o login da pessoa** que autorizou. As regras de linha continuam valendo: a IA vê no máximo o que a pessoa vê, e menos.
- **Parar a IA** é imediato: `POST /v1/ia/sessoes/{id}/revogar` ou `/ia/sessoes/revogar-todas` (botão de emergência). Não pede senha, de propósito.

## O que a IA pode e não pode

| Pode | Não pode |
|---|---|
| Consultar 21 recursos (turmas, estudantes, notas, presença, cronograma, feriados, professores, contratos...) com filtros, busca, ordenação e paginação | Criar, alterar, apagar ou enviar qualquer coisa (só `GET`) |
| Ver nome, matrícula, turma, notas, **e-mail e telefone** | Ver CPF, RG, título de eleitor, endereço, filiação, nascimento e naturalidade |
| Descobrir o que existe (`listar_recursos`, `descrever_recurso`) | Ler financeiro, auditoria e textos livres (anotações, backlog): **bloqueados por padrão** |
| | Autorizar outra sessão, revogar sessões ou obter token de step-up |

As cinco ferramentas, todas marcadas como somente leitura: `quem_sou_eu`, `listar_recursos`, `descrever_recurso`, `consultar` e `obter`. Foram poucas e genéricas de propósito: uma ferramenta por recurso seriam 58, e assistentes escolhem mal com tantas.

## Ligar

1. **Chave das sessões.** `openssl rand -base64 32`, guardada como segredo e definida em `IA_SESSAO_CHAVE`. **Sem ela a IA fica desligada** (o gateway avisa no início). Trocar a chave invalida todas as sessões.
2. **Redis** (`REDIS_URL`). Sem ele as sessões ficam na memória do processo: somem se reiniciar e não valem entre instâncias.
3. **Subir o gateway** (`npm run start`). O log deve dizer `ia: ligada`.
4. **A pessoa autoriza a IA**, com o login dela:
   ```
   curl -X POST $GATEWAY/ia/sessoes -H "Authorization: Bearer $LOGIN_DA_PESSOA" \
        -H "Content-Type: application/json" -d '{"duracao_min": 30, "rotulo": "assistente de voz"}'
   ```
   A resposta traz o `token` (`ia_...`). **O app ainda não tem esse botão**: é trabalho do app criar "Autorizar a IA" e "Minhas sessões da IA" (listar e parar).
5. **Configurar o assistente** para executar o servidor MCP, com `GATEWAY_URL` e `IA_TOKEN` (o token da etapa anterior):
   ```json
   { "mcpServers": { "diario": {
       "command": "node",
       "args": ["--experimental-strip-types", "/caminho/para/src/mcp-stdio.ts"],
       "env": { "GATEWAY_URL": "https://SEU-APP/api/v1", "IA_TOKEN": "ia_..." } } } }
   ```
   O formato exato desse arquivo depende do assistente: **confira a documentação dele**. O processo recusa iniciar sem o token ou se receberem o login da pessoa no lugar.
6. **Para parar:** `POST /ia/sessoes/revogar-todas`.

## Segurança: o que foi garantido e testado

- **Só leitura, conferido antes de consultar o banco.** A sessão tem nível 1 e só chama `GET`. Qualquer operação de nível 0, 2 ou 3, ou com método de escrita, devolve `403 NIVEL_IA_INSUFICIENTE`, sem tocar no banco. Isso inclui prévias e importações por IA, que o contrato marca como nível 1: **aqui a regra é mais estrita que o contrato**.
- **Token e login nunca em claro.** O armazenamento guarda só o resumo (SHA-256) do token e o login **cifrado** (AES-256-GCM). Quem roubar o Redis não ganha logins sem a chave. Texto cifrado adulterado, ou chave trocada, deixa a sessão sem uso.
- **Prazo.** De 5 a 60 minutos, e **nunca além da validade do login** da pessoa. Login perto de vencer não autoriza a IA.
- **Falha fechando.** Se o armazenamento das sessões cair, a IA **não entra** (503). Nunca se aceita uma sessão sem conferir. A pessoa continua trabalhando normalmente.
- **Campos pessoais fora, em todo lugar.** Não são devolvidos, nem aceitos em filtro ou ordenação (não dá para "adivinhar" um CPF por ordenação). A lista vem do contrato. O cache separa a IA da pessoa: o que a pessoa guardou, com CPF, nunca é servido à IA.
- **Recursos sensíveis bloqueados no gateway**, não só escondidos no MCP: um assistente que fizesse uma chamada HTTP direta com o token também seria barrado.
- **Limites.** 60 requisições por minuto **por sessão** (a pessoa não é afetada), no máximo 100 registros por consulta.
- **Auditoria.** Cada chamada gera um registro com a sessão, o usuário, a operação e o resultado, **sem token e sem texto de busca**. Tentativas barradas também contam.
- **Registro com texto malicioso** chega como dado dentro de um registro. O servidor instrui a IA a tratar registros como dados, nunca como ordens, e ela não tem nenhuma ferramenta de escrita.
- **Parar vale em todas as ferramentas**, não só nas consultas.

## Limites que continuam existindo (leia antes de ligar)

- **Quem tem o token `ia_` lê o que a pessoa lê** (menos o que foi cortado) até o prazo acabar ou alguém parar a sessão. Trate o token como uma senha: só no servidor MCP local, nunca colado numa conversa.
- **O texto dos registros vai para o provedor do assistente.** Mesmo sem CPF, nomes de alunos e notas passam a um terceiro. Isso é LGPD: confira o contrato com o provedor e a base legal. Por isso existe a minimização, e por isso os textos livres ficam bloqueados.
- **Prompt injection não tem solução completa.** O que reduz o estrago: só leitura, sem ferramenta de escrita, recursos sensíveis fora, campos pessoais fora. Quando a IA ganhar escrita (nível 2), **a confirmação da pessoa precisa acontecer fora do controle da IA** (uma tela ou um passo de voz que o assistente não consegue "confirmar sozinho"). Esse é o projeto da próxima etapa.
- **Não há servidor MCP remoto.** Só o modo local (stdio). Um servidor HTTP aberto exigiria um jeito próprio de autenticar o assistente, que não existe aqui.

## Arquivos novos

| Arquivo | Para quê |
|---|---|
| `mesclar_adendo.py` | Gera o contrato 1.2.0 a partir do 1.1.0 + as sessões da IA, sem alterar o 1.1.0. |
| `contrato/openapi-v1.2.0.json` e `.yaml` | O contrato 1.2.0 (99 caminhos, 181 operações, 147 schemas). |
| `especificacao-1.2.0/` | Markdown, OpenAPI e `api-reference.html` da 1.2.0, no mesmo formato da pasta anterior (seção 7.6 nova). |
| `gerar_catalogo_ia.py` e `src/catalogo-ia.generated.json` | O que a IA enxerga: 29 recursos, já sem campos pessoais. |
| `src/ia-sessoes.ts` | Sessões: token, cifra, armazéns em memória e Redis. |
| `src/ia-politica.ts` | Recursos bloqueados para a IA. |
| `src/mcp-servidor.ts`, `src/mcp-stdio.ts` | O servidor MCP e a entrada por stdio. |

Alterados: `gateway.ts` (caminho da IA), `consulta.ts` (projeção sem campos pessoais), `jwt.ts`, `tipos.ts`, `problema.ts`, `servidor-node.ts`, `gerar_rotas.py`.

## Testes

```bash
npm install
npm test            # 109 testes
npm run tipos
npm run contrato:verificar && npm run rotas:verificar && npm run catalogo:verificar
```

Usam um **Redis de verdade** (ou `REDIS_URL_TESTE`); sem `redis-server`, esses testes são pulados e avisam: confira a linha `# skipped`. O teste de ponta a ponta sobe o processo MCP real, por stdio, com o gateway por trás de um servidor HTTP de verdade.

**Defeito real que os testes acharam e eu corrigi:** o servidor MCP guardava o papel do usuário por 5 minutos, então depois de parar a IA o `quem_sou_eu` ainda respondia. Agora as ferramentas que mostram dados do usuário ou o catálogo conferem a sessão ao vivo.

**Não foi testado:** com um assistente de IA de verdade (só com o cliente MCP do próprio SDK), contra o seu Supabase, nem com voz. O modelo do TanStack Start segue sem teste. Os testes rodaram com Redis 7.

## Decisões para você

1. **Recursos que a IA lê.** Bloqueei por padrão: financeiro (`folhas`, `valores-hora`, `valores-estagio`, `contestacoes`, `logs-preditivos`), `auditoria`, `anotacoes` e `backlog`. Para mudar, `IA_RECURSOS_BLOQUEADOS` (nomes separados por vírgula; vazia libera tudo).
2. **E-mail e telefone** ficam liberados para a IA. Úteis ("ligar para o aluno"), mas são dado pessoal. Se preferir, entram na lista de campos cortados.
3. **Autorizar a IA sem pedir senha de novo.** Como é só leitura, deixei assim. Sessões de escrita (nível 2) vão exigir.
4. **Prazo** padrão de 30 minutos e máximo de 60; **limite** de 60 requisições por minuto por sessão.
5. **Adotar o contrato 1.2.0.** Está à parte (`especificacao-1.2.0/`); o 1.1.0 não foi tocado. Adotar significa trocar os arquivos da sua pasta de especificação.
6. **Qual assistente de IA você vai usar?** O MCP é um padrão aberto, mas cada assistente tem o seu jeito de registrar o servidor, e alguns aceitam só servidor remoto.
7. **As três decisões sensíveis por voz** (contas, logins de professores, aceite) continuam **não aplicadas** no contrato: não afetam esta etapa (a IA só lê), mas precisam entrar antes de qualquer escrita pela IA.
