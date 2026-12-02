# Prompts para o Claude Code

Cole estes textos no Claude Code, nesta ordem. Ele já terá lido o `CLAUDE.md` da raiz do projeto.

## 1. Primeira conversa: só olhar, sem mexer

```
Leia o CLAUDE.md. Ainda NÃO altere nada, não rode SQL e não instale nada.

Primeiro, mapeie este repositório e me responda em linguagem simples:
1. Como o app está organizado: framework, onde ficam as rotas, as funções de servidor
   e a integração com o banco, e como as migrações são aplicadas.
2. Onde está o e-mail fixo do master e quais funções e políticas do banco dependem dele.
3. Quais dos "Pressupostos NÃO verificados" do CLAUDE.md estão certos e quais estão
   errados. Corrija o CLAUDE.md no que estiver errado (mostre a mudança antes de gravar).
4. Onde estão os arquivos de especificação (ESPECIFICACAO_API.md, openapi-v1, openapi-atual
   e as pastas etapa1 a etapa5). Se ainda não estiverem no repositório, diga onde sugere
   colocá-los.

Depois proponha o plano da etapa 1 em passos pequenos. Para cada passo diga o que pretende
rodar, em qual ambiente (cópia ou produção) e qual é o risco. Espere a minha aprovação.
```

## 2. Aplicar uma etapa (troque N e o nome da pasta)

```
Aplique a etapa N seguindo etapaN-<nome>/LEIAME.md.

- Trabalhe numa branch própria.
- Rode primeiro o diagnóstico (00_) e me mostre o resultado antes de aplicar qualquer coisa.
- Adapte ao código real tudo o que o material chama de "modelo". Mostre as diferenças.
- Rode os testes e `tsc --noEmit`, e me diga o que NÃO conseguiu testar.
- Não aplique SQL em produção. Prepare o script e a forma de testá-lo numa cópia.
- Se faltar informação (nome de tabela, coluna ou variável), pergunte. Não invente.
```

## 3. Etapa 6: o gateway com a IA (só depois das etapas 1 e 2)

```
Aplique a etapa 6 (etapa6-ia) seguindo etapa6-ia/LEIAME.md.

ANTES DE TUDO, confirme comigo que as etapas 1 e 2 já foram aplicadas e testadas. O gateway da
etapa 6 chama a função auth_me() e usa a tabela user_roles (etapa 2), e a IA herdaria as falhas de
segurança que a etapa 1 corrige. Se não estiverem aplicadas, pare e proponha aplicá-las primeiro.

Decisões já tomadas (estão no CLAUDE.md): contrato 1.2.0 adotado; recursos bloqueados para a IA
por padrão (financeiro, auditoria, anotações e backlog); e-mail e telefone liberados; autorizar a
IA sem pedir senha de novo (só leitura).

Me pergunte, uma de cada vez, antes de seguir:
1. Onde o gateway vai rodar? Ele usa Redis e conexão TCP e precisa de um processo sempre ligado:
   não funciona em função serverless.
2. Já existe um Redis, com senha e TLS?
3. Como vamos gerar e guardar a IA_SESSAO_CHAVE (32 bytes em base64)? É um segredo: nunca no repositório.

Depois: troque a etapa4-redis pela etapa6-ia, substitua os arquivos da pasta de especificação pelos
de etapa6-ia/especificacao-1.2.0, rode npm install, npm test (109 testes), npm run tipos e os três
:verificar, e me mostre o resultado antes de ligar qualquer coisa. Não aplique SQL em produção.
```

## 4. SÓ na fase da escrita da IA (não faça agora)

Por decisão do Luciano, estas três mudanças ficam para quando a IA puder escrever.

```
Aplique no contrato as decisões do CLAUDE.md sobre a fase da escrita: criar conta administrativa e
gerar logins de professores passam para o nível 0 (fora do alcance da IA) e editar aceite pelo master
passa para o nível 3 (step-up).

Depois regenere os derivados (mesclar_adendo.py, gerar_rotas.py, gerar_catalogo_ia.py e
gerar_topologia.py), rode os --verificar, atualize a seção 7.4 e o catálogo da seção 6 do
ESPECIFICACAO_API.md e o api-reference.html. Mostre o que mudou antes de gravar.
```
