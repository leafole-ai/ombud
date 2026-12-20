import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import type http from 'node:http';
import { AgentService, type AgentLogger } from './agent/core/agent-service.js';
import type { AppConfig } from './config.js';
import { openDatabase, type DiamindDatabase } from './database/database.js';
import { OpenAICompatibleAdapter } from './providers/openai-compatible/adapter.js';
import { ProviderRegistry } from './providers/registry.js';
import { ProviderService } from './providers/service.js';
import { CommandPolicy } from './security/command-policy.js';
import { SecretBox } from './security/secrets.js';
import { WorkspacePolicy } from './security/workspace.js';
import { createHttpServer } from './server/http.js';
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
  httpServer: http.Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
}

const consoleLogger: AgentLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

/**
 * Composição da aplicação: banco, cofre local, provedores, workspace,
 * terminal, ferramentas, agente e servidor HTTP. Usada tanto pelo entrypoint
 * quanto pelos testes de integração.
 */
export async function createDiamindApp(options: { config: AppConfig; logger?: AgentLogger }): Promise<DiamindApp> {
  const { config } = options;
  const logger = options.logger ?? consoleLogger;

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

    const httpServer = createHttpServer({
      config,
      logger,
      workspacePolicy,
      providerService,
      sessionService,
      runStore,
      toolRegistry,
      terminal,
      agentService,
    });

    let listening = false;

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
      httpServer,
      async listen(portOverride?: number, hostOverride?: string) {
        const port = portOverride ?? config.port;
        const host = hostOverride ?? config.host;
        if (!listening) {
          await new Promise<void>((resolve, reject) => {
            const onError = (error: Error): void => reject(error);
            httpServer.once('error', onError);
            httpServer.listen(port, host, () => {
              httpServer.removeListener('error', onError);
              resolve();
            });
          });
          listening = true;
        }
        const address = httpServer.address() as AddressInfo | null;
        const actualPort = address?.port ?? port;
        const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
        return { host, port: actualPort, url: `http://${displayHost}:${actualPort}` };
      },
      async close() {
        agentService.cancelAll();
        if (listening) {
          await new Promise<void>((resolve) => {
            httpServer.close(() => resolve());
            httpServer.closeIdleConnections?.();
            // Garante encerramento mesmo com conexões SSE/keep-alive pendentes.
            const timer = setTimeout(() => {
              httpServer.closeAllConnections?.();
              resolve();
            }, 1_000);
            timer.unref?.();
          });
          listening = false;
        }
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
