import fs from 'node:fs';
import path from 'node:path';
import { createDiamindApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  // Carrega .env local, se existir, sem sobrescrever variáveis já definidas no ambiente.
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch (error) {
      console.warn(`[diamind] não foi possível carregar .env: ${(error as Error).message}`);
    }
  }

  const config = loadConfig();
  const app = await createDiamindApp({ config });

  let address: { host: string; port: number; url: string };
  try {
    address = await app.listen();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      console.error(`[diamind] a porta ${config.port} já está em uso. Defina outra em DIAMIND_PORT.`);
    } else {
      console.error(`[diamind] falha ao iniciar o servidor: ${(error as Error).message}`);
    }
    await app.close();
    process.exitCode = 1;
    return;
  }

  const terminal = app.terminal.getStatus();
  console.log('');
  console.log('  ◆ Diamind — Leafole AI');
  console.log(`  Interface/API: ${address.url}`);
  console.log(`  Workspace autorizado: ${app.workspacePolicy.allowedRoot}`);
  console.log(`  Dados locais: ${config.dataDir}`);
  console.log(`  Terminal: ${terminal.label}${terminal.isolated ? ' (isolado)' : ' (sem isolamento de kernel)'}`);
  if (terminal.warning) console.log(`  Aviso: ${terminal.warning}`);
  console.log('');

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    console.log(`\n[diamind] ${signal} recebido; encerrando...`);
    void app
      .close()
      .catch((error) => console.error(`[diamind] erro ao encerrar: ${(error as Error).message}`))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[diamind] erro fatal na inicialização: ${(error as Error).message}`);
  process.exitCode = 1;
});
