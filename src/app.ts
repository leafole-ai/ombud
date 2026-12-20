import fs from 'node:fs/promises';
import { AgentService, type AgentLogger } from './agent/core/agent-service.js';
import type { AppConfig } from './config.js';
import { openDatabase, type DiamindDatabase } from './database/database.js';
import { OpenAICompatibleAdapter } from './providers/openai-compatible/adapter.js';
import { ProviderRegistry } from './providers/registry.js';
import { ProviderService } from './providers/service.js';
import { CommandPolicy } from './security/command-policy.js';
import { SecretBox } from './security/secrets.js';
import { WorkspacePolicy } from './security/workspace.js';
import { RunStore } from './sessions/run-store.js';
import { SessionService } from './sessions/session-service.js';
import { createToolRegistry } from './tools/builtins.js';
import { TerminalExecutor } from './tools/terminal/sandbox.js';

export interface DiamindApp {
  config: AppConfig;
  db: DiamindDatabase;
  workspacePolicy: WorkspacePolicy;
  providerService: ProviderService;
  sessionService: SessionService;
  runStore: RunStore;
  terminal: TerminalExecutor;
  toolRegistry: ReturnType<typeof createToolRegistry>;
  agentService: AgentService;
  close(): Promise<void>;
}

const stderrLogger: AgentLogger = {
  info: (message) => console.error(message),
  warn: (message) => console.error(message),
  error: (message) => console.error(message),
};

/**
 * Composição da aplicação (sem apresentação): banco, cofre local, provedores,
 * workspace, terminal, ferramentas e agente. Usada pela CLI e pelos testes.
 */
export async function createDiamindApp(options: { config: AppConfig; logger?: AgentLogger }): Promise<DiamindApp> {
  const { config } = options;
  const logger = options.logger ?? stderrLogger;

  await fs.mkdir(config.dataDir, { recursive: true });
  const workspacePolicy = await WorkspacePolicy.create(config.workspacesRoot);
  const db = openDatabase(config.dbPath);

  try {
    const secretBox = new SecretBox(config.secretKeyPath);

    const providerRegistry = new ProviderRegistry();
    providerRegistry.register('openai-compatible', new OpenAICompatibleAdapter());
    const providerService = new ProviderService(db, secretBox, providerRegistry);

    const sessionService = new SessionService(db);
    const runStore = new RunStore(db);
    const interrupted = runStore.markInterruptedRuns();
    if (interrupted > 0) logger.warn(`[diamind] ${interrupted} execução(ões) interrompida(s) no encerramento anterior foram marcadas como canceladas.`);

    const commandPolicy = new CommandPolicy(config.allowedCommands);
    const terminal = new TerminalExecutor(config, commandPolicy);
    await terminal.initialize();

    const toolRegistry = createToolRegistry(terminal);
    const agentService = new AgentService({
      config,
      providers: providerService,
      sessions: sessionService,
      runStore,
      tools: toolRegistry,
      workspacePolicy,
      terminal,
      logger,
    });

    return {
      config,
      db,
      workspacePolicy,
      providerService,
      sessionService,
      runStore,
      terminal,
      toolRegistry,
      agentService,
      async close() {
        agentService.cancelAll();
        try {
          db.close();
        } catch {
          // Banco já fechado.
        }
      },
    };
  } catch (error) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw error;
  }
}
