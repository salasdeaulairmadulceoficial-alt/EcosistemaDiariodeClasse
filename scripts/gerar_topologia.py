#!/usr/bin/env python3
"""Gera src/topologia.generated.json a partir do contrato openapi-v1.json.

A topologia (exchanges, filas, ligações) e os schemas dos eventos saem do contrato.
Quem emite e quem consome cada evento é lido da descrição de cada schema ("Emissor: X. Consumidores: a, b.").

Uso:
  python3 scripts/gerar_topologia.py contratos/openapi-v1.json              # gera o arquivo
  python3 scripts/gerar_topologia.py contratos/openapi-v1.json --verificar  # falha se o arquivo estiver desatualizado
"""
import copy, json, pathlib, re, sys

AQUI = pathlib.Path(__file__).parent.parent / "gateway"
SAIDA = AQUI / "src" / "topologia.generated.json"
BASE_ID = "https://diario.irmadulce/schemas/eventos/"

def ref_nome(ref): return ref.split("/")[-1]

def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    msg = spec["x-messaging"]
    sc = spec["components"]["schemas"]
    erros = []

    # ---- exchanges
    exchanges = [{"nome": e["name"], "tipo": e["type"]} for e in msg["exchanges"]]
    nomes_ex = {e["nome"] for e in exchanges}
    for obrigatoria in ("diario.events", "diario.commands", "diario.dlx"):
        if obrigatoria not in nomes_ex: erros.append(f"exchange ausente no contrato: {obrigatoria}")

    # ---- eventos: emissor, consumidores, schema
    eventos, schemas = {}, {}
    envelope = copy.deepcopy(sc[ref_nome(msg["envelope"])])
    envelope["$schema"] = "https://json-schema.org/draft/2020-12/schema"
    envelope["$id"] = BASE_ID + "envelope.schema.json"
    schemas["envelope"] = envelope

    for tipo, ref in msg["catalogo_de_eventos"].items():
        nome = ref_nome(ref)
        s = copy.deepcopy(sc[nome])
        m = re.search(r"Emissor: ([^.]+)\. Consumidores: ([^.]*)\.", s.get("description", ""))
        if not m:
            erros.append(f"{tipo}: descrição sem 'Emissor: ... Consumidores: ...'"); continue
        emissor = m.group(1).strip()
        cons = [] if m.group(2).strip() == "nenhum" else [c.strip() for c in m.group(2).split(",")]
        if not tipo.startswith(emissor + "."):
            erros.append(f"{tipo}: o prefixo do tipo não bate com o emissor '{emissor}'")
        # schema autossuficiente: o $ref interno passa a apontar para o envelope pelo $id
        s["allOf"] = [{"$ref": envelope["$id"]}]
        s["$schema"] = "https://json-schema.org/draft/2020-12/schema"
        s["$id"] = f"{BASE_ID}{tipo}.schema.json"
        eventos[tipo] = {"emissor": emissor, "consumidores": cons, "schema": nome, "compensacao": None}
        schemas[tipo] = s

    # ---- saga: compensações
    compensacoes = []
    for c in msg["saga"]["compensacoes"]:
        ida, comp = c["ida"], c["compensacao"]
        for t in (ida, comp):
            if t not in eventos: erros.append(f"saga cita evento fora do catálogo: {t}")
        if ida in eventos and comp in eventos:
            if eventos[comp]["emissor"] != eventos[ida]["emissor"]:
                erros.append(f"saga: {comp} deveria ter o mesmo emissor de {ida}")
            eventos[ida]["compensacao"] = comp
            compensacoes.append({"ida": ida, "compensacao": comp, "emissor": eventos[ida]["emissor"]})

    # ---- filas de eventos: uma por consumidor, ligada às chaves que ele consome
    por_consumidor = {}
    for tipo, e in eventos.items():
        for c in e["consumidores"]: por_consumidor.setdefault(c, []).append(tipo)
    padrao = msg["filas"]["eventos"]["padrao"]  # diario.<servico>.events
    filas_eventos = [{"nome": padrao.replace("<servico>", c), "consumidor": c, "ligacoes": sorted(ts)}
                     for c, ts in sorted(por_consumidor.items())]

    # ---- filas de comandos
    filas_comandos = [{"nome": f["nome"], "exchange": f["exchange"], "chave": f["nome"], "uso": f["uso"]}
                      for f in msg["filas"]["comandos"]]

    # ---- filas de compensação (PROPOSTA desta etapa): uma por serviço que emite um evento com compensação
    emissores = sorted({c["emissor"] for c in compensacoes})
    filas_compensacao = [{"nome": f"diario.{e}.compensacoes", "emissor": e, "exchange": "diario.commands",
                          "chave": f"diario.{e}.compensacoes", "origem": "proposta da etapa 5 (ainda não está no contrato)"}
                         for e in emissores]

    if erros: sys.exit("Erros ao gerar a topologia:\n  " + "\n  ".join(erros))

    saida = json.dumps({"versaoContrato": spec["info"]["version"], "exchanges": exchanges,
                        "filasEventos": filas_eventos, "filasComandos": filas_comandos,
                        "filasCompensacao": filas_compensacao, "compensacoes": compensacoes,
                        "eventos": eventos, "schemas": schemas}, ensure_ascii=False, indent=1) + "\n"
    if "--verificar" in sys.argv:
        atual = SAIDA.read_text(encoding="utf-8") if SAIDA.exists() else ""
        if atual != saida: sys.exit("topologia.generated.json está desatualizado em relação ao contrato. Rode o gerador.")
        print("topologia.generated.json confere com o contrato."); return
    SAIDA.write_text(saida, encoding="utf-8")
    print(f"{len(eventos)} eventos, {len(filas_eventos)} filas de eventos, {len(filas_comandos)} de comandos, "
          f"{len(filas_compensacao)} de compensação, {len(compensacoes)} compensações da saga.")
    for f in filas_eventos: print(f"  {f['nome']:30} <- {len(f['ligacoes'])} tipos")

main()
