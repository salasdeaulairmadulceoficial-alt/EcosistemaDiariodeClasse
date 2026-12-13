# Prompt para o Lovable: a IA prepara, a pessoa salva (primeiro módulo: Turmas)

Cole o texto abaixo no Lovable depois do botão "Autorizar a IA" e do gateway no ar.

```
Na página "Minha IA", crie uma conversa por texto com a assistente.

ENVIO
- Uma função de SERVIDOR (nunca o navegador) faz POST {GATEWAY_URL}/agente/conversar, com
  "Authorization: Bearer <código ia_ da sessão>" e o corpo
  { "mensagem": "...", "historico": [...], "formularios": [...] }.
- O código ia_ fica só na memória: nada de localStorage, cookie, URL ou log.
- Em "formularios", envie SOMENTE o que o usuário logado tem permissão de fazer. Comece com um:
  { "id": "turma-nova", "titulo": "Nova turma", "campos": [ ... ] }
  Monte "campos" a partir do formulário de nova turma que JÁ EXISTE. Para cada campo: "nome"
  (minúsculas e _), "rotulo", "tipo" (texto, numero, inteiro, data, booleano ou opcao),
  "obrigatorio" e, se for opcao, "opcoes". Não envie CPF, RG, endereço, filiação nem nascimento.

RESPOSTA
- Mostre "resposta".
- Se "acoes" tiver { "tipo": "preparar", "destino": "turma-nova", "valores": {...} }, mostre o botão
  "Revisar". Ao clicar, abra o formulário de nova turma que já existe, preenchido com os valores.
- NUNCA salve sozinho. Quem salva é a pessoa, pelo botão que já existe, com as validações de sempre.
- Ignore destinos ou campos que você não enviou.

Antes de implementar, me diga o plano e o que vai alterar. Não mude o que já funciona.
```
