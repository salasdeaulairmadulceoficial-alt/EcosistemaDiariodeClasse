// Quais recursos a IA NÃO pode consultar, mesmo que o usuário possa.
//
// O padrão é conservador, de propósito: dados financeiros, a trilha de auditoria e os textos livres
// (anotações pedagógicas e backlog), que podem conter informação sensível escrita em linguagem natural,
// como saúde ou situação familiar. A pessoa continua vendo tudo normalmente.
// Quem decide liberar algum deles é o Luciano: veja IA_RECURSOS_BLOQUEADOS no LEIAME.

export const RECURSOS_SENSIVEIS_IA_PADRAO = [
  "folhas", "valores-hora", "valores-estagio", "contestacoes", "logs-preditivos", // financeiro
  "auditoria",                                                                     // trilha de auditoria
  "anotacoes", "backlog",                                                          // texto livre
];

/**
 * Lê a variável IA_RECURSOS_BLOQUEADOS (nomes separados por vírgula, sem a barra).
 * Ausente = a lista padrão. Vazia ("") = nenhum bloqueado.
 */
export function recursosBloqueadosDoAmbiente(valor: string | undefined): string[] {
  if (valor === undefined) return [...RECURSOS_SENSIVEIS_IA_PADRAO];
  return valor.split(",").map((x) => x.trim().replace(/^\//, "")).filter(Boolean);
}
