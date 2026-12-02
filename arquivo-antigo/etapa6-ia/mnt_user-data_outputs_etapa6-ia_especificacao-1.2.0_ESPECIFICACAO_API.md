# Especificação de API — Diário de Classe Irmã Dulce

**Versão do contrato:** 1.2.0 · **Base:** 1.1.0 · **Formato:** OpenAPI 3.1 + JSON Schema 2020-12

Esta versão é aditiva sobre a 1.1.0 (96 caminhos, 177 operações): acrescenta as **sessões da IA** (quatro operações novas, tag IA), a regra de minimização de dados para a IA e o catálogo de ferramentas de leitura. Nenhuma operação ou schema da 1.1.0 foi alterado. O contrato 1.2.0 tem 99 caminhos, 181 operações e 147 schemas.

## 0. Histórico de versões

| Versão | Data | Mudança |
|---|---|---|
| 1.0.0 | 09/11/2026 | Contrato-alvo para microsserviços: CRUD completo e comandos de domínio. |
| 1.1.0 | 12/11/2026 | Adiciona seção 7 (mensageria, rollback e saga, biometria vocal opcional). Seções 1 a 6 são as da 1.0.0, copiadas integralmente neste documento. Atualizações em 13/11/2026, ainda na 1.1.0 (aditivas): eventos compensatórios `docentes.contrato_cancelado` e `financeiro.folha_reaberta` no catálogo; nomes das filas; Redis para cache e limitação de taxa; níveis de operação da IA (7.4); correções de segurança (7.5); schemas de eventos em `schemas/eventos/`. |
| 1.1.0 (rev. 13/11/2026) | 13/11/2026 | Nível de IA em todas as 177 operações (`x-ia-nivel`, `x-ia-confirmacao`); todo `DELETE` exige step-up e confirmação humana (confirmação dupla); gerar, fechar e reabrir folha exigem step-up; mapa do sistema atual para o v1 (seção 10). |
| 1.2.0 | 11/2026 | Sessões da IA (`/ia/sessoes`, 4 operações de nível 0): a pessoa autoriza a IA a LER seus dados, com prazo e revogação imediata. Seção 7.6 nova. A IA só chama `GET` de nível 1 e nunca recebe campos pessoais. |

## 1. Arquitetura atual

O sistema atual é um monólito modular com banco compartilhado: o navegador faz quase todo o CRUD direto na Data API, e a segurança real está nas políticas RLS e nas funções `SECURITY DEFINER`.

```text
Navegador (React / TanStack Start)
  |-- Data API (REST sobre o banco)  /rest/v1/<tabela>, /rest/v1/rpc/<funcao>   -> RLS por linha
  |-- Server functions (TanStack)   /_serverFn/<id>   -> e-mail Gmail, IA, backup, contas
  |-- Auth                           /auth/v1/*        -> JWT (sub, email)
  '-- Storage                        /storage/v1/object/<bucket>/<titular>/...
Agendador (cron)  ->  /api/public/cron/backup   (segredo de serviço)
Banco: 30 tabelas em public, todas com RLS ativo; 23 funções; 3 buckets privados
```

Pontos-chave observados:

- **Monólito modular com banco compartilhado.** A maior parte do CRUD é feita pelo navegador direto na Data API; a segurança real está nas políticas RLS e nas funções `SECURITY DEFINER`.
- **Multitenancy por titular.** Toda tabela tem `user_id` (titular). Delegados (administrativo, professor, notas_presenca) acessam os dados do titular por `tem_acesso_delegado()` e `titular_efetivo()`.
- **Operações críticas já são transacionais no banco:** salvar sequência, ocorrências, faltas, reposições, aceites e finalização de envio de contrato.
- **Efeitos externos ficam em funções de servidor:** Gmail oficial da escola, IA, backup e gestão de logins.

## 2. Inventário dos endpoints existentes

### 2.1 Rotas de servidor (HTTP público)

| Método | Caminho | Autenticação | Função |
|---|---|---|---|
| GET, POST | `/api/public/cron/backup` | Bearer `LOVABLE_CRON_SECRET` (atual/anterior, SHA-256 + comparação em tempo constante) | Backup completo agendado |
| POST | `/lovable/email/transactional/preview` | Bearer `LOVABLE_API_KEY` (plataforma) | Pré-visualização de templates |

### 2.2 Funções de servidor (todas exigem JWT válido)

| Função | Método | Entrada validada (Zod) | Autorização efetiva hoje |
|---|---|---|---|
| `parseEnrollmentText` | POST | content: string 20–200 000 | Autenticado |
| `generateProgrammaticContent` | POST | pdfText, disciplinaNome, dataInicio, dataTermino, cargaHorariaDiaria? | Autenticado |
| `parseFichaMatriculaImage` | POST | images: 1–3 data URLs | Autenticado |
| `parseConteudoPorDisciplina` | POST | pdfText, padroes?[≤300] | Autenticado |
| `parseDiplomaDocument` | POST | text? \| images?[≤4] (um dos dois) | Autenticado |
| `createBackupNow` | POST | — | **Autenticado, sem checar papel** ⚠ |
| `listBackups` | GET | — | **Autenticado, sem checar papel** ⚠ |
| `getBackupDownloadUrl` | POST | path: string | **Autenticado, sem checar papel; qualquer caminho** ⚠ |
| `getBackupSchedule` | GET | — | Autenticado |
| `setBackupSchedule` | POST | active: boolean | **Autenticado, sem checar papel** ⚠ |
| `setBackupScheduleTime` | POST | hourUtc 0–23, minute 0–59 | **Autenticado, sem checar papel** ⚠ |
| `restoreBackupNow` | POST | path: string | **Autenticado, sem checar papel** ⚠ |
| `listarContasAdministrativas` | GET | — | Master |
| `criarContaAdministrativa` | POST | nome 2–120, email, senha 8–72 | Master |
| `removerContaAdministrativa` | POST | id: uuid | Master |
| `gerarLoginsProfessores` | POST | — | Master |
| `enviarAcessoProfessor` | POST | professorId, siteUrl (origem oficial) | Master |
| `enviarContratoProfessor` | POST | disciplinaId, previa=false, conferencia? | Master ou administrativo |
| `sendStudentEmail` | POST | studentId | Autenticado; leitura via RLS do chamador |
| `sendPedagogicalReports` | POST | turmaIds[≥1] | Autenticado; leitura via RLS do chamador |
| `enviarInformativo` | POST | studentId, teste | Autenticado; leitura via RLS do chamador |
| `enviarInformativoLote` | POST | turmaId, teste | Autenticado; leitura via RLS do chamador |
| `sendDiplomaSolicitationEmail` | POST | diplomaId | Autenticado; leitura via RLS do chamador |

### 2.3 Funções do banco expostas como RPC (`POST /rest/v1/rpc/<nome>`)

| Função | Argumentos | Retorno | Quem pode (checagem interna) | EXECUTE p/ anônimo |
|---|---|---|---|---|
| `salvar_sequencia_atomica` | `_turma, _inicio, _turno, _itens` | jsonb | titular efetivo | sim ⚠ |
| `estado_sequencia_turma` | `_turma` | jsonb | titular efetivo | sim ⚠ |
| `registrar_falta_turma` | `_turma_id, _data, _disciplina_id, _status, _observacoes, _motivo` | uuid | master | não |
| `incluir_excecao_master` | `_id, _status, _observacoes, _motivo` | void | master | não |
| `editar_excecao_master` | `_id, _status, _observacoes, _motivo` | void | master | não |
| `excluir_excecao_master` | `_id, _motivo` | void | master | não |
| `aplicar_reposicao_cronograma` | `_aula, _dias, _turno, _itens_antes, _itens_depois` | jsonb | master | sim ⚠ |
| `desfazer_reposicao_cronograma` | `_reposicao, _motivo` | jsonb | master | sim ⚠ |
| `aceitar_contrato_professor` | `_contrato` | void | professor do contrato | sim ⚠ |
| `aceitar_aulas_professor` | `_ids uuid[]` | void | professor das aulas | sim ⚠ |
| `editar_aceite_master` | `_tipo, _id, _aceito, _motivo` | void | master | sim ⚠ |
| `finalizar_envio_contrato` | `_id, _status, _erro, _mensagem` | void | titular efetivo | sim ⚠ |
| `master_pode_editar_aceite / professor_pode_aceitar` | `_owner[, _prof]` | boolean | qualquer autenticado | sim |
| `contrato_grupo_turno / estado_itens / normalizar_disciplina_valor` | — | — | função pura (sem checagem) | sim ⚠ |
| `titular_efetivo / tem_acesso_delegado` | — / `_titular, _papel` | uuid / boolean | autenticado | não |
| `backup_schedule_status / set_backup_schedule / set_backup_schedule_time` | — / `_active` / `_hour_utc, _minute` | jsonb | somente servidor | não |

### 2.4 Data API por tabela — permissões reais (RLS)

Legenda: C=criar, R=ler, U=alterar, D=excluir. **Titular** = dono dos dados (conta master). **Adm** = papel administrativo. **Deleg** = professor e notas_presenca. **Prof.** = somente linhas do próprio professor.

| Tabela | Titular | Adm | Deleg | Prof. (próprio) |
|---|---|---|---|---|
| `turmas` | CRUD | R | R | — |
| `students` | CRUD | CRUD | R | — |
| `class_guest_enrollments` | CRUD | CRUD | — | — |
| `estagios_alunos` | CRUD | CRUD | — | — |
| `autorizacoes_escolares` | CRUD | R | — | — |
| `disciplinas` | CRUD | CRU | R | — |
| `cad_disciplinas` | CRUD | R | R | — |
| `padroes_disciplinas` | CRUD | R | — | — |
| `feriados` | CRUD | R | R | — |
| `periodos_letivos` | CRUD | R | — | — |
| `cronograma_mestre` | CRUD | R | R | R |
| `cascade_logs` | CRD | — | — | — |
| `reposicoes_cronograma` | R | — | — | — |
| `presencas` | CRUD | R | CRU | — |
| `notas` | CRUD | CRUD | CRU | — |
| `medias_alunos` | CRUD | CRUD | CRU | — |
| `conteudo_programatico_aulas` | CRUD | R | R | — |
| `conteudo_programatico_docs` | CRD | — | — | — |
| `cad_professores` | CRUD | CRUD | R ⚠ inclui `senha` | — |
| `contratos_professores` | CRUD | CR | — | R |
| `tabela_valores_hora` | CRUD | R | — | — |
| `valores_estagio` | CRUD | — | — | — |
| `folha_fechamento` | CRU | — | — | — |
| `contestacoes` | CRU | — | — | — |
| `logs_preditivos` | CR | — | — | — |
| `diplomas` | CRUD | CRUD | — | — |
| `anotacoes` | CRUD | — | — | — |
| `backlog_anotacoes` | CRUD | — | — | — |
| `audit_trail` | CR | C | — | — |
| `acessos_delegados` | R | R (próprio) | R (próprio) | — |

### 2.5 Storage (buckets privados)

| Bucket | Regra de acesso | Limite |
|---|---|---|
| `conteudo-programatico` | 1º segmento do caminho = id do usuário (somente o titular) | — |
| `diplomas` | 1º segmento = titular efetivo (titular e administrativo) | 20 MB |
| `backups` | Sem políticas: só o servidor acessa | 200 MB |

## 3. Arquitetura-alvo de microsserviços

Cada serviço é dono exclusivo das suas tabelas (escrita), expõe a API v1 e publica eventos. Leituras entre serviços usam a API ou projeções alimentadas por eventos, nunca acesso direto à tabela de outro serviço.

| Serviço | Tag OpenAPI | Tabelas de que é dono |
|---|---|---|
| `svc-identidade` | Identidade e Acesso | acessos_delegados, (alvo) user_roles; login de professores e contas administrativas |
| `svc-academico` | Acadêmico | turmas, students, class_guest_enrollments, estagios_alunos, autorizacoes_escolares |
| `svc-cronograma` | Cronograma | disciplinas, cad_disciplinas, padroes_disciplinas, feriados, periodos_letivos, cronograma_mestre, cascade_logs, reposicoes_cronograma |
| `svc-avaliacao` | Avaliação e Frequência | notas, medias_alunos, presencas |
| `svc-conteudo` | Conteúdo Programático | conteudo_programatico_aulas, conteudo_programatico_docs (+ bucket) |
| `svc-docentes` | Docentes e Contratos | cad_professores, contratos_professores |
| `svc-financeiro` | Financeiro | tabela_valores_hora, valores_estagio, folha_fechamento, contestacoes, logs_preditivos |
| `svc-diplomas` | Diplomas | diplomas (+ bucket diplomas) |
| `svc-acompanhamento` | Acompanhamento | anotacoes, backlog_anotacoes |
| `svc-comunicacao` | Comunicação | sem tabelas próprias; consome leituras e envia pelo Gmail oficial |
| `svc-importacao` | Importação (IA) | sem estado; apenas extração |
| `svc-plataforma` | Plataforma / Relatórios | audit_trail, backups (bucket), agendamentos |

### 3.1 Eventos de domínio (contrato assíncrono)

Envelope comum: `{ id: uuid, type: string, occurred_at: date-time, tenant_id: uuid, actor_id: uuid, data: {...}, version: 1 }`. Entrega pelo menos uma vez; consumidores devem ser idempotentes pelo `id`.

| Evento | Emissor | Consumidores | `data` |
|---|---|---|---|
| `cronograma.sequencia_salva` | cronograma | docentes, financeiro | turma_id, disciplinas[{id, nome, turno, inicio, termino, professor_id, carga}] |
| `cronograma.ocorrencia_registrada` | cronograma | financeiro, docentes | aula_id, turma_id, disciplina_id, status, status_anterior, motivo |
| `cronograma.ocorrencia_removida` | cronograma | financeiro | aula_id, status_restaurado |
| `cronograma.reposicao_aplicada / _desfeita` | cronograma | docentes, comunicacao | reposicao_id, disciplina_id, nova_data_termino |
| `docentes.contrato_invalidado` | docentes | comunicacao | contrato_id, disciplina_id, motivo (turno, valor, conteúdo, professor, datas, carga) |
| `docentes.contrato_enviado / _aceito` | docentes | cronograma, financeiro | contrato_id, professor_id, disciplina_id, aceite_em |
| `avaliacao.nota_lancada` | avaliacao | comunicacao, diplomas | student_id, disciplina_id, numero_avaliacao, valor |
| `avaliacao.media_recalculada` | avaliacao | comunicacao, diplomas | student_id, disciplina_id, media_final, situacao |
| `avaliacao.chamada_salva` | avaliacao | relatorios | disciplina_id, data, presentes, ausentes |
| `diplomas.status_alterado` | diplomas | comunicacao | diploma_id, de, para |
| `financeiro.folha_fechada` | financeiro | cronograma | mes_referencia |
| `docentes.contrato_cancelado` | docentes | cronograma, financeiro, comunicacao | contrato_id, professor_id, disciplina_id, motivo, cancelado_em |
| `financeiro.folha_reaberta` | financeiro | cronograma | mes_referencia, motivo, reaberta_em |
| `plataforma.backup_concluido` | plataforma | — | path, tamanho, origem |

Os eventos `docentes.contrato_cancelado` e `financeiro.folha_reaberta` são compensatórios (ver seção 7.3). `financeiro.folha_reaberta` só é emitido após `X-Step-Up-Token` válido e deixa registro na trilha de auditoria; `motivo` é obrigatório nos dois. Os schemas de todos os eventos estão em `schemas/eventos/`.

## 4. Convenções do contrato v1

| Tema | Regra |
|---|---|
| Transporte | HTTPS/TLS 1.2+, JSON UTF-8. `Content-Type: application/json`; PATCH usa `application/merge-patch+json` (RFC 7396). |
| Versão | Prefixo `/v1`. Mudanças incompatíveis geram `/v2`; campos novos opcionais não quebram compatibilidade. Clientes devem ignorar campos desconhecidos na resposta; o servidor **rejeita** campos desconhecidos na requisição (`additionalProperties: false`). |
| Identificadores | UUID v4 em `id`. `user_id` (tenant) é sempre somente-leitura e definido pelo servidor. |
| Datas | `date` = `YYYY-MM-DD` no calendário da escola (America/Bahia); `date-time` em UTC ISO 8601. Horários de aula `HH:MM[:SS]`. |
| Paginação | `limit` (1–200, padrão 50) + `cursor` opaco; resposta `{ data: [], page: { limit, nextCursor, total? } }`. `count=exact` inclui o total. |
| Ordenação e filtros | `sort=campo,-campo`; filtros por igualdade com o nome da coluna; intervalos com `de`/`ate`; busca textual `q` (≥ 2 caracteres). |
| Concorrência | GET devolve `ETag`; PATCH/DELETE exigem `If-Match` (412 em divergência). |
| Idempotência | `Idempotency-Key` (UUID) obrigatório em comandos com efeito externo: e-mails, envio de contrato, criação de contas, backup e restauração. Mesma chave em 24 h devolve a mesma resposta. |
| Erros | RFC 9457 `application/problem+json` com `code` estável (`NOTA_TRAVADA`, `FOLHA_FECHADA`, `CRONOGRAMA_MUDOU`, `CONFERENCIA_DESATUALIZADA`, `PROFESSOR_SEM_LOGIN`, `VALOR_HORA_AUSENTE`...). |
| Códigos HTTP | 200, 201 (+ `Location`), 204, 302; 400 schema, 401 token, 403 papel/tenant, 404 inexistente ou invisível, 409 conflito de estado/unicidade, 412 ETag, 422 regra de domínio, 423 travado, 429 limite, 502 provedor externo. |
| Limites de taxa | Padrão 300 req/min por usuário; IA 20 req/min; e-mails 10 lotes/h; step-up 5 tentativas/15 min. Cabeçalhos `RateLimit-*` e `Retry-After`. |
| Rastreabilidade | `X-Request-Id` aceito e devolvido; repassado entre serviços e gravado na auditoria. |

## 5. Autenticação e autorização

**Autenticação:** `Authorization: Bearer <JWT>` emitido pelo provedor de autenticação. O gateway valida assinatura (JWKS), `exp`, `aud=authenticated` e repassa `sub`, `email` e `X-Request-Id` aos serviços. Chamadas internas usam `serviceAuth` (segredo rotacionável, comparação em tempo constante). Nenhum serviço confia em `user_id` vindo do corpo.

**Papéis** (resolvidos por `GET /auth/me`):

| Papel | Abrev. | Escopo |
|---|---|---|
| master | M | Titular da escola, acesso irrestrito ao próprio tenant. Hoje identificado pelo e-mail fixo; alvo: papel `master` numa tabela de papéis protegida. |
| administrativo | A | Atua sobre os dados do titular. Módulos: Notas, Professores, Estudantes, Disciplinas e Contratos, Envio de E-mails, Diplomas, Visualizar Cronograma. |
| professor | P | Lê/grava notas e presença das próprias turmas/disciplinas; registra chamada só na data/horário da aula; aceita os próprios contratos e aulas; **não** registra falta de aula. |
| delegado (notas_presenca) | D | Legado: mesmos direitos de dados do professor, sem aceite. |
| service | S | Rotinas internas (cron, workers). |

**Reautenticação (step-up):** operações sensíveis exigem `X-Step-Up-Token` obtido em `POST /auth/step-up` (validade 5 min): destravar nota, restaurar/baixar/criar backup, folha de pagamento (gerar, fechar e reabrir) e todo `DELETE`. Substitui as caixas "Acesso/Autenticação Administrativa".

**Escopo por linha:** todo serviço aplica `tenant = titular_efetivo(sub)`; para P/D, filtra adicionalmente pelas turmas/disciplinas atribuídas. Recurso fora do escopo retorna 404 (não revela existência).

### 5.1 Matriz de permissões do contrato v1 (recursos CRUD)

| Recurso | Serviço | M | A | P | D | Exclusão |
|---|---|---|---|---|---|---|
| `/turmas` (Turma) | Acadêmico | CRUD | R | R | R | física |
| `/estudantes` (Estudante) | Acadêmico | CRUD | CRUD | R | R | física |
| `/matriculas-visitantes` (Matrícula visitante, disciplina em outra turma) | Acadêmico | CRUD | CRUD | — | — | física |
| `/estagios-alunos` (Estágio do aluno) | Acadêmico | CRUD | CRUD | — | — | física |
| `/autorizacoes-escolares` (Signatário escolar, diretora/secretária) | Acadêmico | CRUD | R | — | — | física |
| `/disciplinas` (Disciplina da turma, item de sequência) | Cronograma | CRUD | CRU | R | R | arquivamento |
| `/catalogo-disciplinas` (Disciplina do catálogo) | Cronograma | CRUD | R | R | R | física |
| `/padroes-disciplinas` (Padrão de carga por disciplina/turno) | Cronograma | CRUD | R | — | — | física |
| `/feriados` (Feriado) | Cronograma | CRUD | R | R | R | física |
| `/periodos-letivos` (Período letivo) | Cronograma | CRUD | R | — | — | física |
| `/aulas` (Aula do cronograma mestre) | Cronograma | CRUD | R | R | R | física |
| `/cascatas-feriado` (Registro de realocação por feriado) | Cronograma | CRD | — | — | — | física |
| `/presencas` (Registro de presença) | Avaliação e Frequência | CRUD | R | CRU | CRU | física |
| `/notas` (Nota de avaliação) | Avaliação e Frequência | CRUD | CRUD | CRU | CRU | física |
| `/medias` (Média do aluno na disciplina) | Avaliação e Frequência | CRUD | CRUD | CRU | CRU | física |
| `/planos-aula` (Plano de aula, conteúdo programático dia a dia) | Conteúdo Programático | CRUD | R | R | R | física |
| `/documentos-conteudo` (Documento de conteúdo programático) | Conteúdo Programático | CRD | — | — | — | física |
| `/professores` (Professor) | Docentes e Contratos | CRUD | CRUD | R | R | física |
| `/valores-hora` (Valor hora/aula) | Financeiro | CRUD | R | — | — | física |
| `/valores-estagio` (Valor de estágio por unidade) | Financeiro | CRUD | — | — | — | física |
| `/folhas` (Fechamento de folha mensal) | Financeiro | CRU | — | — | — | não permitida |
| `/contestacoes` (Contestação de pagamento) | Financeiro | CRU | — | — | — | não permitida |
| `/logs-preditivos` (Log de impacto financeiro) | Financeiro | CR | — | — | — | não permitida |
| `/diplomas` (Processo de emissão de diploma) | Diplomas | CRUD | CRUD | — | — | física |
| `/anotacoes` (Anotação pedagógica) | Acompanhamento | CRUD | — | — | — | física |
| `/backlog` (Item de backlog de acompanhamento) | Acompanhamento | CRUD | — | — | — | física |
| `/contratos` (Contrato de professor, versão enviada) | Docentes e Contratos | R | R | R | — | não permitida |
| `/reposicoes` (Reposição aplicada ao cronograma) | Cronograma | R | — | — | — | não permitida |
| `/auditoria` (Trilha de auditoria) | Plataforma | R | — | — | — | não permitida |

Projeções reduzidas: para P e D, `/estudantes` omite `cpf`, `rg`, `titulo_eleitoral`, `endereco`; `/professores` omite `cpf`, `rg`, `endereco`, `data_nascimento`. O campo legado `senha` de professores não existe no contrato.

## 6. Catálogo de operações v1

Cada recurso CRUD segue o mesmo padrão: `GET /x` (lista paginada), `POST /x` (201), `GET /x/{id}`, `PATCH /x/{id}` (If-Match), `DELETE /x/{id}` (If-Match, 204). Os schemas de payload são `X`, `XCreate` e `XUpdate`. O catálogo tem 99 caminhos e 181 operações, organizados por serviço. A coluna **IA** mostra o nível da operação para a IA (seção 7.4): 0 fora do alcance, 1 leitura, 2 confirmação humana, 3 step-up. `POST /auth/biometria-vocal` é opcional (seção 7.1); as quatro operações da tag IA são novas na 1.2.0 (seção 7.6).

### Acadêmico

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/autorizacoes-escolares` | M, A | 1 | Listar — Signatário escolar (diretora/secretária) |
| POST | `/autorizacoes-escolares` | M | 2 | Criar — Signatário escolar (diretora/secretária) |
| GET | `/autorizacoes-escolares/{id}` | M, A | 1 | Obter — Signatário escolar (diretora/secretária) |
| PATCH | `/autorizacoes-escolares/{id}` | M | 2 | Atualizar parcialmente — Signatário escolar (diretora/secretária) |
| DELETE | `/autorizacoes-escolares/{id}` | M | 3 | Excluir — Signatário escolar (diretora/secretária) |
| GET | `/estagios-alunos` | M, A | 1 | Listar — Estágio do aluno |
| POST | `/estagios-alunos` | M, A | 2 | Criar — Estágio do aluno |
| GET | `/estagios-alunos/{id}` | M, A | 1 | Obter — Estágio do aluno |
| PATCH | `/estagios-alunos/{id}` | M, A | 2 | Atualizar parcialmente — Estágio do aluno |
| DELETE | `/estagios-alunos/{id}` | M, A | 3 | Excluir — Estágio do aluno |
| GET | `/estudantes` | M, A, P, D | 1 | Listar — Estudante |
| POST | `/estudantes` | M, A | 2 | Criar — Estudante |
| GET | `/estudantes/{id}` | M, A, P, D | 1 | Obter — Estudante |
| PATCH | `/estudantes/{id}` | M, A | 2 | Atualizar parcialmente — Estudante |
| DELETE | `/estudantes/{id}` | M, A | 3 | Excluir — Estudante |
| GET | `/matriculas-visitantes` | M, A | 1 | Listar — Matrícula visitante (disciplina em outra turma) |
| POST | `/matriculas-visitantes` | M, A | 2 | Criar — Matrícula visitante (disciplina em outra turma) |
| GET | `/matriculas-visitantes/{id}` | M, A | 1 | Obter — Matrícula visitante (disciplina em outra turma) |
| PATCH | `/matriculas-visitantes/{id}` | M, A | 2 | Atualizar parcialmente — Matrícula visitante (disciplina em outra turma) |
| DELETE | `/matriculas-visitantes/{id}` | M, A | 3 | Excluir — Matrícula visitante (disciplina em outra turma) |
| GET | `/turmas` | M, A, P, D | 1 | Listar — Turma |
| POST | `/turmas` | M | 2 | Criar — Turma |
| GET | `/turmas/{id}` | M, A, P, D | 1 | Obter — Turma |
| PATCH | `/turmas/{id}` | M | 2 | Atualizar parcialmente — Turma |
| DELETE | `/turmas/{id}` | M | 3 | Excluir — Turma |

### Acompanhamento

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/anotacoes` | M | 1 | Listar — Anotação pedagógica |
| POST | `/anotacoes` | M | 2 | Criar — Anotação pedagógica |
| GET | `/anotacoes/{id}` | M | 1 | Obter — Anotação pedagógica |
| PATCH | `/anotacoes/{id}` | M | 2 | Atualizar parcialmente — Anotação pedagógica |
| DELETE | `/anotacoes/{id}` | M | 3 | Excluir — Anotação pedagógica |
| GET | `/backlog` | M | 1 | Listar — Item de backlog de acompanhamento |
| POST | `/backlog` | M | 2 | Criar — Item de backlog de acompanhamento |
| GET | `/backlog/{id}` | M | 1 | Obter — Item de backlog de acompanhamento |
| PATCH | `/backlog/{id}` | M | 2 | Atualizar parcialmente — Item de backlog de acompanhamento |
| DELETE | `/backlog/{id}` | M | 3 | Excluir — Item de backlog de acompanhamento |

### Avaliação e Frequência

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/medias` | M, A, P, D | 1 | Listar — Média do aluno na disciplina |
| POST | `/medias` | M, A, P, D | 2 | Criar — Média do aluno na disciplina |
| GET | `/medias/{id}` | M, A, P, D | 1 | Obter — Média do aluno na disciplina |
| PATCH | `/medias/{id}` | M, A, P, D | 2 | Atualizar parcialmente — Média do aluno na disciplina |
| DELETE | `/medias/{id}` | M, A | 3 | Excluir — Média do aluno na disciplina |
| GET | `/notas` | M, A, P, D | 1 | Listar — Nota de avaliação |
| POST | `/notas` | M, A, P, D | 2 | Criar — Nota de avaliação |
| PUT | `/notas/lote` | M, A, P, D | 2 | Lançar notas (upsert em lote) |
| GET | `/notas/{id}` | M, A, P, D | 1 | Obter — Nota de avaliação |
| PATCH | `/notas/{id}` | M, A, P, D | 2 | Atualizar parcialmente — Nota de avaliação |
| DELETE | `/notas/{id}` | M, A | 3 | Excluir — Nota de avaliação |
| POST | `/notas/{id}/destravar` | M | 3 | Destravar nota |
| GET | `/presencas` | M, A, P, D | 1 | Listar — Registro de presença |
| POST | `/presencas` | M, P, D | 2 | Criar — Registro de presença |
| PUT | `/presencas/lote` | M, P, D | 2 | Salvar chamada (upsert em lote) |
| GET | `/presencas/{id}` | M, A, P, D | 1 | Obter — Registro de presença |
| PATCH | `/presencas/{id}` | M, P, D | 2 | Atualizar parcialmente — Registro de presença |
| DELETE | `/presencas/{id}` | M | 3 | Excluir — Registro de presença |

### Comunicação

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| POST | `/emails/evolucao-pedagogica/estudantes/{id}` | M, A | 2 | Enviar 'Evolução Pedagógica' a um estudante |
| POST | `/emails/evolucao-pedagogica/lote` | M, A | 2 | Enviar 'Evolução Pedagógica' por turmas |
| GET | `/informativos/estudantes/{id}.pdf` | M, A | 1 | Baixar Informativo de Notas (PDF) |
| POST | `/informativos/estudantes/{id}/envio` | M, A | 2 | Enviar Informativo de Notas |
| POST | `/informativos/lote` | M, A | 2 | Enviar Informativo de Notas por turma |

### Conteúdo Programático

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/documentos-conteudo` | M | 1 | Listar — Documento de conteúdo programático |
| POST | `/documentos-conteudo` | M | 2 | Criar — Documento de conteúdo programático |
| GET | `/documentos-conteudo/{id}` | M | 1 | Obter — Documento de conteúdo programático |
| DELETE | `/documentos-conteudo/{id}` | M | 3 | Excluir — Documento de conteúdo programático |
| GET | `/planos-aula` | M, A, P, D | 1 | Listar — Plano de aula (conteúdo programático dia a dia) |
| POST | `/planos-aula` | M | 2 | Criar — Plano de aula (conteúdo programático dia a dia) |
| GET | `/planos-aula/{id}` | M, A, P, D | 1 | Obter — Plano de aula (conteúdo programático dia a dia) |
| PATCH | `/planos-aula/{id}` | M | 2 | Atualizar parcialmente — Plano de aula (conteúdo programático dia a dia) |
| DELETE | `/planos-aula/{id}` | M | 3 | Excluir — Plano de aula (conteúdo programático dia a dia) |

### Cronograma

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/aulas` | M, A, P, D | 1 | Listar — Aula do cronograma mestre |
| POST | `/aulas` | M | 2 | Criar — Aula do cronograma mestre |
| GET | `/aulas/{id}` | M, A, P, D | 1 | Obter — Aula do cronograma mestre |
| PATCH | `/aulas/{id}` | M | 2 | Atualizar parcialmente — Aula do cronograma mestre |
| DELETE | `/aulas/{id}` | M | 3 | Excluir — Aula do cronograma mestre |
| POST | `/aulas/{id}/ocorrencia` | M | 2 | Incluir ocorrência na aula |
| PATCH | `/aulas/{id}/ocorrencia` | M | 2 | Editar ocorrência |
| DELETE | `/aulas/{id}/ocorrencia` | M | 3 | Excluir ocorrência |
| GET | `/cascatas-feriado` | M | 1 | Listar — Registro de realocação por feriado |
| POST | `/cascatas-feriado` | M | 2 | Criar — Registro de realocação por feriado |
| GET | `/cascatas-feriado/{id}` | M | 1 | Obter — Registro de realocação por feriado |
| DELETE | `/cascatas-feriado/{id}` | M | 3 | Excluir — Registro de realocação por feriado |
| GET | `/catalogo-disciplinas` | M, A, P, D | 1 | Listar — Disciplina do catálogo |
| POST | `/catalogo-disciplinas` | M | 2 | Criar — Disciplina do catálogo |
| GET | `/catalogo-disciplinas/{id}` | M, A, P, D | 1 | Obter — Disciplina do catálogo |
| PATCH | `/catalogo-disciplinas/{id}` | M | 2 | Atualizar parcialmente — Disciplina do catálogo |
| DELETE | `/catalogo-disciplinas/{id}` | M | 3 | Excluir — Disciplina do catálogo |
| GET | `/disciplinas` | M, A, P, D | 1 | Listar — Disciplina da turma (item de sequência) |
| POST | `/disciplinas` | M, A | 2 | Criar — Disciplina da turma (item de sequência) |
| GET | `/disciplinas/{id}` | M, A, P, D | 1 | Obter — Disciplina da turma (item de sequência) |
| PATCH | `/disciplinas/{id}` | M, A | 2 | Atualizar parcialmente — Disciplina da turma (item de sequência) |
| DELETE | `/disciplinas/{id}` | M | 3 | Arquivar — Disciplina da turma (item de sequência) |
| GET | `/feriados` | M, A, P, D | 1 | Listar — Feriado |
| POST | `/feriados` | M | 2 | Criar — Feriado |
| GET | `/feriados/{id}` | M, A, P, D | 1 | Obter — Feriado |
| PATCH | `/feriados/{id}` | M | 2 | Atualizar parcialmente — Feriado |
| DELETE | `/feriados/{id}` | M | 3 | Excluir — Feriado |
| GET | `/padroes-disciplinas` | M, A | 1 | Listar — Padrão de carga por disciplina/turno |
| POST | `/padroes-disciplinas` | M | 2 | Criar — Padrão de carga por disciplina/turno |
| GET | `/padroes-disciplinas/{id}` | M, A | 1 | Obter — Padrão de carga por disciplina/turno |
| PATCH | `/padroes-disciplinas/{id}` | M | 2 | Atualizar parcialmente — Padrão de carga por disciplina/turno |
| DELETE | `/padroes-disciplinas/{id}` | M | 3 | Excluir — Padrão de carga por disciplina/turno |
| GET | `/periodos-letivos` | M, A | 1 | Listar — Período letivo |
| POST | `/periodos-letivos` | M | 2 | Criar — Período letivo |
| GET | `/periodos-letivos/{id}` | M, A | 1 | Obter — Período letivo |
| PATCH | `/periodos-letivos/{id}` | M | 2 | Atualizar parcialmente — Período letivo |
| DELETE | `/periodos-letivos/{id}` | M | 3 | Excluir — Período letivo |
| GET | `/reposicoes` | M | 1 | Listar — Reposição aplicada ao cronograma |
| POST | `/reposicoes` | M | 2 | Aplicar reposição |
| POST | `/reposicoes/previa` | M | 1 | Prévia de reposição |
| GET | `/reposicoes/{id}` | M | 1 | Obter — Reposição aplicada ao cronograma |
| POST | `/reposicoes/{id}/desfazer` | M | 2 | Desfazer reposição |
| POST | `/turmas/{id}/faltas` | M | 2 | Registrar falta de aula da turma |
| GET | `/turmas/{id}/sequencia` | M, A | 1 | Estado da sequência de disciplinas |
| PUT | `/turmas/{id}/sequencia` | M, A | 2 | Salvar sequência (transação atômica) |

### Diplomas

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/diplomas` | M, A | 1 | Listar — Processo de emissão de diploma |
| POST | `/diplomas` | M, A | 2 | Criar — Processo de emissão de diploma |
| GET | `/diplomas/{id}` | M, A | 1 | Obter — Processo de emissão de diploma |
| PATCH | `/diplomas/{id}` | M, A | 2 | Atualizar parcialmente — Processo de emissão de diploma |
| DELETE | `/diplomas/{id}` | M, A | 3 | Excluir — Processo de emissão de diploma |
| GET | `/diplomas/{id}/documento` | M, A | 1 | Baixar diploma DOCX |
| POST | `/diplomas/{id}/documento` | M, A | 2 | Gerar diploma DOCX |
| POST | `/diplomas/{id}/solicitacao-documentos` | M, A | 2 | Enviar solicitação de documentos do diploma |

### Docentes e Contratos

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| PATCH | `/aceites/{tipo}/{id}` | M | 2 | Editar aceite (master) |
| POST | `/aulas/aceite` | P | 0 | Aceitar aulas (professor) |
| GET | `/contratos` | M, A, P | 1 | Listar — Contrato de professor (versão enviada) |
| POST | `/contratos` | M, A | 2 | Enviar contrato para aceite |
| POST | `/contratos/previa` | M, A | 1 | Prévia do contrato e plano de aulas |
| GET | `/contratos/{id}` | M, A, P | 1 | Obter — Contrato de professor (versão enviada) |
| POST | `/contratos/{id}/aceite` | P | 0 | Aceitar contrato (professor) |
| GET | `/professores` | M, A, P, D | 1 | Listar — Professor |
| POST | `/professores` | M, A | 2 | Criar — Professor |
| GET | `/professores/{id}` | M, A, P, D | 1 | Obter — Professor |
| PATCH | `/professores/{id}` | M, A | 2 | Atualizar parcialmente — Professor |
| DELETE | `/professores/{id}` | M, A | 3 | Excluir — Professor |

### Financeiro

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/contestacoes` | M | 1 | Listar — Contestação de pagamento |
| POST | `/contestacoes` | M | 2 | Criar — Contestação de pagamento |
| GET | `/contestacoes/{id}` | M | 1 | Obter — Contestação de pagamento |
| PATCH | `/contestacoes/{id}` | M | 2 | Atualizar parcialmente — Contestação de pagamento |
| GET | `/folhas` | M | 1 | Listar — Fechamento de folha mensal |
| POST | `/folhas` | M | 3 | Criar — Fechamento de folha mensal |
| GET | `/folhas/{id}` | M | 1 | Obter — Fechamento de folha mensal |
| PATCH | `/folhas/{id}` | M | 3 | Atualizar parcialmente — Fechamento de folha mensal |
| GET | `/logs-preditivos` | M | 1 | Listar — Log de impacto financeiro |
| POST | `/logs-preditivos` | M | 2 | Criar — Log de impacto financeiro |
| GET | `/logs-preditivos/{id}` | M | 1 | Obter — Log de impacto financeiro |
| GET | `/valores-estagio` | M | 1 | Listar — Valor de estágio por unidade |
| POST | `/valores-estagio` | M | 2 | Criar — Valor de estágio por unidade |
| GET | `/valores-estagio/{id}` | M | 1 | Obter — Valor de estágio por unidade |
| PATCH | `/valores-estagio/{id}` | M | 2 | Atualizar parcialmente — Valor de estágio por unidade |
| DELETE | `/valores-estagio/{id}` | M | 3 | Excluir — Valor de estágio por unidade |
| GET | `/valores-hora` | M, A | 1 | Listar — Valor hora/aula |
| POST | `/valores-hora` | M | 2 | Criar — Valor hora/aula |
| GET | `/valores-hora/{id}` | M, A | 1 | Obter — Valor hora/aula |
| PATCH | `/valores-hora/{id}` | M | 2 | Atualizar parcialmente — Valor hora/aula |
| DELETE | `/valores-hora/{id}` | M | 3 | Excluir — Valor hora/aula |

### IA

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/ia/sessoes` | M, A, P, D | 0 | Listar as minhas sessões da IA |
| POST | `/ia/sessoes` | M, A, P, D | 0 | Autorizar a IA (criar sessão) |
| POST | `/ia/sessoes/revogar-todas` | M, A, P, D | 0 | Parar a IA em tudo (revogar todas as minhas sessões) |
| POST | `/ia/sessoes/{id}/revogar` | M, A, P, D | 0 | Parar a IA (revogar uma sessão) |

### Identidade e Acesso

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| POST | `/auth/biometria-vocal` | M | 0 | Validar biometria vocal (opcional) |
| GET | `/auth/me` | M, A, P, D | 1 | Contexto do usuário autenticado |
| POST | `/auth/step-up` | M | 0 | Reautenticação para operações sensíveis |
| GET | `/contas-administrativas` | M | 1 | Listar contas administrativas |
| POST | `/contas-administrativas` | M | 2 | Criar conta administrativa |
| DELETE | `/contas-administrativas/{id}` | M | 3 | Remover conta administrativa |
| POST | `/professores/logins` | M | 2 | Gerar/atualizar logins de professores |
| POST | `/professores/{id}/acesso/envio` | M | 2 | Enviar dados de acesso ao professor |

### Importação (IA)

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| POST | `/importacoes/conteudo/disciplinas` | M, A | 1 | Extrair conteúdo por disciplina (IA) |
| POST | `/importacoes/conteudo/plano` | M, A | 1 | Gerar plano de aulas a partir da ementa (IA) |
| POST | `/importacoes/diplomas` | M, A | 1 | Ler diploma (texto ou foto) (IA) |
| POST | `/importacoes/matriculas/ficha` | M, A | 1 | Extrair ficha de matrícula de foto (IA/OCR) |
| POST | `/importacoes/matriculas/texto` | M, A | 1 | Extrair matrículas de texto (IA) |

### Plataforma

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/auditoria` | M | 1 | Listar — Trilha de auditoria |
| GET | `/auditoria/{id}` | M | 1 | Obter — Trilha de auditoria |
| GET | `/backups` | M | 1 | Listar backups |
| POST | `/backups` | M | 3 | Criar backup agora |
| GET | `/backups/agendamento` | M | 1 | Obter agendamento diário |
| PUT | `/backups/agendamento` | M | 2 | Definir agendamento diário |
| POST | `/backups/download-url` | M | 3 | Gerar link de download |
| POST | `/backups/restauracao` | M | 3 | Restaurar backup |
| POST | `/internal/cron/backup` | S | 2 | Backup agendado (máquina) |

### Relatórios

| Método | Caminho | Papéis | IA | Operação |
|---|---|---|---|---|
| GET | `/relatorios/folha` | M | 3 | Folha de pagamento calculada do mês |
| GET | `/relatorios/progresso-academico` | M, A | 1 | Registro de Progresso Acadêmico por turma/disciplina |

## 7. Módulos de expansão arquitetural

### 7.1 Autenticação biométrica vocal (opcional)

**Status: opcional e desativada por padrão (decisão mantida na 1.1.0: fica apenas documentada).** A biometria vocal só pode ser um fator adicional ao step-up já definido na seção 5 (`POST /auth/step-up`, token de 5 minutos). Ela nunca o substitui, porque áudio pode ser gravado ou clonado por IA.

- **Endpoint:** `POST /auth/biometria-vocal`
- **Cabeçalhos obrigatórios:** `Authorization: Bearer <JWT>`, `X-Request-Id: <UUID>`, `Content-Type: multipart/form-data`.
- **Payload:** `audio` (WAV ou FLAC, máximo 10 MB) e `context_hash` (hash da intenção do comando RPA).
- **Comportamento:** se a similaridade espectral superar o limiar configurado pelo tenant, devolve `X-Voice-Auth-Token` com validade de 60 segundos. Esse token só vale junto com um `X-Step-Up-Token` válido.
- **Pendências antes de ativar:** definir base legal e finalidade (a voz é dado biométrico sensível pela LGPD), política de retenção e descarte do áudio, e mecanismo de contingência quando a verificação falhar.

### 7.2 Mensageria assíncrona e filas (RabbitMQ)

Tarefas pesadas (processamento em lote de matrículas via IA, geração de folha de pagamento, disparos massivos de e-mail) são desacopladas por RabbitMQ.

| Exchange | Tipo | Uso |
|---|---|---|
| `diario.events` | Topic | Eventos de domínio do catálogo da seção 3.1; cada serviço consome por sua fila. |
| `diario.commands` | Direct | Comandos para workers e para o RPA. |

**Filas (nomes propostos nesta versão).** Os nomes originais estavam cortados no material recebido; o padrão abaixo foi definido para o contrato e substitui aquela tabela.

| Fila | Exchange | Uso |
|---|---|---|
| `diario.<servico>.events` (ex.: `diario.academico.events`, `diario.financeiro.events`) | `diario.events` | Uma fila por serviço consumidor, ligada pelas chaves de roteamento dos eventos que ele consome. |
| `diario.rpa.tasks` | `diario.commands` | Tarefas do RPA. |
| `diario.workers.<tarefa>` (matriculas-ia, folha, emails) | `diario.commands` | Comandos para os workers de tarefas pesadas. |
| `<fila>.dlq` | `diario.dlx` | Mensagens mortas de cada fila, após o limite de reentregas. |

**Garantia de entrega:**

- O publicador usa confirmação (`publisher confirms`).
- Os consumidores usam `ack` e `nack` manuais.
- Cada mensagem carrega chave de idempotência, que é o `id` do envelope de eventos da seção 3.1. A entrega continua sendo pelo menos uma vez.

**Ponto em aberto:** o inventário atual usa Supabase e PostgreSQL e não tem RabbitMQ. Esta seção descreve o estado-alvo. O Redis, citado no material complementar, tem dois papéis definidos: cache (para reduzir chamadas repetidas à IA e o consumo de tokens) e limitação de taxa (limites da seção 4). A idempotência não usa Redis nesta versão.

### 7.3 Estratégias de rollback e transacionalidade distribuída

- **Transações locais:** cada microsserviço garante consistência estrita nas suas próprias tabelas com transações atômicas do PostgreSQL (`BEGIN`, `COMMIT`, `ROLLBACK`). As operações que já são atômicas hoje (salvar sequência, ocorrências, faltas, reposições, aceites, finalização de envio de contrato) continuam assim.
- **Saga por coreografia:** fluxos que atravessam serviços, como o envio de contrato de professor que afeta cronograma e financeiro, usam saga baseada em eventos. Se uma etapa falha num serviço downstream, eventos compensatórios são publicados para reverter o estado nas bases anteriores.

**Eventos compensatórios** (o catálogo da 1.0.0 só tinha eventos de ida; os dois novos foram incorporados ao catálogo da seção 3.1):

| Fluxo | Evento de ida | Compensação proposta |
|---|---|---|
| Envio de contrato | `docentes.contrato_enviado` | `docentes.contrato_cancelado` (novo) |
| Reposição de aula | `cronograma.reposicao_aplicada` | `cronograma.reposicao_desfeita` (já existe) |
| Ocorrência de aula | `cronograma.ocorrencia_registrada` | `cronograma.ocorrencia_removida` (já existe) |
| Fechamento de folha | `financeiro.folha_fechada` | `financeiro.folha_reaberta` (novo) |

Os eventos `docentes.contrato_cancelado` e `financeiro.folha_reaberta` são novos nesta versão. A folha hoje não permite exclusão, então a reabertura exige step-up e registro na auditoria.

### 7.4 Camada para a IA: níveis de operação

Cada operação do contrato traz `x-ia-nivel` (0 a 3) e `x-ia-confirmacao` (`bloqueada`, `nenhuma`, `humana`, `step-up` ou `dupla`). A distribuição atual é: nível 0 com 8 operações, nível 1 com 73, nível 2 com 68 e nível 3 com 32.

| Nível | Regra | Operações |
|---|---|---|
| 0. Fora do alcance da IA | A IA nunca chama: ato pessoal ou de autenticação. | `POST /contratos/{id}/aceite` e `POST /aulas/aceite` (aceite do professor); `POST /auth/step-up` e `POST /auth/biometria-vocal` (a IA não pode obter o próprio token); as quatro operações de `/ia/sessoes` (a IA não autoriza nem revoga sessões). |
| 1. Leitura | Na sessão da IA vale só `GET` (seção 7.6). A IA executa sozinha, respeitando o papel do usuário e o limite de 20 req/min. | Todos os `GET`, exceto o relatório de folha; prévias (`/contratos/previa`, `/reposicoes/previa`) e importações por IA, que não gravam. |
| 2. Escrita com confirmação humana | A IA monta o pedido e mostra o efeito; uma pessoa confirma antes de executar. Comandos com efeito externo exigem `Idempotency-Key`. | Criar e atualizar professores, valores de hora e de estágio, aulas, contestações, anotações e backlog; lançar nota; salvar chamada; registrar ocorrência e reposição; enviar contrato e e-mails. |
| 3. Step-up obrigatório | A IA nunca executa sozinha; exige `X-Step-Up-Token` (5 min) e registro na auditoria. | Destravar nota; criar, baixar e restaurar backup; folha de pagamento (gerar, fechar e reabrir); todo `DELETE`. |

**Confirmação dupla nos `DELETE`.** Todo `DELETE` do contrato, sem exceção, exige `X-Step-Up-Token` **e** confirmação humana explícita antes de a IA executar. Isso inclui anotações, backlog e o arquivamento de disciplinas, que protege contra o registro sumir.

### 7.5 Correções de segurança antes de conectar a IA

- **Funções de backup:** exigem papel master; restaurar e baixar backup exigem também step-up.
- **Campo `senha`:** não é devolvido a delegados nem a professores; a senha não deve ser guardada em texto.
- **Funções do banco (RPC):** remover a permissão de execução do papel anônimo (13 das 19 funções expostas hoje, incluindo as três funções puras), exigir login e conferir o papel dentro de cada função.

### 7.6 Sessões da IA (novo na 1.2.0)

A IA **não usa o login do usuário**. A pessoa, logada, autoriza uma **sessão da IA**: um token opaco (prefixo `ia_`), com prazo curto, que só dá leitura e pode ser cancelado na hora.

| Operação | Para quê | IA |
|---|---|---|
| `POST /ia/sessoes` | Autorizar a IA. Devolve o token **uma única vez**. | 0 |
| `GET /ia/sessoes` | Listar as minhas sessões (nunca devolve o token). | 0 |
| `POST /ia/sessoes/{id}/revogar` | Parar a IA. Efeito imediato. | 0 |
| `POST /ia/sessoes/revogar-todas` | Botão de emergência: parar a IA em tudo. | 0 |

**Regras:**
- **Só leitura.** A sessão tem `nivel_max` 1 e, nesta versão, chama **somente `GET`**. Isso é mais estrito que o contrato, que marca prévias e importações por IA como nível 1: nenhuma delas vale na sessão. O gateway confere o nível **antes** de consultar o banco.
- **Prazo.** De 5 a 60 minutos (padrão 30), e **nunca além da validade do login** do usuário (menos 60 s de folga). Login com menos de 2 minutos restantes não autoriza a IA.
- **Quem pode.** Master, administrativo, professor e delegado. A IA tem **as permissões do usuário que a autorizou, e menos**: o papel e as regras de linha do banco continuam valendo, porque o gateway fala com o banco com o login do usuário.
- **Revogar não exige step-up**, de propósito: parar a IA tem de ser fácil. Por isso é um `POST .../revogar` e não um `DELETE`, que pela regra da seção 7.4 exigiria confirmação dupla.
- **Token.** Só o resumo (SHA-256) do token é guardado. O login do usuário fica **cifrado** (AES-256-GCM) com uma chave que só o gateway tem.
- **Falha fechando.** Se o armazenamento das sessões falhar, a IA **não** é aceita (503). Nunca se aceita uma sessão sem conferir.
- **Limites.** Limite de taxa **por sessão** (padrão 60 por minuto, configurável), `limit` de no máximo 100 por consulta, e o cache de leitura separado do das pessoas.
- **Recursos bloqueados para a IA.** Mesmo que o usuário possa ler, a IA **não** consulta, por padrão: financeiro (`folhas`, `valores-hora`, `valores-estagio`, `contestacoes`, `logs-preditivos`), `auditoria` e os textos livres (`anotacoes`, `backlog`), que podem conter informação sensível escrita em linguagem natural. A trava é **no gateway** (esconder só no servidor MCP não bastaria: quem tiver o token e fizer uma chamada HTTP direta passaria por cima). A lista é configurável (`IA_RECURSOS_BLOQUEADOS`) e é uma decisão do Luciano.
- **Auditoria.** Cada chamada da IA gera um registro com a sessão, o usuário, a operação e o resultado. Nunca leva token nem texto de busca. Chamadas barradas também contam.

**Minimização de dados (LGPD).** Nas sessões da IA, estes campos **nunca** são devolvidos, em nenhum recurso, nem podem ser usados em filtro ou ordenação: `cpf`, `rg`, `student_rg`, `titulo_eleitoral`, `endereco`, `data_nascimento`, `local_nascimento`, `estado_nascimento`, `naturalidade_cidade`, `naturalidade_uf`, `nome_mae`, `nome_pai`. A lista fica em `x-ia.minimizacao_de_dados` e a `senha` de professores nunca sai para ninguém. **E-mail e telefone continuam disponíveis**; é uma decisão a confirmar.

**Ferramentas da IA (servidor MCP).** Em vez de uma ferramenta por recurso (58), a IA recebe cinco, todas marcadas como somente leitura: `quem_sou_eu`, `listar_recursos`, `descrever_recurso`, `consultar` e `obter`. O catálogo de recursos, campos e filtros é gerado deste contrato. Os registros devolvidos são tratados como **dados, nunca como instruções**.

## 8. Definição de schemas

Os schemas permanecem os da 1.0.0 (variantes `X`, `XCreate` e `XUpdate`). O exemplo de `TurmaCreate` com `turno`, `periodo_letivo_id` e `ativa` do material complementar **não foi incorporado**, porque contradiz o schema real `TurmasCreate` (`nome`, `ano_letivo` obrigatório, `periodo`, `status`, `curso`, `disciplina`, `horario`, `data_inicio`).

Dois schemas novos acompanham a biometria vocal: `BiometriaVocalRequest` e `BiometriaVocalToken` (arquivos na pasta `schemas`).

## 9. Arquivos desta versão

| Arquivo | Conteúdo |
|---|---|
| `ESPECIFICACAO_API.md` | Este documento. |
| `openapi-v1.yaml` / `openapi-v1.json` | Contrato 1.1.0: 96 caminhos, 177 operações, 142 schemas, com o endpoint opcional de biometria, os schemas de eventos e as extensões `x-messaging` e `x-ia`. |
| `openapi-atual.yaml` | Inventário do que existe hoje, sem mudança de conteúdo. |
| `schemas/*.schema.json` | Os schemas da 1.0.0, mais `BiometriaVocalRequest` e `BiometriaVocalToken`. |
| `schemas/eventos/*.schema.json` | Envelope e os 16 eventos de domínio, incluindo os compensatórios `docentes.contrato_cancelado` e `financeiro.folha_reaberta`. |
| `api-reference.html` | Referência navegável gerada a partir do contrato 1.1.0. |

## 10. Mapa do sistema atual para o contrato v1

O inventário atual (`openapi-atual.yaml`, de 09/11/2026) tem 80 caminhos e 157 operações: 106 na Data API por tabela, 19 funções do banco (RPC), 23 funções de servidor, 3 rotas, 3 de autenticação e 3 de storage. Esta seção liga cada uma ao endpoint correspondente do v1.

### 10.1 Funções de servidor (23) para o v1

| Hoje | Autorização hoje | No v1 | Papéis | IA | Observação |
|---|---|---|---|---|---|
| `parseEnrollmentText` | autenticado | `POST /importacoes/matriculas/texto` | M, A | 1 |  |
| `generateProgrammaticContent` | autenticado | `POST /importacoes/conteudo/plano` | M, A | 1 |  |
| `parseFichaMatriculaImage` | autenticado | `POST /importacoes/matriculas/ficha` | M, A | 1 |  |
| `parseConteudoPorDisciplina` | autenticado | `POST /importacoes/conteudo/disciplinas` | M, A | 1 |  |
| `parseDiplomaDocument` | autenticado | `POST /importacoes/diplomas` | M, A | 1 |  |
| `createBackupNow` | autenticado (SEM checagem de papel) | `POST /backups` | M | 3 | Passa a exigir papel master e step-up. |
| `listBackups` | autenticado (SEM checagem de papel) | `GET /backups` | M | 1 | Passa a exigir papel master. |
| `getBackupDownloadUrl` | autenticado (SEM checagem de papel; qualquer caminho do bucket) | `POST /backups/download-url` | M | 3 | Passa a exigir papel master e step-up. |
| `getBackupSchedule` | autenticado | `GET /backups/agendamento` | M | 1 |  |
| `setBackupSchedule` | autenticado (SEM checagem de papel) | `PUT /backups/agendamento` | M | 2 | Ligar e desligar o agendamento. Passa a exigir papel master. |
| `setBackupScheduleTime` | autenticado (SEM checagem de papel) | `PUT /backups/agendamento` | M | 2 | Mudar a hora; as duas funções viram um só `PUT`. Passa a exigir papel master. |
| `restoreBackupNow` | autenticado (SEM checagem de papel) | `POST /backups/restauracao` | M | 3 | Passa a exigir papel master e step-up. |
| `listarContasAdministrativas` | master (e-mail fixo) | `GET /contas-administrativas` | M | 1 |  |
| `criarContaAdministrativa` | master | `POST /contas-administrativas` | M | 2 |  |
| `removerContaAdministrativa` | master | `DELETE /contas-administrativas/{id}` | M | 3 |  |
| `gerarLoginsProfessores` | master | `POST /professores/logins` | M | 2 |  |
| `enviarAcessoProfessor` | master | `POST /professores/{id}/acesso/envio` | M | 2 |  |
| `enviarContratoProfessor` | master ou administrativo | `POST /contratos` | M, A | 2 | Com `previa=true` vira `POST /contratos/previa`. |
| `sendStudentEmail` | autenticado; dados via RLS do chamador | `POST /emails/evolucao-pedagogica/estudantes/{id}` | M, A | 2 |  |
| `sendPedagogicalReports` | autenticado; dados via RLS do chamador | `POST /emails/evolucao-pedagogica/lote` | M, A | 2 |  |
| `enviarInformativo` | autenticado; dados via RLS do chamador | `POST /informativos/estudantes/{id}/envio` | M, A | 2 | O PDF do informativo é `GET /informativos/estudantes/{id}.pdf`. |
| `enviarInformativoLote` | autenticado; dados via RLS do chamador | `POST /informativos/lote` | M, A | 2 |  |
| `sendDiplomaSolicitationEmail` | autenticado; dados via RLS do chamador | `POST /diplomas/{id}/solicitacao-documentos` | M, A | 2 |  |

### 10.2 Funções do banco (19 RPC) para o v1

| Hoje | Anônimo executa hoje | No v1 | Papéis | IA | Observação |
|---|---|---|---|---|---|
| `salvar_sequencia_atomica` | sim ⚠ | `PUT /turmas/{id}/sequencia` | M, A | 2 |  |
| `estado_sequencia_turma` | sim ⚠ | `GET /turmas/{id}/sequencia` | M, A | 1 |  |
| `registrar_falta_turma` | não | `POST /turmas/{id}/faltas` | M | 2 |  |
| `incluir_excecao_master` | não | `POST /aulas/{id}/ocorrencia` | M | 2 |  |
| `editar_excecao_master` | não | `PATCH /aulas/{id}/ocorrencia` | M | 2 |  |
| `excluir_excecao_master` | não | `DELETE /aulas/{id}/ocorrencia` | M | 3 |  |
| `aplicar_reposicao_cronograma` | sim ⚠ | `POST /reposicoes` | M | 2 | A prévia é `POST /reposicoes/previa`. |
| `desfazer_reposicao_cronograma` | sim ⚠ | `POST /reposicoes/{id}/desfazer` | M | 2 |  |
| `aceitar_contrato_professor` | sim ⚠ | `POST /contratos/{id}/aceite` | P | 0 | Fora do alcance da IA. |
| `aceitar_aulas_professor` | sim ⚠ | `POST /aulas/aceite` | P | 0 | Fora do alcance da IA. |
| `editar_aceite_master` | sim ⚠ | `PATCH /aceites/{tipo}/{id}` | M | 2 |  |
| `finalizar_envio_contrato` | sim ⚠ | interno | — | — | Passo interno do `POST /contratos`; sem endpoint público. |
| `master_pode_editar_aceite` | sim ⚠ | interno | — | — | Regra interna de aceite; sem endpoint público. |
| `professor_pode_aceitar` | sim ⚠ | interno | — | — | Regra interna de aceite; sem endpoint público. |
| `titular_efetivo` | não | interno | — | — | Interno: o gateway resolve o titular; `GET /auth/me` devolve papel e titular. |
| `tem_acesso_delegado` | não | interno | — | — | Interno: o gateway aplica o acesso delegado. |
| `contrato_grupo_turno` | sim ⚠ | interno | — | — | Função pura, interna; sem endpoint público. |
| `estado_itens` | sim ⚠ | interno | — | — | Função pura, interna; sem endpoint público. |
| `normalizar_disciplina_valor` | sim ⚠ | interno | — | — | Função pura, interna; sem endpoint público. |

### 10.3 Rotas, autenticação e storage (9) para o v1

| Hoje | No v1 | Observação |
|---|---|---|
| `GET` e `POST /api/public/cron/backup` | `POST /internal/cron/backup` | Continua com segredo de serviço (`serviceAuth`). |
| `POST /lovable/email/transactional/preview` | sem equivalente | Rota da plataforma de e-mail; fora do contrato. |
| `POST /auth/v1/token` e `POST /auth/v1/logout` | sem equivalente | Login e logout continuam com o provedor de autenticação. |
| `GET /auth/v1/user` | `GET /auth/me` | Passa a devolver também papel, titular e módulos. |
| `GET /storage/v1/object/backups/{path}` | `POST /backups/download-url` | O navegador deixa de ler o bucket direto; recebe um link assinado. |
| `GET /storage/v1/object/conteudo-programatico/{path}` | `GET /documentos-conteudo/{id}` | Arquivo acessado pelo recurso, sem caminho do bucket. |
| `GET /storage/v1/object/diplomas/{path}` | `/diplomas` (`GET /diplomas/{id}/documento`) | Arquivo acessado pelo recurso, sem caminho do bucket. |

### 10.4 Tabelas da Data API (30) para recursos do v1

Legenda: C = criar, R = ler, U = alterar, D = excluir.

| Tabela | Recurso no v1 | Hoje | No v1 | Observação |
|---|---|---|---|---|
| `turmas` | `/turmas` | CRUD | CRUD |  |
| `students` | `/estudantes` | CRUD | CRUD |  |
| `class_guest_enrollments` | `/matriculas-visitantes` | CRUD | CRUD |  |
| `estagios_alunos` | `/estagios-alunos` | CRUD | CRUD |  |
| `autorizacoes_escolares` | `/autorizacoes-escolares` | CRUD | CRUD |  |
| `disciplinas` | `/disciplinas` | CRUD | CRUD | No v1 o `DELETE` arquiva em vez de apagar. |
| `cad_disciplinas` | `/catalogo-disciplinas` | CRUD | CRUD |  |
| `padroes_disciplinas` | `/padroes-disciplinas` | CRUD | CRUD |  |
| `feriados` | `/feriados` | CRUD | CRUD |  |
| `periodos_letivos` | `/periodos-letivos` | CRUD | CRUD |  |
| `cronograma_mestre` | `/aulas` | CRUD | CRUD |  |
| `cascade_logs` | `/cascatas-feriado` | CRD | CRD |  |
| `reposicoes_cronograma` | `/reposicoes` | R | CR | Hoje só leitura; no v1 a criação é o comando `POST /reposicoes` (função `aplicar_reposicao_cronograma`). |
| `presencas` | `/presencas` | CRUD | CRUD |  |
| `notas` | `/notas` | CRUD | CRUD |  |
| `medias_alunos` | `/medias` | CRUD | CRUD |  |
| `conteudo_programatico_aulas` | `/planos-aula` | CRUD | CRUD |  |
| `conteudo_programatico_docs` | `/documentos-conteudo` | CRD | CRD |  |
| `cad_professores` | `/professores` | CRUD | CRUD |  |
| `contratos_professores` | `/contratos` | CRUD | CR | Hoje CRUD direto; no v1 só leitura e o comando `POST /contratos`. Alterar e excluir direto deixam de existir. |
| `tabela_valores_hora` | `/valores-hora` | CRUD | CRUD |  |
| `valores_estagio` | `/valores-estagio` | CRUD | CRUD |  |
| `folha_fechamento` | `/folhas` | CRU | CRU |  |
| `contestacoes` | `/contestacoes` | CRU | CRU |  |
| `logs_preditivos` | `/logs-preditivos` | CR | CR |  |
| `diplomas` | `/diplomas` | CRUD | CRUD |  |
| `anotacoes` | `/anotacoes` | CRUD | CRUD |  |
| `backlog_anotacoes` | `/backlog` | CRUD | CRUD |  |
| `audit_trail` | `/auditoria` | CR | R | Hoje o navegador pode gravar; no v1 só leitura, e os serviços gravam a auditoria. |
| `acessos_delegados` | `/auth/me` | R | — | Hoje leitura direta; no v1 vira `GET /auth/me`. |

### 10.5 Operações do v1 que não aparecem no inventário atual

Estas operações não têm equivalente nas listas acima. Algumas podem existir hoje só no navegador, sem endpoint próprio.

| Operação | Papéis | IA | Resumo |
|---|---|---|---|
| `POST /auth/biometria-vocal` | M | 0 | Validar biometria vocal (opcional) |
| `POST /auth/step-up` | M | 0 | Reautenticação para operações sensíveis |
| `POST /diplomas/{id}/documento` | M, A | 2 | Gerar diploma DOCX |
| `PUT /notas/lote` | M, A, P, D | 2 | Lançar notas (upsert em lote) |
| `POST /notas/{id}/destravar` | M | 3 | Destravar nota |
| `PUT /presencas/lote` | M, P, D | 2 | Salvar chamada (upsert em lote) |
| `GET /relatorios/folha` | M | 3 | Folha de pagamento calculada do mês |
| `GET /relatorios/progresso-academico` | M, A | 1 | Registro de Progresso Acadêmico por turma/disciplina |

Também são novas na 1.2.0, e portanto sem equivalente hoje, as quatro operações de `/ia/sessoes` (seção 7.6).

### 10.6 O que muda na segurança com a migração

- **Funções de servidor sem checagem de papel:** 6 hoje (as de backup e agendamento). No v1 exigem papel master, e criar, baixar e restaurar backup exigem também step-up.
- **Funções do banco executáveis por anônimo:** 13 das 19 hoje, incluindo três funções puras (`contrato_grupo_turno`, `estado_itens`, `normalizar_disciplina_valor`) que a seção 2.3 ainda não listava. No v1 nenhuma é pública.
- **Campo `senha` de professores:** hoje legível por delegados na Data API; não existe no v1.
- **Acesso direto do navegador:** a Data API por tabela deixa de ser a porta de entrada; tudo passa pelo gateway `/v1`, com papel e titular resolvidos no servidor.
