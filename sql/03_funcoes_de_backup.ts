// ETAPA 1 · PASSO 3 · Funções de servidor de backup
//
// Seis funções hoje exigem só login, sem checar o papel:
//   createBackupNow, listBackups, getBackupDownloadUrl,
//   setBackupSchedule, setBackupScheduleTime, restoreBackupNow
// (e getBackupSchedule, que o contrato v1 também reserva ao master).
//
// ESTE ARQUIVO É UM MODELO. Não vi o código do projeto, então adapte aos nomes reais.
// Se listarContasAdministrativas já checa o master, reaproveite a mesma checagem
// em vez de criar outra.

// 1) Checagem de master. Hoje o master é identificado por um e-mail fixo.
//    Guarde o e-mail numa variável de ambiente (MASTER_EMAIL) em vez de deixá-lo no código.
export function assertMaster(email: string | null | undefined): void {
  const master = process.env.MASTER_EMAIL?.trim().toLowerCase();
  if (!master || !email || email.trim().toLowerCase() !== master) {
    throw new Error("Acesso negado: operação exclusiva do master.");
  }
}

// 2) Validação do caminho do arquivo de backup (getBackupDownloadUrl e restoreBackupNow
//    aceitam hoje qualquer caminho).
export function caminhoBackupValido(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 200 &&
    !path.startsWith("/") &&
    !path.includes("..") &&
    /^[A-Za-z0-9._\-\/]+$/.test(path)
  );
}

// 3) O arquivo precisa existir no bucket "backups". `admin` é o cliente com chave de serviço.
export async function assertBackupExiste(
  admin: {
    storage: {
      from: (b: string) => {
        list: (
          dir: string,
          opts: { search: string; limit: number },
        ) => Promise<{ data: { name: string }[] | null; error: unknown }>;
      };
    };
  },
  path: string,
): Promise<void> {
  const i = path.lastIndexOf("/");
  const dir = i >= 0 ? path.slice(0, i) : "";
  const nome = i >= 0 ? path.slice(i + 1) : path;
  const { data, error } = await admin.storage
    .from("backups")
    .list(dir, { search: nome, limit: 100 });
  if (error || !data?.some((f) => f.name === nome)) {
    throw new Error("Backup não encontrado.");
  }
}

// COMO USAR (em cada uma das sete funções, logo no começo do handler):
//
//   assertMaster(context.claims?.email);        // ajuste ao que o contexto do projeto expõe
//
// Em getBackupDownloadUrl e restoreBackupNow, depois de validar a entrada:
//
//   if (!caminhoBackupValido(data.path)) throw new Error("Caminho inválido.");
//   await assertBackupExiste(supabaseAdmin, data.path);
//
// restoreBackupNow é a mais perigosa: sobrescreve dados. Enquanto o step-up do contrato v1
// não existir, exija ao menos o master e peça uma confirmação explícita na tela.
