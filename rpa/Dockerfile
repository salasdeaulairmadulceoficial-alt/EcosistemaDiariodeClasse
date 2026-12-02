FROM python:3.14-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY config ./config
COPY modulos ./modulos
COPY utils ./utils

RUN useradd --create-home --uid 1000 rpa && mkdir -p /app/logs && chown -R rpa:rpa /app
USER rpa

# BASE_URL e AUTH_TOKEN entram por variavel de ambiente (docker run --env-file .env ou docker-compose).
CMD ["python", "-m", "modulos.M1.modulo1"]
