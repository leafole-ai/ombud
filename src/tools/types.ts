import type { ZodTypeAny, z } from 'zod';
import type { AppConfig } from '../config.js';
import type { WorkspaceFS } from '../security/workspace.js';
import type { AgentStatus } from '../shared/types.js';
import type { TerminalExecutor } from './terminal/sandbox.js';
import type { CommandOutputRecord } from './terminal/types.js';

export type ToolAction = 'list' | 'read' | 'write' | 'edit' | 'search' | 'execute' | 'output' | 'inspect';

export interface ToolContext {
  workspaceRoot: string;
  workspaceName: string;
  fs: WorkspaceFS;
  runId: string;
  /** Sinal combinado do agente (cancelamento do usuário + timeout da ferramenta). */
  signal: AbortSignal;
  config: AppConfig;
  terminal: TerminalExecutor;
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
