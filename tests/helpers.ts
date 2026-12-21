import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createDiamindApp, type DiamindApp } from '../src/app.js';
import { ProviderError } from '../src/providers/errors.js';
import type {
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderTestResult,
  ResolvedProviderConfig,
} from '../src/providers/types/index.js';
import { WorkspaceFS } from '../src/security/workspace.js';
import { defaultPermissions, type PermissionApprover, type PermissionPolicy } from '../src/permissions/permissions.js';
import type { ToolContext } from '../src/tools/types.js';
import type { CommandOutputRecord } from '../src/tools/terminal/types.js';

export const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface TempEnv {
  base: string;
  workspacesRoot: string;
  workspace: string;
  dataDir: string;
  cleanup(): Promise<void>;
}

export async function createTempEnv(workspaceName = 'demo'): Promise<TempEnv> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'diamind-test-'));
  const workspacesRoot = path.join(base, 'workspaces');
  const workspace = path.join(workspacesRoot, workspaceName);
  await fs.mkdir(workspace, { recursive: true });
  const dataDir = path.join(base, 'data');
  return {
    base,
    workspacesRoot,
    workspace,
    dataDir,
    async cleanup() {
      await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export function testConfig(env: TempEnv, overrides: Partial<AppConfig> = {}): AppConfig {
  const config = loadConfig(
    {
      DIAMIND_DATA_DIR: env.dataDir,
      DIAMIND_WORKSPACES_ROOT: env.workspacesRoot,
      DIAMIND_TERMINAL_MODE: 'host',
      DIAMIND_PORT: '0',
      DIAMIND_PROVIDER_TIMEOUT_MS: '10000',
      DIAMIND_COMMAND_TIMEOUT_MS: '10000',
    },
    os.tmpdir(),
  );
  return { ...config, ...overrides };
}

export async function createTestApp(env: TempEnv, overrides: Partial<AppConfig> = {}): Promise<DiamindApp> {
  return createDiamindApp({ config: testConfig(env, overrides), logger: silentLogger });
}

export async function createProviderViaService(
  app: DiamindApp,
  input: Record<string, unknown> = {},
): Promise<ReturnType<DiamindApp['providerService']['create']>> {
  return app.providerService.create({
    name: 'Fake',
    adapter: 'fake',
    baseUrl: 'https://fake.example/v1',
    modelId: 'fake-model',
    stream: false,
    apiKey: 'fake-key',
    params: {},
    ...input,
  });
}

export interface ToolContextHarness {
  ctx: ToolContext;
  fs: WorkspaceFS;
  outputs: Map<string, CommandOutputRecord>;
}

export function makeToolContext(
  app: DiamindApp,
  workspaceRoot: string,
  options: {
    signal?: AbortSignal;
    statuses?: string[];
    mode?: ToolContext['mode'];
    permissions?: PermissionPolicy;
    requestPermission?: PermissionApprover;
    allowedTools?: string[];
    delegationDepth?: number;
    sessionId?: string;
  } = {},
): ToolContextHarness {
  const fs = new WorkspaceFS(workspaceRoot);
  const outputs = new Map<string, CommandOutputRecord>();
  const ctx: ToolContext = {
    workspaceRoot,
    workspaceName: path.basename(workspaceRoot),
    sessionId: options.sessionId ?? 'session-test',
    fs,
    runId: 'run-test',
    signal: options.signal ?? new AbortController().signal,
    config: app.config,
    terminal: app.terminal,
    mode: options.mode ?? 'build',
    permissions: options.permissions ?? defaultPermissions(),
    lsp: app.lsp,
    allowedTools: options.allowedTools ? new Set(options.allowedTools) : undefined,
    delegationDepth: options.delegationDepth ?? 0,
    requestPermission: options.requestPermission ?? (async () => true),
    registerCommandOutput: (output) => {
      outputs.set(output.executionId, output);
    },
    getCommandOutput: (executionId?: string) => {
      if (executionId) return outputs.get(executionId);
      const values = [...outputs.values()];
      return values.length > 0 ? values[values.length - 1] : undefined;
    },
    listCommandOutputs: () => [...outputs.values()],
    reportStatus: (_status, label) => {
      options.statuses?.push(label);
    },
  };
  return { ctx, fs, outputs };
}

type ScriptStep =
  | ChatResponse
  | Error
  | ((request: ChatRequest) => ChatResponse | Promise<ChatResponse>);

/** Adaptador roteirizado para testes: não faz rede e repete o último passo quando a lista acaba. */
export class ScriptedAdapter implements ProviderAdapter {
  readonly protocol = 'scripted';
  readonly calls: ChatRequest[] = [];
  readonly configs: ResolvedProviderConfig[] = [];
  private index = 0;

  constructor(private readonly script: ScriptStep[]) {
    if (script.length === 0) throw new Error('ScriptedAdapter precisa de pelo menos um passo.');
  }

  async chat(config: ResolvedProviderConfig, request: ChatRequest): Promise<ChatResponse> {
    this.configs.push(config);
    this.calls.push(request);
    const step = this.script[Math.min(this.index, this.script.length - 1)];
    this.index += 1;
    if (typeof step === 'function') return (step as (req: ChatRequest) => Promise<ChatResponse>)(request);
    if (step instanceof Error) throw step;
    return step;
  }

  async testConnection(): Promise<ProviderTestResult> {
    return { ok: true, message: 'ok (fake)', latencyMs: 1, method: 'chat', modelAvailable: true };
  }

  registerOn(app: DiamindApp, id = 'fake'): void {
    const service = app.providerService as unknown as { registry: { register(name: string, adapter: ProviderAdapter): void } };
    service.registry.register(id, this);
  }
}

export function textResponse(content: string): ChatResponse {
  return { content, toolCalls: [], finishReason: 'stop' };
}

export function toolResponse(name: string, args: Record<string, unknown>, content = ''): ChatResponse {
  return {
    content,
    toolCalls: [{ id: `call_${Math.random().toString(36).slice(2, 8)}`, name, arguments: JSON.stringify(args) }],
    finishReason: 'tool_calls',
  };
}

export function authError(): ProviderError {
  return new ProviderError('PROVIDER_AUTH_ERROR', 'Falha de autenticação no provedor (HTTP 401).', { status: 401 });
}

export function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}
