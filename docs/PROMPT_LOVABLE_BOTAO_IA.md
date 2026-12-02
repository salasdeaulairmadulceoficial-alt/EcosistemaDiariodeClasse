# Prompt para o Lovable: botão "Autorizar a IA"

Cole o texto abaixo no Lovable **depois** que o gateway estiver no ar (o botão chama as operações de sessão da IA).
Troque `GATEWAY_URL` pelo endereço real do gateway quando o Lovable pedir.

```
Preciso de uma funcionalidade nova no app: "Autorizar a IA".

CONTEXTO
Uma IA vai consultar os dados da escola em nome do usuário, SOMENTE PARA LEITURA. Para isso, o usuário
cria uma "sessão da IA": um código temporário que ele entrega ao assistente. Ele pode parar a IA a
qualquer momento.

O QUE CONSTRUIR
1. Uma página "Minha IA", no menu do usuário ou nas configurações, visível para qualquer usuário logado.
2. Botão "Autorizar a IA". Abre uma janela com: campo opcional "Nome desta sessão" (até 80 caracteres,
   ex.: assistente de voz) e a duração (15, 30 ou 60 minutos; padrão 30). Botão "Autorizar".
3. Ao autorizar, mostrar numa janela o código (começa com ia_) UMA ÚNICA VEZ, com botão "Copiar" e este
   aviso em destaque: "Quem tiver este código lê os seus dados até ele vencer. Não cole em conversas nem
   em mensagens. Ele não será mostrado de novo." Ao fechar a janela, o código some da tela e da memória.
4. Lista "Minhas sessões da IA": nome, criada em, vence em (com contagem regressiva), último uso, número
   de chamadas e um botão "Parar esta IA" em cada linha. Atualiza sozinha a cada 30 segundos.
5. Botão vermelho "Parar a IA em tudo", no topo, com uma confirmação simples ("Isso para todas as
   sessões da IA agora.").
6. Texto de ajuda curto: "A IA só consulta: não altera nem apaga nada. Ela não vê CPF, RG, endereço
   nem dados financeiros."

COMO FALAR COM O SERVIDOR (importante)
O navegador NÃO deve chamar o gateway diretamente: o gateway não aceita chamadas vindas de outro
endereço, e a URL dele não deve ficar pública. Crie 4 funções de servidor no app, no mesmo padrão das
que já existem, que repassam a chamada com o login do usuário (o token de acesso da sessão atual dele)
no cabeçalho "Authorization: Bearer ...". A URL base vem de uma variável de ambiente de SERVIDOR (não
pública), GATEWAY_URL; peça-me o valor.

- autorizarIa({ duracao_min, rotulo })  ->  POST {GATEWAY_URL}/ia/sessoes
    corpo JSON: {"duracao_min": 30, "rotulo": "texto"}  (rotulo é opcional)
    resposta 201: { id, token, nivel_max, criada_em, expira_em, rotulo }
- listarSessoesIa()  ->  GET {GATEWAY_URL}/ia/sessoes
    resposta 200: { data: [ { id, nivel_max, criada_em, expira_em, rotulo, ultimo_uso_em, chamadas } ] }
- pararIa({ id })  ->  POST {GATEWAY_URL}/ia/sessoes/{id}/revogar
    resposta 204, sem corpo
- pararIaTudo()  ->  POST {GATEWAY_URL}/ia/sessoes/revogar-todas
    resposta 200: { revogadas: número }

Os erros vêm no formato { "code": "...", "detail": "..." }. Mostre mensagens simples, em português:
- 401: "Sua sessão no sistema acabou. Entre de novo."
- 400 com code LOGIN_PERTO_DE_VENCER: "Seu login está perto de vencer. Saia e entre de novo para autorizar a IA."
- outros 400: mostre o detail.
- 429: "Muitas tentativas. Espere um minuto."
- 501: "A IA ainda não está ligada no servidor."
- 503 ou falha de rede: "O serviço da IA está indisponível agora. Tente em instantes."

REGRAS DE SEGURANÇA (obrigatórias)
- O código (token) NUNCA pode ser guardado em localStorage, sessionStorage, cookie, URL, log, console ou
  ferramenta de análise. Só na memória do componente, enquanto a janela está aberta.
- A função de servidor que autoriza NÃO pode registrar em log o corpo da resposta.
- Desabilitar o botão "Autorizar" enquanto a chamada está em andamento (evita criar duas sessões).
- Não criar nenhuma tabela nova no banco: as sessões ficam no gateway.
- Nunca mostrar o código na lista de sessões (o servidor não o devolve de novo).

Antes de implementar, me diga o plano em poucas linhas e o que vai alterar. Não altere nada do que já
existe fora disso.
```

## Depois de pronto, confira

1. Autorize a IA: o código aparece **uma vez**, e ao fechar a janela não dá para vê-lo de novo.
2. A sessão aparece na lista, com contagem regressiva.
3. "Parar esta IA" e "Parar a IA em tudo" funcionam e a lista atualiza.
4. Abra as ferramentas de desenvolvedor do navegador: o código **não** pode estar em Armazenamento Local, em Armazenamento de Sessão, em cookies nem no console.
5. Entre com um usuário professor: ele também consegue autorizar a IA.
