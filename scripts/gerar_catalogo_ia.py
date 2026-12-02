#!/usr/bin/env python3
"""Gera src/catalogo-ia.generated.json: o que a IA pode consultar, descrito a partir do contrato.

O catálogo já sai SEM os campos pessoais (x-ia.minimizacao_de_dados) e só com os recursos de leitura ligados.

Uso:
  python3 scripts/gerar_catalogo_ia.py contratos/openapi-v1.2.0.json              # gera o arquivo
  python3 scripts/gerar_catalogo_ia.py contratos/openapi-v1.2.0.json --verificar  # falha se estiver desatualizado
"""
import json, pathlib, sys

AQUI = pathlib.Path(__file__).parent.parent / "gateway"
SAIDA = AQUI / "src" / "catalogo-ia.generated.json"
ROTAS = AQUI / "src" / "rotas.generated.json"

def tipo(prop):
    t = prop.get("type")
    if isinstance(t, list): t = next((x for x in t if x != "null"), "string")
    return t or "string"

def curto(txt, n=160):
    txt = " ".join((txt or "").split())
    return txt if len(txt) <= n else txt[: n - 1].rstrip() + "…"

def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    rotas = json.load(open(ROTAS, encoding="utf-8"))["rotas"]
    if rotas and json.load(open(ROTAS, encoding="utf-8"))["versaoContrato"] != spec["info"]["version"]:
        sys.exit("rotas.generated.json é de outra versão do contrato. Rode npm run rotas antes.")
    sc = spec["components"]["schemas"]
    pessoais = set(spec["x-ia"]["minimizacao_de_dados"]["campos"])
    itens = {r["recurso"]: r for r in rotas if r["tipo"] == "item"}
    recursos, erros = [], []

    for r in sorted((x for x in rotas if x["tipo"] == "lista"), key=lambda x: x["recurso"]):
        op = spec["paths"][r["caminho"]]["get"]
        schema = sc[r["schema"]]
        props = schema["properties"]
        visiveis = [c for c in r["colunas"] if c not in pessoais and c not in set(r.get("omitirParaIa", []))]
        campos = []
        for c in visiveis:
            p = props[c]
            campo = {"nome": c, "tipo": tipo(p)}
            if p.get("format") in ("uuid", "date", "date-time"): campo["formato"] = p["format"]
            if p.get("enum"): campo["valores"] = p["enum"]
            if p.get("description"): campo["descricao"] = curto(p["description"])
            campos.append(campo)
        if any(c["nome"] in pessoais for c in campos): erros.append(f"{r['recurso']}: campo pessoal no catálogo")
        titulo = op.get("summary", r["recurso"]).split("—")[-1].strip()
        rec = {
            "nome": r["recurso"].lstrip("/"),
            "caminho": r["recurso"],
            "titulo": titulo,
            "descricao": curto(schema.get("description") or titulo),
            "papeis": r["papeis"],
            "papeisPorId": itens[r["recurso"]]["papeis"],
            "campos": campos,
            "filtros": [f for f in r.get("filtros", []) if f["nome"] in visiveis],
            "ordenaveis": visiveis,
            "busca": [c for c in (r.get("busca") or []) if c in visiveis] or None,
            "intervalo": r.get("intervalo") if r.get("intervalo") in visiveis else None,
            "vigenteEm": bool(r.get("vigenteEm")),
        }
        recursos.append(rec)

    if erros: sys.exit("Erros ao gerar o catálogo:\n  " + "\n  ".join(erros))
    saida = json.dumps({"versaoContrato": spec["info"]["version"], "camposPessoaisOmitidos": sorted(pessoais), "recursos": recursos},
                       ensure_ascii=False, indent=1) + "\n"
    if "--verificar" in sys.argv:
        atual = SAIDA.read_text(encoding="utf-8") if SAIDA.exists() else ""
        if atual != saida: sys.exit("catalogo-ia.generated.json está desatualizado. Rode o gerador.")
        print("catalogo-ia.generated.json confere com o contrato."); return
    SAIDA.write_text(saida, encoding="utf-8")
    print(f"{len(recursos)} recursos no catálogo da IA ({len(saida)//1024} KB).")

main()
