import type { ZodTypeAny, z } from 'zod';
import type { AppConfig } from '../config.js';
import type { HookRunner } from '../hooks/types.js';
import type { PermissionApprover, PermissionPolicy } from '../permissions/permissions.js';
import type { LspService } from '../lsp/lsp-service.js';
import type { WorkspaceFS } from '../security/workspace.js';
import type { AgentStatus } from '../shared/types.js';
import type { TerminalExecutor } from './terminal/sandbox.js';
import type { CommandOutputRecord } from './terminal/types.js';

export type ToolAction = 'list' | 'read' | 'write' | 'edit' | 'search' | 'execute' | 'output' | 'inspect';

export type AgentMode = 'plan' | 'build';

export interface DelegateRequest {
  agent: string;
  task: string;
}

/** Host de delegação (implementado pelo AgentService; ver tools/agent/delegate). */
export interface DelegateHost {
  delegate(
    request: DelegateRequest,
    info: {
      depth: number;
      workspaceRoot: string;
      sessionId: string;
      signal: AbortSignal;
      requestPermission?: PermissionApprover;
      onProgress?: (label: string) => void;
    },
  ): Promise<Record<string, unknown>>;
}

export interface ToolContext {
  workspaceRoot: string;
  workspaceName: string;
  sessionId: string;
  fs: WorkspaceFS;
  runId: string;
  /** Sinal combinado do agente (cancelamento do usuário + timeout da ferramenta). */
  signal: AbortSignal;
  config: AppConfig;
  terminal: TerminalExecutor;
  mode: AgentMode;
  permissions: PermissionPolicy;
  /** Ferramentas permitidas ao agente atual (subagentes); undefined = todas. */
  allowedTools?: ReadonlySet<string>;
  /** Profundidade de delegação (0 = agente principal). */
  delegationDepth: number;
  requestPermission?: PermissionApprover;
  hooks?: HookRunner;
  lsp?: LspService;
  reportHook?: (event: string, message: string) => void;
  delegate?: DelegateHost;
  registerCommandOutput(output: CommandOutputRecord): void;
  getCommandOutput(executionId?: string): CommandOutputRecord | undefined;
  listCommandOutputs(): CommandOutputRecord[];
  reportStatus(status: AgentStatus, label: string): void;
}

export interface ToolDefinition<Schema extends ZodTypeAny = ZodTypeAny> {
  name: string;
  description: string;
  action: ToolAction;
  schema: Schema;
  /** Sobrescreve o timeout padrão de ferramenta, quando necessário. */
  timeoutMs?: number;
  /** Título curto e legível para a interface (não inclui segredos). */
  summarize(args: z.infer<Schema>): string;
  execute(args: z.infer<Schema>, ctx: ToolContext): Promise<Record<string, unknown>>;
}

export interface ToolErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export interface ToolExecutionOutcome {
  ok: boolean;
  /** Objeto serializado em JSON e devolvido ao modelo / salvo no histórico. */
  result: Record<string, unknown>;
  durationMs: number;
  action: ToolAction;
  title: string;
}
