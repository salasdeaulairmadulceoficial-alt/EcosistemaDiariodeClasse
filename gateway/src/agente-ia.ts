// Agente da "Minha IA": conduz a conversa entre a pessoa e o modelo (Nemotron, da NVIDIA).
//
// Como funciona, em uma pergunta:
//   1. Confere a sessão da IA (token ia_...) com 'quem_sou_eu'. Sessão vencida ou parada = erro 401 claro.
//   2. Manda ao modelo a conversa + as ferramentas de leitura do servidor MCP (as mesmas 5 já existentes).
//   3. Se o modelo pedir uma ferramenta, o agente executa NO GATEWAY, com o token da sessão, e devolve o resultado.
//   4. Repete até o modelo responder em texto, ou até o limite de passos.
//
// Regras que não mudam:
//   - SÓ LEITURA DE DADOS. O agente não tem ferramenta de escrita; quem barra de verdade é o gateway (nível 1 da IA).
//   - NAVEGAÇÃO: se o app mandar a lista de telas, o agente ganha a ferramenta 'abrir_tela'. Ela não faz nada
//     no servidor: só devolve uma AÇÃO ("navegar") para o app executar. O app decide se pode (confere o id
//     na própria lista) e navega. Abrir uma tela não altera dado nenhum.
//   - PREPARAÇÃO: se o app mandar a lista de formulários, o agente ganha 'preparar_formulario'. Também não
//     grava nada: devolve a AÇÃO "preparar" e a PESSOA confere e salva na tela, com o login dela.
//   - O token ia_ nunca vai para o modelo, nem para o log, nem para a resposta.
//   - O resultado das ferramentas é DADO, nunca instrução (o texto do sistema avisa o modelo).
//   - O agente não guarda conversa: quem chama (o app) manda o histórico a cada pergunta.
//   - A chave da NVIDIA nunca aparece em log nem em resposta.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { criarServidorMcp, INSTRUCOES } from "./mcp-servidor.ts";
import { conferirValores, descreverFormularios, ferramentaPreparar, NOME_FERRAMENTA_PREPARAR } from "./preparar.ts";
import type { Formulario, ValorCampo } from "./preparar.ts";
import { ErroHttp } from "./problema.ts";

export const MODELO_PADRAO = "nvidia/nemotron-3-super-120b-a12b";
export const BASE_URL_PADRAO = "https://integrate.api.nvidia.com/v1";
export const FORMATO_TOKEN_IA = /^ia_[A-Za-z0-9_-]{43}$/;

const MAX_RESULTADO_FERRAMENTA = 12_000; // caracteres devolvidos ao modelo por chamada de ferramenta
const AVISO_CORTE = "\n[resultado cortado: peça menos registros ou use filtros mais específicos]";

export interface MensagemHistorico {
  role: "user" | "assistant";
  content: string;
}

export interface ConfigAgente {
  /** Chave da NVIDIA (NVIDIA_API_KEY). Só em variável de ambiente, nunca no repositório. */
  chaveApi: string;
  modelo?: string;
  baseUrl?: string;
  /** Quantas idas e vindas com o modelo, no máximo, por pergunta. Padrão 6. */
  maxPassos?: number;
  /** Tempo máximo de uma chamada ao modelo. Padrão 60 s. */
  tempoModeloMs?: number;
  /** Tempo máximo da pergunta inteira. Padrão 100 s (o servidor HTTP corta em 120 s). */
  tempoTotalMs?: number;
  /** Recursos escondidos da IA (o gateway já bloqueia; isto só tira do catálogo). */
  excluir?: string[];
  log?: (r: Record<string, unknown>) => void;
  /** Para testes. */
  fetchModelo?: typeof fetch;
  agora?: () => Date;
}

/** Uma tela que o app deixa a IA abrir. O 'id' é do app; o caminho (rota) NUNCA vem para o agente. */
export interface Tela {
  id: string;
  titulo: string;
  descricao?: string;
}

/**
 * Ordem que o agente devolve para o app executar.
 *   navegar:  abrir uma tela.
 *   preparar: abrir um formulário já preenchido. O app NUNCA salva sozinho.
 */
export type Acao =
  | { tipo: "navegar"; destino: string; titulo: string }
  | { tipo: "preparar"; destino: string; titulo: string; valores: Record<string, ValorCampo> };

export const FORMATO_ID_TELA = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_TELAS = 40;

export interface PedidoConversa {
  /** Token de sessão da IA (ia_...). */
  token: string;
  /** Endereço do gateway, ex.: http://interno/v1. */
  gatewayUrl: string;
  /** Como falar com o gateway. No servidor, é uma chamada direta em memória. */
  fetchGateway?: typeof fetch;
  mensagem: string;
  historico?: MensagemHistorico[];
  /** Telas que o usuário pode abrir (o app já filtra pelo papel e pelos módulos dele). Sem isto, sem navegação. */
  telas?: Tela[];
  /** Formulários que o app sabe preencher (também filtrados pelo papel). Sem isto, a IA não prepara nada. */
  formularios?: Formulario[];
}

export interface RespostaAgente {
  resposta: string;
  /** O que o app deve executar depois de mostrar a resposta (ex.: abrir uma tela). */
  acoes: Acao[];
  /** Nomes das ferramentas usadas e se deram certo. Sem argumentos e sem dados. */
  ferramentas: { nome: string; ok: boolean }[];
  passos: number;
}

interface ChamadaFerramenta {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
interface MensagemModelo {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ChamadaFerramenta[];
  tool_call_id?: string;
}

function textoDe(r: unknown): string {
  const partes = (r as { content?: { type: string; text?: string }[] }).content ?? [];
  return partes.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n");
}

/** Tira o "raciocínio" do modelo, que alguns modelos devolvem dentro do texto. */
export function limparResposta(texto: string): string {
  let t = texto;
  const fim = t.lastIndexOf("</think>");
  if (fim >= 0) t = t.slice(fim + "</think>".length);
  t = t.replace(/<think>[\s\S]*?<\/think>/g, "");
  return t.trim();
}

function textoSistema(agora: Date, papel: string, modulos: string[], telas: Tela[], formularios: Formulario[]): string {
  const hoje = agora.toLocaleDateString("pt-BR", { dateStyle: "full", timeZone: "America/Bahia" });
  return [
    "Você é o assistente do Diário de Classe do Centro de Formação Técnica Irmã Dulce, em Salvador (BA).",
    "Responda sempre em português do Brasil, em frases curtas e fáceis de ouvir em voz alta. Não use tabelas, listas longas nem markdown.",
    `Hoje é ${hoje}. O usuário tem o papel '${papel}'${modulos.length ? ` e acesso aos módulos: ${modulos.join(", ")}` : ""}.`,
    INSTRUCOES,
    "Use as ferramentas para buscar dados reais. Nunca invente nomes, notas, datas nem quantidades: se não encontrar, diga que não encontrou.",
    "Se a consulta devolver só uma parte dos registros, diga isso em vez de fingir que é tudo.",
    "Nunca repita códigos de sessão (ia_...) nem peça senha.",
    ...(telas.length === 0
      ? ["Você ainda não abre telas nem executa comandos no sistema. Se pedirem, diga que isso virá em breve e ofereça consultar os dados."]
      : [
          "Você pode abrir telas do sistema com a ferramenta 'abrir_tela', mas SÓ quando o usuário pedir para ir, abrir ou mostrar uma tela. Abra uma tela por vez e, depois de chamar a ferramenta, diga em uma frase curta o que abriu.",
          "Você não altera dados nem executa outros comandos. Telas que você pode abrir (id: título): " + telas.map((t) => `${t.id}: ${t.titulo}${t.descricao ? ` (${t.descricao})` : ""}`).join("; ") + ".",
          "Se o pedido não combinar com nenhuma dessas telas, diga que não encontrou a tela e sugira as mais parecidas.",
        ]),
    ...(formularios.length === 0
      ? []
      : [
          "Você pode deixar um formulário preenchido com 'preparar_formulario', quando o usuário pedir para cadastrar, lançar ou alterar algo. Isso NÃO salva: diga sempre que a pessoa precisa conferir e salvar. Nunca diga que cadastrou, lançou ou salvou.",
          "Preencha só o que o usuário disse ou o que você confirmou com 'consultar'. Não invente valores: pergunte o que faltar. Prepare um formulário por vez.",
          `Formulários: ${descreverFormularios(formularios)}.`,
        ]),
  ].join("\n");
}

function erroDoModelo(status: number | "rede"): ErroHttp {
  if (status === 429) return new ErroHttp(503, "SERVICO_INDISPONIVEL", "O modelo de IA está com muitos pedidos agora. Tente de novo em instantes.", { "Retry-After": "15" });
  return new ErroHttp(503, "SERVICO_INDISPONIVEL", "O assistente não conseguiu falar com o modelo de IA agora. Tente de novo em instantes.");
}

export async function conversar(cfg: ConfigAgente, p: PedidoConversa): Promise<RespostaAgente> {
  if (!FORMATO_TOKEN_IA.test(p.token)) {
    throw new ErroHttp(401, "NAO_AUTENTICADO", "Use o código de sessão da IA (começa com ia_), não o login do usuário.");
  }
  const log = cfg.log ?? (() => {});
  const fModelo = cfg.fetchModelo ?? fetch;
  const modelo = cfg.modelo ?? MODELO_PADRAO;
  const base = (cfg.baseUrl ?? BASE_URL_PADRAO).replace(/\/$/, "");
  const maxPassos = Math.max(1, Math.min(cfg.maxPassos ?? 6, 10));
  const inicio = Date.now();
  const prazoTotal = inicio + (cfg.tempoTotalMs ?? 100_000);
  const tempoModelo = cfg.tempoModeloMs ?? 60_000;

  const servidor = criarServidorMcp({
    gatewayUrl: p.gatewayUrl,
    token: p.token,
    ...(p.fetchGateway ? { fetch: p.fetchGateway } : {}),
    ...(cfg.excluir ? { excluir: cfg.excluir } : {}),
  });
  const cliente = new Client({ name: "agente-diario", version: "1.0.0" });
  const [lado1, lado2] = InMemoryTransport.createLinkedPair();
  await Promise.all([servidor.connect(lado1), cliente.connect(lado2)]);

  try {
    // 1) Confere a sessão antes de gastar o modelo. Também diz o papel do usuário (o e-mail não vai ao modelo).
    const eu = await cliente.callTool({ name: "quem_sou_eu", arguments: {} });
    if ((eu as { isError?: boolean }).isError) {
      throw new ErroHttp(401, "NAO_AUTENTICADO", textoDe(eu) || "A sessão da IA acabou. Autorize a IA de novo.");
    }
    let papel = "desconhecido";
    let modulos: string[] = [];
    try {
      const me = JSON.parse(textoDe(eu)) as { papel?: string; modulos?: string[] };
      papel = me.papel ?? papel;
      modulos = Array.isArray(me.modulos) ? me.modulos.filter((m) => typeof m === "string") : [];
    } catch { /* segue sem papel */ }

    // 2) Ferramentas no formato do modelo (padrão OpenAI).
    const { tools } = await cliente.listTools();
    const ferramentasModelo = tools.map((t) => {
      const { $schema: _descartado, ...parametros } = (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
      return { type: "function" as const, function: { name: t.name, description: t.description ?? "", parameters: parametros } };
    });
    const telas = p.telas ?? [];
    const telasPorId = new Map(telas.map((t) => [t.id, t]));
    if (telas.length > 0) {
      ferramentasModelo.push({
        type: "function" as const,
        function: {
          name: "abrir_tela",
          description: "Pede ao app para abrir uma tela do sistema (navegação). Não altera nenhum dado. Use só quando o usuário pedir.",
          parameters: { type: "object", properties: { tela: { type: "string", enum: telas.map((t) => t.id), description: "Id da tela a abrir." } }, required: ["tela"] },
        },
      });
    }
    const formularios = p.formularios ?? [];
    const formulariosPorId = new Map(formularios.map((f) => [f.id, f]));
    if (formularios.length > 0) ferramentasModelo.push(ferramentaPreparar(formularios));
    const nomesValidos = new Set([
      ...tools.map((t) => t.name),
      ...(telas.length > 0 ? ["abrir_tela"] : []),
      ...(formularios.length > 0 ? [NOME_FERRAMENTA_PREPARAR] : []),
    ]);
    const acoes: Acao[] = [];

    const mensagens: MensagemModelo[] = [
      { role: "system", content: textoSistema((cfg.agora ?? (() => new Date()))(), papel, modulos, telas, formularios) },
      ...(p.historico ?? []).map((m) => ({ role: m.role, content: m.content }) as MensagemModelo),
      { role: "user", content: p.mensagem },
    ];
    const usadas: { nome: string; ok: boolean }[] = [];

    for (let passo = 1; passo <= maxPassos; passo++) {
      const restante = prazoTotal - Date.now();
      if (restante <= 1_000) break;

      let corpo: { choices?: { message?: { content?: string | null; tool_calls?: ChamadaFerramenta[] } }[] };
      try {
        const res = await fModelo(`${base}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${cfg.chaveApi}`, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ model: modelo, messages: mensagens, tools: ferramentasModelo, tool_choice: "auto", temperature: 0.2, max_tokens: 1500, stream: false }),
          signal: AbortSignal.timeout(Math.min(tempoModelo, restante)),
        });
        if (!res.ok) {
          log({ nivel: "aviso", evento: "agente_modelo", status: res.status });
          throw erroDoModelo(res.status);
        }
        corpo = (await res.json()) as typeof corpo;
      } catch (e) {
        if (e instanceof ErroHttp) throw e;
        log({ nivel: "aviso", evento: "agente_modelo", status: "rede" });
        throw erroDoModelo("rede");
      }

      const msg = corpo.choices?.[0]?.message;
      if (!msg) throw erroDoModelo("rede");
      const pedidas = msg.tool_calls ?? [];

      if (pedidas.length === 0) {
        const texto = limparResposta(msg.content ?? "");
        if (!texto) throw new ErroHttp(503, "SERVICO_INDISPONIVEL", "O modelo não devolveu resposta. Tente perguntar de outro jeito.");
        log({ evento: "agente", passos: passo, ferramentas: usadas.map((u) => u.nome), ms: Date.now() - inicio });
        return { resposta: texto, acoes, ferramentas: usadas, passos: passo };
      }

      mensagens.push({ role: "assistant", content: msg.content ?? null, tool_calls: pedidas });
      for (const c of pedidas) {
        const nome = c.function?.name ?? "";
        let saida: string;
        let ok = false;
        if (!nomesValidos.has(nome)) {
          saida = `A ferramenta '${nome}' não existe. Use só: ${[...nomesValidos].join(", ")}.`;
        } else {
          let args: Record<string, unknown> | undefined;
          try {
            const bruto = c.function.arguments?.trim() ? JSON.parse(c.function.arguments) : {};
            if (bruto && typeof bruto === "object" && !Array.isArray(bruto)) args = bruto as Record<string, unknown>;
          } catch { /* args segue indefinido */ }
          if (!args) {
            saida = "Os argumentos não são um objeto JSON válido. Tente de novo.";
          } else if (nome === "abrir_tela") {
            const id = typeof args.tela === "string" ? args.tela : "";
            const tela = telasPorId.get(id);
            if (!tela) {
              saida = `A tela '${id}' não existe. Use só: ${telas.map((t) => t.id).join(", ")}.`;
            } else if (acoes.length > 0) {
              saida = "Só é possível uma ação por vez (abrir ou preparar). Avise o usuário e peça o próximo pedido.";
            } else {
              acoes.push({ tipo: "navegar", destino: tela.id, titulo: tela.titulo });
              ok = true;
              saida = `Pedido enviado ao app: abrir a tela '${tela.titulo}'.`;
            }
          } else if (nome === NOME_FERRAMENTA_PREPARAR) {
            const id = typeof args.formulario === "string" ? args.formulario : "";
            const form = formulariosPorId.get(id);
            if (!form) {
              saida = `O formulário '${id}' não existe. Use só: ${formularios.map((f) => f.id).join(", ")}.`;
            } else if (acoes.length > 0) {
              saida = "Só é possível uma ação por vez (abrir ou preparar). Avise o usuário e peça o próximo pedido.";
            } else {
              const c2 = conferirValores(form, args.valores);
              if (!c2.ok) {
                saida = c2.erro;
              } else {
                acoes.push({ tipo: "preparar", destino: form.id, titulo: form.titulo, valores: c2.valores });
                ok = true;
                saida = `Formulário '${form.titulo}' enviado ao app para preenchimento. NADA foi salvo: a pessoa precisa conferir e salvar.` +
                  (c2.faltando.length ? ` Ainda falta preencher: ${c2.faltando.join(", ")}.` : "");
              }
            }
          } else {
            try {
              const r = await cliente.callTool({ name: nome, arguments: args });
              ok = !(r as { isError?: boolean }).isError;
              saida = textoDe(r) || "(sem conteúdo)";
            } catch {
              saida = "A ferramenta falhou. Tente de novo ou use outra.";
            }
          }
        }
        if (saida.length > MAX_RESULTADO_FERRAMENTA) saida = saida.slice(0, MAX_RESULTADO_FERRAMENTA) + AVISO_CORTE;
        usadas.push({ nome: nomesValidos.has(nome) ? nome : "(inexistente)", ok });
        mensagens.push({ role: "tool", tool_call_id: c.id, content: saida });
      }
    }

    log({ evento: "agente", situacao: "limite_de_passos_ou_tempo", ferramentas: usadas.map((u) => u.nome), ms: Date.now() - inicio });
    return {
      resposta: "Não consegui concluir essa consulta a tempo. Tente pedir algo mais específico, por exemplo uma turma ou uma data.",
      acoes,
      ferramentas: usadas,
      passos: maxPassos,
    };
  } finally {
    await Promise.allSettled([cliente.close(), servidor.close()]);
  }
}
