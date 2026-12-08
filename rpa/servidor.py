import os
import runpy
import traceback
from http.server import BaseHTTPRequestHandler, HTTPServer


def executar_rpa():
    try:
        runpy.run_module("modulos.M1.modulo1", run_name="__main__")
        print("RPA finalizado com sucesso", flush=True)
    except SystemExit as e:
        print(f"RPA terminou com codigo {e.code}", flush=True)
    except Exception:
        print("Erro no RPA:", flush=True)
        traceback.print_exc()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    executar_rpa()
    porta = int(os.environ.get("PORT", 10000))
    print(f"Servidor ouvindo na porta {porta}", flush=True)
    HTTPServer(("0.0.0.0", porta), Handler).serve_forever()