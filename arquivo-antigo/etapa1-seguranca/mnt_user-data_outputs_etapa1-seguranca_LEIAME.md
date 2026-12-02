# Etapa 1 — Segurança no sistema atual

Corrige no sistema que roda hoje as três falhas apontadas na seção 7.5 da especificação.
Escrito a partir do `openapi-atual.yaml` e do padrão de permissões do PostgreSQL/Supabase.
**Nada aqui foi executado contra o seu banco.** Teste antes em uma cópia.

## O que cada arquivo faz

| Arquivo | O que faz | Risco |
|---|---|---|
| `00_diagnostico.sql` | Só lê. Lista as funções que o anônimo executa, as colunas e as permissões da senha. | Nenhum |
| `01_revogar_anonimo.sql` | Tira do anônimo a execução das 13 funções do banco. | Baixo |
| `01_desfazer.sql` | Devolve o estado anterior do passo 1. | — |
| `02_senha_professores.sql` | Parte A cria uma visão sem a coluna `senha`. Parte B (comentada) retira a leitura da coluna. | A parte B pode quebrar telas |
| `03_funcoes_de_backup.ts` | Modelo de código para exigir master e validar o caminho nas funções de backup. | Depende do código do projeto |

## Ordem

1. **Cópia de segurança.** Gere um backup completo antes de qualquer mudança.
2. **Diagnóstico.** Rode o `00_diagnostico.sql` e guarde o resultado. O primeiro bloco deve listar as 13 funções do inventário. Se aparecerem outras funções comuns, me avise.
3. **Teste numa cópia.** Aplique os passos num ambiente de teste primeiro.
4. **Passo 1.** Rode `01_revogar_anonimo.sql`. Se a conferência final falhar, a transação é desfeita sozinha.
5. **Passo 2, parte A.** Crie a visão. Depois ajuste o app para ler professores por `cad_professores_seguro`, ou listando as colunas, sem `senha`.
6. **Passo 2, parte B.** Só depois do ajuste, descomente e rode.
7. **Passo 3.** Aplique as checagens nas sete funções de backup, adaptando o modelo ao código real, e defina `MASTER_EMAIL` no ambiente.

## Testes depois de aplicar

**Anônimo deve ser barrado** (o esperado é `permission denied for function`):

```sql
SET ROLE anon;
SELECT public.estado_sequencia_turma('00000000-0000-0000-0000-000000000000');
RESET ROLE;
```

**Telas que precisam continuar funcionando:**

- Master: salvar sequência de uma turma, aplicar e desfazer reposição, enviar contrato, editar aceite.
- Professor: aceitar contrato e aceitar aulas.
- Administrativo: abrir a sequência de uma turma e salvar.
- Backup: com o master, criar, listar e baixar um backup. Com outro usuário logado, essas funções devem recusar.

Se uma tela falhar com erro `42501` sem o usuário estar logado, alguma chamada está sendo feita antes do login e precisa ser corrigida no app.

## Desfazer

- Passo 1: `01_desfazer.sql`.
- Passo 2, parte B: `GRANT SELECT ON public.cad_professores TO authenticated;`.
- Passo 3: reverter a mudança no código.

## O que esta etapa não resolve

- O step-up de 5 minutos do contrato v1 ainda não existe; é a etapa 2.
- O master continua identificado pelo e-mail fixo até a tabela de papéis (etapa 2).
- A senha continua gravada em texto na tabela, só deixa de ser legível por quem não deve. Parar de guardá-la é um passo posterior.
- Funções novas nascem executáveis por qualquer papel. Depois de criar, rode `REVOKE EXECUTE ... FROM PUBLIC, anon` e `GRANT ... TO authenticated`.
