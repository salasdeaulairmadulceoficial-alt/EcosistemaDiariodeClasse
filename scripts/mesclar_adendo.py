#!/usr/bin/env python3
"""Gera o contrato 1.2.0 a partir do 1.1.0, acrescentando as SESSÕES DA IA. Não altera o arquivo de entrada.

Uso:
  python3 scripts/mesclar_adendo.py contratos/openapi-v1.json              # gera contratos/openapi-v1.2.0.json e .yaml
  python3 scripts/mesclar_adendo.py contratos/openapi-v1.json --verificar  # falha se os arquivos gerados estiverem desatualizados
"""
import copy, json, pathlib, sys
import yaml

AQUI = pathlib.Path(__file__).parent.parent
SAIDA = AQUI / "contratos"

# Campos pessoais que a IA NUNCA recebe, em nenhum recurso (minimização de dados, LGPD).
# Contato (e-mail e telefone) NÃO está aqui de propósito: é decisão do Luciano (veja o LEIAME).
CAMPOS_PESSOAIS_IA = ["cpf", "rg", "student_rg", "titulo_eleitoral", "endereco", "data_nascimento",
                      "local_nascimento", "estado_nascimento", "naturalidade_cidade", "naturalidade_uf",
                      "nome_mae", "nome_pai"]

def resp(code, desc, ref=None, schema=None):
    if ref: return {code: {"$ref": f"#/components/responses/{ref}"}}
    return {code: {"description": desc, "content": {"application/json": {"schema": {"$ref": f"#/components/schemas/{schema}"}}}}}

def gerar(entrada):
    j = copy.deepcopy(json.load(open(entrada, encoding="utf-8")))
    assert j["info"]["version"] == "1.1.0", "o adendo foi escrito para o contrato 1.1.0"
    j["info"]["version"] = "1.2.0"
    j["info"]["description"] = ("Versão 1.2.0 (adendo): sessões da IA. Acrescenta 4 operações (tag IA) e nada mais; "
                                "nenhuma operação ou schema da 1.1.0 foi alterado. ") + j["info"]["description"]
    j["tags"].append({"name": "IA", "description": "Sessões da IA: o usuário autoriza a IA a LER seus dados, por tempo limitado e revogável."})

    sc = j["components"]["schemas"]
    sc["IaSessaoCreate"] = {"type": "object", "additionalProperties": False, "properties": {
        "nivel_max": {"type": "integer", "enum": [1], "default": 1,
                      "description": "Nível mais alto de operação que a IA pode chamar. Nesta versão só 1 (leitura)."},
        "duracao_min": {"type": "integer", "minimum": 5, "maximum": 60, "default": 30,
                        "description": "Duração da sessão em minutos. Nunca passa da validade do login do usuário."},
        "rotulo": {"type": "string", "minLength": 1, "maxLength": 80, "description": "Nome para o usuário reconhecer a sessão (ex.: 'assistente de voz')."}}}
    base = {"id": {"type": "string", "format": "uuid"},
            "nivel_max": {"type": "integer", "enum": [1]},
            "criada_em": {"type": "string", "format": "date-time"},
            "expira_em": {"type": "string", "format": "date-time"},
            "rotulo": {"type": ["string", "null"]}}
    sc["IaSessao"] = {"type": "object", "required": ["id", "nivel_max", "criada_em", "expira_em"], "properties": {
        **base, "ultimo_uso_em": {"type": ["string", "null"], "format": "date-time"},
        "chamadas": {"type": "integer", "description": "Quantas chamadas a sessão já fez."}}}
    sc["IaSessaoCriada"] = {"type": "object", "required": ["id", "token", "nivel_max", "criada_em", "expira_em"], "properties": {
        **base, "token": {"type": "string", "pattern": "^ia_[A-Za-z0-9_-]{43}$",
                          "description": "Entregue UMA vez. Só o resumo (hash) fica guardado; quem perde o token cria outra sessão."}}}
    sc["IaSessaoLista"] = {"type": "object", "required": ["data"], "properties": {
        "data": {"type": "array", "items": {"$ref": "#/components/schemas/IaSessao"}}}}
    sc["IaRevogacao"] = {"type": "object", "required": ["revogadas"], "properties": {"revogadas": {"type": "integer"}}}

    papeis = ["master", "administrativo", "professor", "delegado"]
    comum = {"tags": ["IA"], "security": [{"bearerAuth": []}], "x-roles": papeis, "x-ia-nivel": 0, "x-ia-confirmacao": "bloqueada",
             "x-source": {"client": "novo (contrato 1.2.0)"}}
    erros = {**resp("401", "", "Unauthorized"), **resp("403", "", "Forbidden"), **resp("429", "", "TooMany")}
    id_param = {"$ref": "#/components/parameters/Id"}
    rid = {"$ref": "#/components/parameters/RequestId"}

    j["paths"]["/ia/sessoes"] = {
        "post": {**comum, "operationId": "criarSessaoIa", "summary": "Autorizar a IA (criar sessão)",
                 "description": "O usuário, logado, autoriza a IA a LER os dados dele. Devolve um token de sessão (prefixo ia_), mostrado uma única vez. "
                                "A IA usa esse token no lugar do login e só chama operações de nível 1. A IA NÃO consegue criar sessão.",
                 "parameters": [rid],
                 "requestBody": {"required": False, "content": {"application/json": {"schema": {"$ref": "#/components/schemas/IaSessaoCreate"}}}},
                 "responses": {**resp("201", "Sessão criada", schema="IaSessaoCriada"), **resp("400", "", "BadRequest"), **erros}},
        "get": {**comum, "operationId": "listarSessoesIa", "summary": "Listar as minhas sessões da IA",
                "description": "Só as sessões ativas do próprio usuário. Nunca devolve o token.", "parameters": [rid],
                "responses": {**resp("200", "OK", schema="IaSessaoLista"), **erros}}}
    j["paths"]["/ia/sessoes/{id}/revogar"] = {"post": {**comum, "operationId": "revogarSessaoIa", "summary": "Parar a IA (revogar uma sessão)",
        "description": "Efeito imediato. Não exige step-up, de propósito: parar a IA tem de ser fácil e rápido. Só o dono da sessão revoga.",
        "parameters": [id_param, rid], "responses": {"204": {"description": "Revogada"}, **resp("404", "", "NotFound"), **erros}}}
    j["paths"]["/ia/sessoes/revogar-todas"] = {"post": {**comum, "operationId": "revogarTodasSessoesIa", "summary": "Parar a IA em tudo (revogar todas as minhas sessões)",
        "description": "Botão de emergência. Efeito imediato.", "parameters": [rid],
        "responses": {**resp("200", "OK", schema="IaRevogacao"), **erros}}}

    xia = j["x-ia"]
    for t in ("POST /ia/sessoes", "GET /ia/sessoes", "POST /ia/sessoes/{id}/revogar", "POST /ia/sessoes/revogar-todas"):
        xia["nivel_0_fora_do_alcance"]["operacoes"].append(t)
    xia["nivel_0_fora_do_alcance"]["operacoes"].sort()
    xia["contagem_por_nivel"]["0"] = int(xia["contagem_por_nivel"]["0"]) + 4
    xia["sessoes"] = {
        "como_funciona": "A IA não usa o login do usuário: usa um token de sessão (prefixo ia_), criado pelo próprio usuário, com validade curta e revogável na hora.",
        "nivel_maximo": 1,
        "duracao_min": {"padrao": 30, "maximo": 60, "limite": "nunca passa da validade do login do usuário"},
        "revogacao": "POST /ia/sessoes/{id}/revogar ou /ia/sessoes/revogar-todas; sem step-up, de propósito",
        "permissoes_da_ia": "as do usuário que autorizou, menos o que o nível não permite e menos os campos pessoais abaixo"}
    xia["minimizacao_de_dados"] = {
        "regra": "Nas sessões da IA, estes campos nunca são devolvidos, em nenhum recurso, nem podem ser usados em filtro ou ordenação.",
        "campos": CAMPOS_PESSOAIS_IA}
    return j

def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    j = gerar(sys.argv[1])
    M = ("get", "post", "put", "patch", "delete")
    ops = sum(1 for p in j["paths"].values() for m in p if m in M)
    SAIDA.mkdir(exist_ok=True)
    txt_json = json.dumps(j, ensure_ascii=False, indent=2) + "\n"
    class D(yaml.SafeDumper): pass
    D.add_representer(str, lambda d, s: d.represent_scalar("tag:yaml.org,2002:str", s, style="|" if "\n" in s else None))
    txt_yaml = yaml.dump(j, Dumper=D, allow_unicode=True, sort_keys=False, width=100)
    alvos = {SAIDA / "openapi-v1.2.0.json": txt_json, SAIDA / "openapi-v1.2.0.yaml": txt_yaml}
    if "--verificar" in sys.argv:
        for a, t in alvos.items():
            if not a.exists() or a.read_text(encoding="utf-8") != t: sys.exit(f"{a.name} está desatualizado. Rode o gerador.")
        print("contrato 1.2.0 confere com o 1.1.0 + adendo."); return
    for a, t in alvos.items(): a.write_text(t, encoding="utf-8")
    print(f"contrato 1.2.0: {len(j['paths'])} caminhos, {ops} operações, {len(j['components']['schemas'])} schemas")

main()
