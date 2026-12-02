# API do Sistema RPA — Diário de Classe

Endereço base (site publicado): `https://diariodeclasse2026.lovable.app/api/public/rpa/v1`

## Autenticação
Envie a chave em todas as chamadas:
```
Authorization: Bearer <RPA_API_KEY>
```
(ou o cabeçalho `X-API-Key: <RPA_API_KEY>`). Sem a chave ou com a chave errada a resposta é `401`.

## Rotas
| Método | Caminho | O que faz |
|---|---|---|
| GET | `/` | Lista as tabelas, colunas, colunas graváveis e se a exclusão é permitida |
| GET | `/{tabela}` | Lista registros (com filtros, paginação e ordenação) |
| POST | `/{tabela}` | Cria 1 registro (objeto) ou até 500 (lista) |
| GET | `/{tabela}/{id}` | Lê um registro |
| PATCH | `/{tabela}/{id}` | Altera os campos enviados |
| DELETE | `/{tabela}/{id}` | Exclui (quando permitido) |

### Parâmetros de listagem
- `select=id,nome,matricula` — colunas (padrão: todas as visíveis)
- `limit` (1–1000, padrão 100) e `offset` (padrão 0)
- `order=nome.asc,created_at.desc`
- Filtros: `coluna=valor` (igual) ou `coluna=operador.valor`, com operadores `eq, neq, gt, gte, lt, lte, like, ilike, in, is`.
  Exemplos: `data=gte.2026-11-01`, `status=in.(Ativo,Trancado)`, `bonus=is.null`, `nome=ilike.*maria*`

Resposta: `{ "dados": [...], "paginacao": { "limit": 100, "offset": 0, "total": 301 } }`

### Exemplos
```bash
# Estudantes de uma turma
curl -H "Authorization: Bearer $RPA_API_KEY" \
  "https://diariodeclasse2026.lovable.app/api/public/rpa/v1/students?turma_id=<uuid>&select=id,nome,matricula"

# Lançar nota
curl -X POST -H "Authorization: Bearer $RPA_API_KEY" -H "Content-Type: application/json" \
  -d '{"student_id":"<uuid>","disciplina_id":"<uuid>","numero_avaliacao":1,"nome_avaliacao":"AV1","valor":8.5,"peso":1}' \
  https://diariodeclasse2026.lovable.app/api/public/rpa/v1/notas

# Alterar presença
curl -X PATCH -H "Authorization: Bearer $RPA_API_KEY" -H "Content-Type: application/json" \
  -d '{"status":"presente"}' https://diariodeclasse2026.lovable.app/api/public/rpa/v1/presencas/<uuid>
```

## Tabelas
**Leitura e escrita:** students, turmas, disciplinas, cad_disciplinas, cad_professores, cronograma_mestre, notas, medias_alunos, presencas, diplomas, estagios_alunos, class_guest_enrollments, conteudo_programatico_aulas, feriados, periodos_letivos, padroes_disciplinas, tabela_valores_hora, valores_estagio, anotacoes, backlog_anotacoes, autorizacoes_escolares, contestacoes.

**Somente leitura:** contratos_professores, audit_trail, cascade_logs, logs_preditivos, reposicoes_cronograma, folha_fechamento, conteudo_programatico_docs.

## Proteções que valem mesmo com acesso total
- A senha dos professores nunca é lida nem gravada; as contas de acesso (logins) não ficam na API.
- `id`, `user_id`, `created_at` e `updated_at` são definidos pelo sistema; tudo é gravado na conta da escola.
- Campos calculados ou de aceite (valor da aula, aceite do professor, arquivo do diploma gerado) são só leitura.
- Notas travadas e aulas já pagas não podem ser alteradas nem excluídas (`409`).
- Estudantes, turmas, disciplinas, professores, diplomas e contestações não são excluídos (`405`) — altere o status.
- Toda inclusão, alteração e exclusão fica no histórico de auditoria como "Sistema RPA (API)".

## Erros
`{ "erro": { "codigo": "...", "mensagem": "..." } }` — 400 dado inválido, 401 chave, 404 não encontrado, 405 operação não permitida, 409 conflito/bloqueio, 422 regra do banco, 503 chave ainda não configurada.
