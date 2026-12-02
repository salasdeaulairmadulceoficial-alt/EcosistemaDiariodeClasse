#!/usr/bin/env python3
"""Gera src/rotas.generated.json a partir do contrato openapi-v1.json.

Uso:
  python3 scripts/gerar_rotas.py contratos/openapi-v1.2.0.json            # gera o arquivo
  python3 scripts/gerar_rotas.py contratos/openapi-v1.2.0.json --verificar # falha se o arquivo gerado estiver desatualizado
"""
import json, re, sys, pathlib

AQUI = pathlib.Path(__file__).parent.parent / "gateway"
SAIDA = AQUI / "src" / "rotas.generated.json"

# Recurso do contrato -> tabela do banco (mesmo mapa da seção 10.4 da especificação).
TABELA = {
 "/turmas":"turmas","/estudantes":"students","/matriculas-visitantes":"class_guest_enrollments",
 "/estagios-alunos":"estagios_alunos","/autorizacoes-escolares":"autorizacoes_escolares",
 "/disciplinas":"disciplinas","/catalogo-disciplinas":"cad_disciplinas","/padroes-disciplinas":"padroes_disciplinas",
 "/feriados":"feriados","/periodos-letivos":"periodos_letivos","/aulas":"cronograma_mestre",
 "/cascatas-feriado":"cascade_logs","/reposicoes":"reposicoes_cronograma","/presencas":"presencas",
 "/notas":"notas","/medias":"medias_alunos","/planos-aula":"conteudo_programatico_aulas",
 "/documentos-conteudo":"conteudo_programatico_docs","/professores":"cad_professores",
 "/contratos":"contratos_professores","/valores-hora":"tabela_valores_hora","/valores-estagio":"valores_estagio",
 "/folhas":"folha_fechamento","/contestacoes":"contestacoes","/logs-preditivos":"logs_preditivos",
 "/diplomas":"diplomas","/anotacoes":"anotacoes","/backlog":"backlog_anotacoes","/auditoria":"audit_trail",
}
# Coluna usada pelos filtros de intervalo ?de= e ?ate=.
DE_ATE = {"/auditoria":"created_at","/aulas":"data_aula","/cascatas-feriado":"aplicado_em","/feriados":"data","/presencas":"data"}
# Colunas pesquisadas por ?q=.
BUSCA = {"/catalogo-disciplinas":["nome"],"/estudantes":["nome","matricula"],"/padroes-disciplinas":["nome"],
         "/professores":["nome","email"],"/turmas":["nome","curso"],"/valores-estagio":["unidade_hospitalar"]}
# Colunas omitidas por papel (seção 5 da especificação): P = professor, D = delegado.
OMITIR = {"/estudantes":{"P":["cpf","rg","titulo_eleitoral","endereco"],"D":["cpf","rg","titulo_eleitoral","endereco"]},
          "/professores":{"P":["cpf","rg","endereco","data_nascimento"],"D":["cpf","rg","endereco","data_nascimento"]}}
# Colunas que nunca saem pelo gateway, para nenhum papel.
NUNCA = {"/professores":["senha"]}
# Filtros com regra própria.
VIGENTE_EM = {"/disciplinas":["data_inicio","data_termino"]}
NAO_SUPORTADO = {"vigentes"}   # ?vigentes= (contratos): regra de negócio ainda não definida

# Operações de sessão da IA (contrato 1.2.0): o gateway as trata por conta própria.
IA_TIPOS = {("POST", "/ia/sessoes"): "ia_criar", ("GET", "/ia/sessoes"): "ia_listar",
            ("POST", "/ia/sessoes/{id}/revogar"): "ia_revogar", ("POST", "/ia/sessoes/revogar-todas"): "ia_revogar_todas"}

GLOBAIS = {"Limit","Cursor","Sort","Count","Id","IfMatch","IdempotencyKey","StepUp","RequestId"}
ABREV = {"master":"M","administrativo":"A","professor":"P","delegado":"D","service":"S"}
METODOS = ("get","post","put","patch","delete")

def tipo_de(prop):
    t = prop.get("type")
    if isinstance(t, list): t = next((x for x in t if x != "null"), "string")
    return t or "string", prop.get("format")

def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    sc = spec["components"]["schemas"]
    erros, rotas = [], []
    # Campos pessoais que a IA nunca recebe: a fonte é o próprio contrato (x-ia.minimizacao_de_dados).
    pessoais_ia = set(spec["x-ia"]["minimizacao_de_dados"]["campos"])

    for caminho, pv in spec["paths"].items():
        for metodo, op in pv.items():
            if metodo not in METODOS: continue
            params = op.get("parameters", [])
            refs = {x["$ref"].split("/")[-1] for x in params if "$ref" in x}
            nivel = op["x-ia-nivel"]
            rota = {
                "metodo": metodo.upper(), "caminho": caminho,
                "regex": "^" + re.sub(r"\{[^}]+\}", "([^/]+?)", caminho.replace(".", r"\.")) + "$",
                "papeis": [ABREV[r] for r in op.get("x-roles", [])],
                "nivelIa": nivel, "confirmacao": op["x-ia-confirmacao"],
                "stepUp": "StepUp" in refs, "idempotencia": "IdempotencyKey" in refs,
                "resumo": op.get("summary", ""),
                "tipo": "outro", "implementado": False,
            }
            base = "/" + caminho.split("/")[1]
            if caminho == "/auth/me" and metodo == "get":
                rota.update(tipo="contexto", implementado=True)
            elif (metodo.upper(), caminho) in IA_TIPOS:
                rota.update(tipo=IA_TIPOS[(metodo.upper(), caminho)], implementado=True)
            elif metodo == "get" and base in TABELA and caminho in (base, base + "/{id}"):
                ok = op["responses"]["200"]["content"]["application/json"]["schema"]
                if caminho == base:
                    item = ok["properties"]["data"]["items"]["$ref"].split("/")[-1]
                else:
                    item = ok["$ref"].split("/")[-1]
                props = sc[item]["properties"]
                colunas = [c for c in props if c not in NUNCA.get(base, [])]
                omitir = {p: [c for c in cs if c in props] for p, cs in OMITIR.get(base, {}).items()}
                for p, cs in OMITIR.get(base, {}).items():
                    for c in cs:
                        if c not in props: erros.append(f"{base}: coluna omitida '{c}' ({p}) não existe no schema {item}")
                rota.update(tipo="lista" if caminho == base else "item", implementado=True,
                            recurso=base, tabela=TABELA[base], schema=item, colunas=colunas, omitirPorPapel=omitir,
                            omitirParaIa=[c for c in colunas if c in pessoais_ia])
                if caminho == base:
                    filtros, tem_de_ate, tem_q, vig, nao = [], False, False, None, []
                    for x in params:
                        if "$ref" in x:
                            continue
                        n = x["name"]
                        if n in ("de", "ate"): tem_de_ate = True; continue
                        if n == "q": tem_q = True; continue
                        if n in NAO_SUPORTADO: nao.append(n); continue
                        if n == "vigente_em":
                            cs = VIGENTE_EM.get(base)
                            if not cs or any(c not in props for c in cs): erros.append(f"{base}: vigente_em sem colunas válidas")
                            vig = cs; continue
                        if n not in props: erros.append(f"{base}: filtro '{n}' não existe no schema {item}"); continue
                        t, f = tipo_de(props[n])
                        filtros.append({"nome": n, "tipo": t, **({"formato": f} if f in ("uuid", "date", "date-time") else {})})
                    rota["filtros"] = filtros
                    if tem_de_ate:
                        col = DE_ATE.get(base)
                        if not col or col not in props: erros.append(f"{base}: de/ate sem coluna válida")
                        rota["intervalo"] = col
                    if tem_q:
                        cols = BUSCA.get(base, [])
                        if not cols or any(c not in props for c in cols): erros.append(f"{base}: q sem colunas válidas")
                        rota["busca"] = cols
                    if vig: rota["vigenteEm"] = vig
                    if nao: rota["naoSuportados"] = nao
                    rota["ordemPadrao"] = "created_at" if "created_at" in props else "id"
            rotas.append(rota)

    if erros:
        sys.exit("Erros ao gerar rotas:\n  " + "\n  ".join(erros))

    # Rotas estáticas antes das com parâmetro, para /notas/lote vencer /notas/{id}.
    rotas.sort(key=lambda r: (r["caminho"].count("{"), r["caminho"], r["metodo"]))
    saida = json.dumps({"versaoContrato": spec["info"]["version"], "rotas": rotas}, ensure_ascii=False, indent=1) + "\n"

    if "--verificar" in sys.argv:
        atual = SAIDA.read_text(encoding="utf-8") if SAIDA.exists() else ""
        if atual != saida:
            sys.exit("rotas.generated.json está desatualizado em relação ao contrato. Rode o gerador.")
        print("rotas.generated.json confere com o contrato.")
        return
    SAIDA.write_text(saida, encoding="utf-8")
    impl = sum(r["implementado"] for r in rotas)
    print(f"{len(rotas)} operações; {impl} implementadas ({sum(r['tipo']=='lista' for r in rotas)} listas, "
          f"{sum(r['tipo']=='item' for r in rotas)} itens, {sum(r['tipo']=='contexto' for r in rotas)} contexto).")

main()
