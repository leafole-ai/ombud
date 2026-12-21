import fs from 'node:fs/promises';
import { AgentService, type AgentLogger } from './agent/core/agent-service.js';
import type { AppConfig } from './config.js';
import { openDatabase, type DiamindDatabase } from './database/database.js';
import { OpenAICompatibleAdapter } from './providers/openai-compatible/adapter.js';
import { ProviderRegistry } from './providers/registry.js';
import { ProviderService } from './providers/service.js';
import { CommandPolicy } from './security/command-policy.js';
import { SecretBox } from './security/secrets.js';
import { WorkspacePolicy, AUTHORIZED_ROOTS_SETTING_KEY } from './security/workspace.js';
import { RunStore } from './sessions/run-store.js';
import { SessionService } from './sessions/session-service.js';
import { SettingsStore } from './database/settings.js';
import { createToolRegistry } from './tools/builtins.js';
import type { DelegateHost } from './tools/types.js';
import { HookService } from './hooks/hook-service.js';
import { SnapshotService } from './snapshots/snapshot-service.js';
import { McpService, createMcpToolDefinition, mcpToolName, type McpToolDef } from './mcp/mcp-service.js';
import { LspService } from './lsp/lsp-service.js';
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
  snapshots: SnapshotService;
  hooks: HookService;
  settings: SettingsStore;
  mcp: McpService;
  lsp: LspService;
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
  const db = openDatabase(config.dbPath);

  try {
    const settings = new SettingsStore(db);
    const persistedRoots = settings.getJson<string[]>(AUTHORIZED_ROOTS_SETTING_KEY);
    const workspacePolicy = await WorkspacePolicy.create(
      config.workspacesRoot,
      Array.isArray(persistedRoots) ? persistedRoots.filter((root): root is string => typeof root === 'string') : [],
    );
    const secretBox = new SecretBox(config.secretKeyPath);

    const providerRegistry = new ProviderRegistry();
    providerRegistry.register('openai-compatible', new OpenAICompatibleAdapter());
    const providerService = new ProviderService(db, secretBox, providerRegistry);

    const sessionService = new SessionService(db);
    const runStore = new RunStore(db);
    const interrupted = runStore.markInterruptedRuns();
    if (interrupted > 0) logger.warn(`[ombud] ${interrupted} execução(ões) interrompida(s) no encerramento anterior foram marcadas como canceladas.`);

    const commandPolicy = new CommandPolicy(config.allowedCommands);
    const terminal = new TerminalExecutor(config, commandPolicy);
    await terminal.initialize();

    const toolRegistry = createToolRegistry(terminal);
    const snapshots = new SnapshotService();
    const hooks = new HookService(terminal);
    const lsp = new LspService();
    let mcpService: McpService;
    mcpService = new McpService(settings, (serverName: string, tools: McpToolDef[], registered: boolean) => {
      for (const tool of tools) {
        const name = mcpToolName(serverName, tool.name);
        if (registered) {
          if (toolRegistry.has(name)) toolRegistry.unregister(name);
          toolRegistry.register(createMcpToolDefinition(mcpService, serverName, tool));
        } else {
          toolRegistry.unregister(name);
        }
      }
    });
    const delegateHostRef: { current?: DelegateHost } = {};
    const agentService = new AgentService({
      config,
      providers: providerService,
      sessions: sessionService,
      runStore,
      tools: toolRegistry,
      workspacePolicy,
      terminal,
      logger,
      snapshots,
      hooks,
      settings,
      lsp,
      delegateHost: delegateHostRef,
    });

    delegateHostRef.current = {
      delegate: (request, info) => agentService.runDelegate(request, info),
    };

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
      snapshots,
      hooks,
      settings,
      mcp: mcpService,
      lsp,
      async close() {
        agentService.cancelAll();
        await Promise.allSettled([mcpService.stopAll(), lsp.stopAll()]);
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
