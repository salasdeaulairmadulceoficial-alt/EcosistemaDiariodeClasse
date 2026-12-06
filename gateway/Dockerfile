# syntax=docker/dockerfile:1

# Gateway /v1 (Node). O tsconfig do projeto é feito para rodar TypeScript direto
# (noEmit, erasableSyntaxOnly), então a imagem final continua executando src/*.ts com
# --experimental-strip-types. O ganho do multi-estágio aqui é separar:
#   deps   -> só dependências de produção (imagem final enxuta, sem typescript nem @types)
#   tipos  -> checagem de tipos opcional (não entra na imagem final nem atrasa o deploy)
#   final  -> o que realmente roda
#
# Para travar a imagem base de forma reprodutível, troque node:22-slim pelo digest:
#   docker buildx imagetools inspect node:22-slim      (copie o "Digest: sha256:...")
#   FROM node:22-slim@sha256:... AS deps   (e o mesmo nos outros estágios)

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

# Checagem de tipos, sob demanda (CI ou máquina local):
#   docker build --target tipos ./gateway
FROM node:22-slim AS tipos
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc --noEmit

FROM node:22-slim AS final
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

USER node
EXPOSE 8787

# Sem curl na imagem: o próprio Node faz a checagem. /healthz não depende de Redis nem de banco.
# Plataformas como o Render usam o Health Check Path configurado no painel (/healthz);
# esta instrução vale para Docker/Compose.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Variaveis: veja ../.env.example (SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY e STEP_UP_SECRET sao obrigatorias).
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/servidor-node.ts"]
