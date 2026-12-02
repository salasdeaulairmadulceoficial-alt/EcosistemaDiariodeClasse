// Servidor MCP por stdio: é o que um assistente de IA (Claude Desktop, Claude Code e outros) executa localmente.
//   GATEWAY_URL=https://app.exemplo/api/v1  IA_TOKEN=ia_...  node --experimental-strip-types src/mcp-stdio.ts
//
// Em stdio, a saída padrão é o canal do protocolo: NUNCA escreva nela. Mensagens vão para a saída de erro,
// e o token nunca é escrito em lugar nenhum.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { recursosBloqueadosDoAmbiente } from "./ia-politica.ts";
import { criarServidorMcp } from "./mcp-servidor.ts";

const url = process.env.GATEWAY_URL;
const token = process.env.IA_TOKEN;
if (!url || !token) {
  console.error("Defina GATEWAY_URL e IA_TOKEN (o token de sessão da IA, que começa com ia_).");
  process.exit(1);
}
if (!/^ia_[A-Za-z0-9_-]{43}$/.test(token)) {
  console.error("IA_TOKEN não parece um token de sessão da IA (deve começar com ia_). Não use o login do usuário aqui.");
  process.exit(1);
}
// Só esconde das ferramentas o que o gateway já bloqueia. A trava de verdade é no gateway.
const excluir = recursosBloqueadosDoAmbiente(process.env.IA_RECURSOS_BLOQUEADOS);

const servidor = criarServidorMcp({ gatewayUrl: url, token, excluir });
await servidor.connect(new StdioServerTransport());
console.error("Servidor MCP do Diário de Classe pronto (somente leitura).");
