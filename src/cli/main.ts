import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command, CommanderError } from 'commander';
import { createDiamindApp, type DiamindApp } from '../app.js';
import { loadConfig, type AppConfig } from '../config.js';
import { AppError } from '../shared/errors.js';
import { findProvider } from '../providers/service.js';
import { loadProjectConfig } from '../projects/project-config.js';
import type { AgentMode } from '../tools/types.js';
import { LinePrompt, TerminalPrompt } from './editor.js';
import { JsonRunCollector, TerminalRenderer } from './render.js';
import { buildPermissionsForWorkspace, executeTurn, getOrCreateSession, runInteractive } from './repl.js';

export interface CliOptions {
  provider?: string;
  model?: string;
  session?: string;
  workspace?: string;
  workspaceRoot?: string;
  newSession?: boolean;
  mode?: string;
  yes?: boolean;
  print?: string;
  outputFormat?: string;
}

type CliRun = (prompt: string | undefined, options: CliOptions) => Promise<number>;

export function createProgram(version: string, run: CliRun): Command {
  const program = new Command();
  program
    .name('ombud')
    .description('Ombud — Leafole AI Coding Agent no terminal.')
    .version(version)
    .argument('[prompt...]', 'Tarefa para o agente executar e sair (modo não interativo)')
    .option('--provider <nome-ou-id>', 'Provedor a usar nesta invocação (nome ou id)')
    .option('--model <id>', 'Modelo a usar nesta invocação')
    .option('--session <id>', 'Continuar uma conversa existente pelo id')
    .option('--workspace <caminho>', 'Workspace autorizado (relativo à raiz ou absoluto dentro dela)')
    .option('--workspace-root <caminho>', 'Autorizar explicitamente este diretório como raiz de workspaces nesta invocação (ex.: a raiz do projeto)')
    .option('--new-session', 'Começar uma nova conversa em vez de continuar a última')
    .option('--mode <plan|build>', 'Modo inicial: plan (somente leitura) ou build')
    .option('--yes', 'Aprovar automaticamente permissões "ask" nesta invocação')
    .option('-p, --print <prompt>', 'Executar uma tarefa e sair (modo não interativo)')
    .option('--output-format <formato>', 'Formato de saída não interativo: text (padrão) ou json')
    .addHelpText(
      'after',
      `
Exemplos:
  ombud                                  abre a sessão interativa
  ombud --provider openrouter            sessão interativa com o provedor OpenRouter
  ombud --model gpt-4.1-mini            sessão interativa com outro modelo
  ombud "Analise este projeto"           executa a tarefa e sai
  ombud --workspace meu-projeto "rode os testes"

Na sessão interativa, use /help para ver comandos como /provider add,
/providers, /model, /sessions, /workspace e /tools.`,
    )
    .action(async (parts: string[], options: CliOptions) => {
      const positional = parts.join(' ').trim();
      const prompt = (options.print?.trim() ? options.print.trim() : positional) || undefined;
      process.exitCode = await run(prompt, options);
    });
  return program;
}

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch (error) {
      process.stderr.write(`[ombud] não foi possível carregar .env: ${(error as Error).message}\n`);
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
    if (options.mode !== undefined && options.mode !== 'plan' && options.mode !== 'build') {
      process.stderr.write(`Modo inválido: ${options.mode}. Use plan ou build.\n`);
      return 2;
    }
    if (options.outputFormat !== undefined && options.outputFormat !== 'text' && options.outputFormat !== 'json') {
      process.stderr.write(`Formato de saída inválido: ${options.outputFormat}. Use text ou json.\n`);
      return 2;
    }
    if (options.workspaceRoot) {
      const resolvedRoot = path.resolve(process.cwd(), options.workspaceRoot);
      let rootStat: fs.Stats;
      try {
        rootStat = fs.statSync(resolvedRoot);
      } catch {
        process.stderr.write(`Raiz de workspace inexistente: ${options.workspaceRoot}\n`);
        return 2;
      }
      if (!rootStat.isDirectory()) {
        process.stderr.write(`Raiz de workspace não é um diretório: ${options.workspaceRoot}\n`);
        return 2;
      }
      // Autorização explícita por invocação: esta flag substitui a raiz padrão
      // (OMBUD_WORKSPACES_ROOT/./workspace) somente para esta execução.
      config = { ...config, workspacesRoot: resolvedRoot };
    }
    app = await createDiamindApp({ config, logger });

    let providerIdOverride: string | undefined;
    if (options.provider) {
      const { providers } = app.providerService.listPublic();
      const found = findProvider(providers, options.provider);
      if (!found) {
        const available = providers.map((provider) => provider.name).join(', ') || 'nenhum';
        process.stderr.write(`Provedor não encontrado: ${options.provider}\nProvedores disponíveis: ${available}\n`);
        process.stderr.write('Cadastre com `ombud` interativo e /provider add.\n');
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

    try {
      await loadProjectConfig(sessionWorkspaceRoot);
    } catch (error) {
      process.stderr.write(`${error instanceof AppError ? error.message : (error as Error).message}\n`);
      return 2;
    }

    const runMode = (options.mode as AgentMode | undefined) ?? undefined;
    const effectivePermissions = await buildPermissionsForWorkspace(app, sessionWorkspaceRoot);

    if (prompt) {
      const useJson = options.outputFormat === 'json';
      const collector = useJson ? new JsonRunCollector() : null;
      const renderer = collector ?? new TerminalRenderer({ output: process.stdout, statusOutput: process.stderr });

      let rl: ReturnType<typeof createInterface> | undefined;
      let approver: ((request: { toolName: string; title: string; argumentsPreview: string }) => Promise<boolean>) | undefined;
      if (options.yes === true) {
        approver = async () => true;
      } else if (!useJson && process.stdin.isTTY) {
        rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
        approver = async (request) => {
          try {
            const answer = await rl!.question(`\nPermitir ${request.toolName} — ${request.title}? [s/N]: `);
            return /^[sSyY]/.test(answer.trim());
          } catch {
            return false;
          }
        };
      }

      let outcome;
      try {
        outcome = await executeTurn({
          app,
          sessionId: session.id,
          content: prompt,
          renderer,
          mode: runMode,
          permissions: effectivePermissions,
          requestPermission: approver,
        });
      } finally {
        rl?.close();
        renderer.dispose();
      }

      if (useJson && collector) {
        process.stdout.write(
          `${JSON.stringify({
            outcome,
            sessionId: session.id,
            runId: collector.runId,
            finalText: collector.finalText,
            tools: collector.tools,
            ...(collector.errorMessage ? { error: collector.errorMessage } : {}),
          })}\n`,
        );
      }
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
          initialMode: runMode,
          modeExplicit: runMode !== undefined,
          autoApprove: options.yes === true,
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
        initialMode: runMode,
        modeExplicit: runMode !== undefined,
        autoApprove: options.yes === true,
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
