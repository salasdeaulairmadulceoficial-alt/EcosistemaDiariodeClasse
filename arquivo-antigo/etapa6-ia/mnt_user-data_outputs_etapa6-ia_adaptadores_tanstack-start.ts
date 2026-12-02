// MODELO: gateway dentro do próprio app TanStack Start, como rota de servidor.
// Não vi o código do projeto. Adapte ao padrão das rotas que já existem
// (por exemplo, a de src/routes/api/public/cron/backup) e à versão instalada.
//
// 1) Crie src/server/gateway.ts:
//
//      import { montarGatewayDoAmbiente } from "<caminho>/servidor-node";
//      export const { gateway } = await montarGatewayDoAmbiente("/api/v1");
//
//    ATENÇÃO: o Redis usa conexão TCP. Se o app roda numa plataforma serverless que não
//    aceita TCP (confirme na sua hospedagem), esta rota não consegue falar com o Redis.
//    Nesse caso, rode o gateway como servidor próprio (src/servidor-node.ts) ou use um
//    Redis com API HTTP e um adaptador para ele (veja o LEIAME).
//
// 2) Crie src/routes/api/v1/$.ts (rota que pega tudo abaixo de /api/v1):

import { createFileRoute } from "@tanstack/react-router";
import { gateway } from "@/server/gateway";

const tratar = ({ request }: { request: Request }) => gateway(request);

export const Route = createFileRoute("/api/v1/$")({
  server: {
    handlers: {
      GET: tratar,
      POST: tratar,
      PUT: tratar,
      PATCH: tratar,
      DELETE: tratar,
    },
  },
});

// A URL base do contrato (https://api.irmadulce.example/v1) passa a ser https://<seu-app>/api/v1.
