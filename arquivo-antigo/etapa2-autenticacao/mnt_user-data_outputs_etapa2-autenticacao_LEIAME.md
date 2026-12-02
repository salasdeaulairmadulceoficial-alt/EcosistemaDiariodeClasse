# Etapa 2 — Autenticação: papel, quem sou eu e step-up

Constrói no sistema atual as três peças de autenticação que o contrato v1 promete:

1. **Papel do master numa tabela protegida**, no lugar do e-mail fixo.
2. **`GET /auth/me`**: quem é o usuário, papel, titular e módulos.
3. **`POST /auth/step-up`**: confirmação de senha com token de 5 minutos e limite de 5 tentativas a cada 15 minutos.

Escrito a partir do `openapi-atual.yaml` e do contrato `openapi-v1`. **Nada foi executado contra o seu banco.** Os scripts SQL tiveram a sintaxe conferida e a lógica do token foi testada à parte. Os arquivos TypeScript de servidor são modelos.

## Arquivos

| Arquivo | O que faz | Risco |
|---|---|---|
| `00_diagnostico.sql` | Só lê. Mostra onde o e-mail do master está escrito em funções e políticas. | Nenhum |
| `01_tabela_papeis.sql` | Cria `user_roles`, `is_master()` e `auth_me()`, e cadastra o master. | Baixo, mas troque o e-mail antes |
| `02_step_up.sql` | Cria o controle de tentativas, acessível só pela chave de serviço. | Baixo |
| `03_token_step_up.ts` | Emite e valida o token de 5 minutos, sem dependências. | Baixo |
| `04_servidor_exemplo.ts` | Modelo de `getAuthMe`, `stepUp` e `exigirMaster`. | Depende do código do projeto |
| `99_desfazer.sql` | Remove tudo o que os passos 1 e 2 criaram. | — |

## Ordem

1. **Cópia de segurança**, e teste primeiro numa cópia do sistema.
2. **`00_diagnostico.sql`.** Guarde a lista de funções e políticas que têm o e-mail do master escrito.
3. **`01_tabela_papeis.sql`.** Troque `COLOQUE_AQUI_O_EMAIL_DO_MASTER` pelo e-mail do master antes de rodar.
4. **`02_step_up.sql`.**
5. **Variáveis de ambiente do servidor:** `STEP_UP_SECRET` (pelo menos 32 caracteres aleatórios, gere com `openssl rand -base64 48`) e a chave pública do backend para conferir a senha.
6. **Código do servidor:** copie `03` e adapte `04` ao padrão das funções que já existem.
7. **Trocar o e-mail pelo papel**, uma função ou política por vez, usando a lista do passo 2:
   `(auth.jwt() ->> 'email') = '...'` passa a ser `public.is_master()`.
8. **Telas:** trocar as caixas "Acesso/Autenticação Administrativa" por um pedido de senha que chama `stepUp`, e trocar a leitura direta de `acessos_delegados` por `getAuthMe`.

## Testes

**Contexto do usuário** (rode como cada tipo de usuário, trocando o UUID):

```sql
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
                  '{"sub":"UUID_DO_USUARIO","role":"authenticated"}', true);
SELECT public.is_master();
SELECT public.auth_me();
ROLLBACK;
```

- Master: `is_master()` dá `true` e `auth_me()` devolve papel `master` e módulos `["*"]`.
- Administrativo, professor e delegado: `is_master()` dá `false` e `auth_me()` devolve o papel e o titular certos.
- Comparar com a função que já existe: `SELECT public.titular_efetivo() = (public.auth_me()->>'titular_id')::uuid;` deve dar `true` para todos.

**Ninguém se promove a master** (o esperado é `permission denied`):

```sql
SET LOCAL ROLE authenticated;
INSERT INTO public.user_roles (user_id, papel) VALUES ('UUID_QUALQUER', 'master');
```

**Controle de tentativas fica só com o servidor** (o esperado é `permission denied for function`):

```sql
SET LOCAL ROLE authenticated;
SELECT public.step_up_bloqueado('UUID_DO_MASTER');
```

**Step-up, pelo app:**

- Senha certa devolve token com `expires_at` cinco minutos à frente.
- Cinco senhas erradas seguidas bloqueiam a sexta tentativa, mesmo com a senha certa, por 15 minutos.
- Token vencido, adulterado ou de outro usuário é recusado.
- Usuário que não é master não consegue gerar token.

## O que esta etapa não resolve

- **Step-up nas operações da Data API.** Destravar nota, folha e exclusões são feitas direto pelo navegador no banco. Só passam a exigir o token quando existir o gateway (etapa 3). Hoje o step-up já pode proteger as funções de servidor: backup e contas administrativas.
- **Módulos de `auth_me`.** Os nomes por papel são os do contrato; ajuste aos que a tela usa.
- **Delegados fora do contrato.** O papel `notas_presenca` aparece como `delegado`, como no v1.
- **E-mail fixo.** Ele continua valendo nas funções e políticas até você trocá-las pelo `is_master()` (passo 7). Enquanto isso, as duas formas convivem.
