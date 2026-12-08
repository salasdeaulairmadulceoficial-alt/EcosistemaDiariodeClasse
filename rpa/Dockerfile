# syntax=docker/dockerfile:1

# RPA (Python). Roda como job: executa o módulo e termina (no Render: Cron Job ou Background Worker).
#
# Para reprodutibilidade, instale a partir de um arquivo travado com hashes:
#   pip install pip-tools
#   pip-compile --generate-hashes requirements.txt -o requirements.lock
# e troque "requirements.txt" por "requirements.lock" nas duas linhas marcadas abaixo.
# Também vale fixar a imagem base pelo digest (docker buildx imagetools inspect python:3.14-slim).

FROM python:3.14-slim AS build
ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /build
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY requirements.txt .
# Com o arquivo travado: RUN pip install --require-hashes -r requirements.lock
RUN pip install -r requirements.txt

FROM python:3.14-slim AS final
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"
WORKDIR /app

RUN useradd --create-home --uid 1000 rpa && mkdir -p /app/logs && chown rpa:rpa /app/logs

COPY --from=build /opt/venv /opt/venv
# Código fica somente leitura para o usuário rpa; só /app/logs é gravável.
COPY config ./config
COPY modulos ./modulos
COPY utils ./utils
COPY servidor.py ./servidor.py

USER rpa

# BASE_URL e AUTH_TOKEN entram por variavel de ambiente (docker run --env-file .env ou docker-compose).
# Em hospedagem, configure-as no painel; nunca dentro da imagem.
# O processo deve sair com codigo diferente de zero em caso de falha, para a plataforma sinalizar o erro.
CMD ["python", "servidor.py"]
