import fs from 'node:fs';
import path from 'node:path';
import { Command, CommanderError } from 'commander';
import { createDiamindApp, type DiamindApp } from '../app.js';
import { loadConfig, type AppConfig } from '../config.js';
import { AppError } from '../shared/errors.js';
import { findProvider } from '../providers/service.js';
import { LinePrompt, TerminalPrompt } from './editor.js';
import { TerminalRenderer } from './render.js';
import { executeTurn, getOrCreateSession, runInteractive } from './repl.js';

export interface CliOptions {
  provider?: string;
  model?: string;
  session?: string;
  workspace?: string;
  newSession?: boolean;
}

type CliRun = (prompt: string | undefined, options: CliOptions) => Promise<number>;

export function createProgram(version: string, run: CliRun): Command {
  const program = new Command();
  program
    .name('diamind')
    .description('Diamind — agente de programação da Leafole AI no terminal.')
    .version(version)
    .argument('[prompt...]', 'Tarefa para o agente executar e sair (modo não interativo)')
    .option('--provider <nome-ou-id>', 'Provedor a usar nesta invocação (nome ou id)')
    .option('--model <id>', 'Modelo a usar nesta invocação')
    .option('--session <id>', 'Continuar uma conversa existente pelo id')
    .option('--workspace <caminho>', 'Workspace autorizado (relativo à raiz ou absoluto dentro dela)')
    .option('--new-session', 'Começar uma nova conversa em vez de continuar a última')
    .addHelpText(
      'after',
      `
Exemplos:
  diamind                                  abre a sessão interativa
  diamind --provider openrouter            sessão interativa com o provedor OpenRouter
  diamind --model gpt-4.1-mini            sessão interativa com outro modelo
  diamind "Analise este projeto"           executa a tarefa e sai
  diamind --workspace meu-projeto "rode os testes"

Na sessão interativa, use /help para ver comandos como /provider add,
/providers, /model, /sessions, /workspace e /tools.`,
    )
    .action(async (parts: string[], options: CliOptions) => {
      const prompt = parts.join(' ').trim();
      process.exitCode = await run(prompt ? prompt : undefined, options);
    });
  return program;
}

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch (error) {
      process.stderr.write(`[diamind] não foi possível carregar .env: ${(error as Error).message}\n`);
    }
  }
}

async function runWithConfig(config: AppConfig, prompt: string | undefined, options: CliOptions): Promise<number> {
  const logger = {
    info: (message: string) => process.stderr.write(`${message}\n`),
    warn: (message: string) => process.stderr.write(`${message}\n`),
    error: (message: string) => process.stderr.write(`${message}\n`),
  };

  let app: DiamindApp | undefined;
  try {
    app = await createDiamindApp({ config, logger });

    let providerIdOverride: string | undefined;
    if (options.provider) {
      const { providers } = app.providerService.listPublic();
      const found = findProvider(providers, options.provider);
      if (!found) {
        const available = providers.map((provider) => provider.name).join(', ') || 'nenhum';
        process.stderr.write(`Provedor não encontrado: ${options.provider}\nProvedores disponíveis: ${available}\n`);
        process.stderr.write('Cadastre com `diamind` interativo e /provider add.\n');
        return 2;
      }
      providerIdOverride = found.id;
    }
    if (providerIdOverride || options.model) {
      app.agentService.setProviderOverrides({
        ...(providerIdOverride ? { providerId: providerIdOverride } : {}),
        ...(options.model ? { modelId: options.model } : {}),
      });
    }

    let workspaceRoot: string;
    try {
      workspaceRoot = await app.workspacePolicy.authorize(options.workspace ?? '.');
    } catch (error) {
      process.stderr.write(`${error instanceof AppError ? error.message : (error as Error).message}\n`);
      return 2;
    }

    let session;
    try {
      session = getOrCreateSession(app, workspaceRoot, options.session, options.newSession === true);
    } catch (error) {
      process.stderr.write(`${error instanceof AppError ? error.message : (error as Error).message}\n`);
      return 2;
    }

    let sessionWorkspaceRoot: string;
    try {
      sessionWorkspaceRoot = await app.workspacePolicy.reauthorize(session.workspacePath);
    } catch (error) {
      process.stderr.write(`${error instanceof AppError ? error.message : (error as Error).message}\n`);
      return 2;
    }

    if (prompt) {
      const renderer = new TerminalRenderer({ output: process.stdout, statusOutput: process.stderr });
      const outcome = await executeTurn({ app, sessionId: session.id, content: prompt, renderer });
      renderer.dispose();
      return outcome === 'completed' ? 0 : outcome === 'cancelled' ? 130 : 1;
    }

    const useTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (useTerminal) {
      const editor = new TerminalPrompt(process.stdin, process.stdout);
      editor.start();
      try {
        await runInteractive({
          app,
          io: editor,
          output: process.stdout,
          statusOutput: process.stderr,
          session,
          workspaceRoot: sessionWorkspaceRoot,
          providerIdOverride,
          modelIdOverride: options.model,
        });
      } finally {
        editor.stop();
      }
      return 0;
    }

    const lines = new LinePrompt(process.stdin, process.stdout);
    try {
      await runInteractive({
        app,
        io: lines,
        output: process.stdout,
        statusOutput: process.stderr,
        session,
        workspaceRoot: sessionWorkspaceRoot,
        providerIdOverride,
        modelIdOverride: options.model,
      });
    } finally {
      lines.close();
    }
    return 0;
  } catch (error) {
    process.stderr.write(`Erro: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await app?.close().catch(() => undefined);
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadLocalEnv();
  const config = loadConfig();
  const program = createProgram(config.version, (prompt, options) => runWithConfig(config, prompt, options));
  try {
    await program.parseAsync(argv, { from: 'user' });
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode ?? 1;
    }
    throw error;
  }
}
