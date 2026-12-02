FROM node:22-slim

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

USER node
EXPOSE 8787

# Variaveis: veja ../.env.example (SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY sao obrigatorias).
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/servidor-node.ts"]
