import type { PermissionApprover, PermissionPolicy } from '../permissions/permissions.js';

export const HOOK_EVENTS = [
  'session.start',
  'session.end',
  'before.tool',
  'after.tool',
  'before.write',
  'after.write',
  'before.compact',
  'after.compact',
  'task.complete',
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

export type HookAction =
  | { type: 'log'; message: string }
  | { type: 'notify'; message: string }
  | { type: 'command'; command: string; timeoutMs?: number }
  | { type: 'block'; reason?: string; whenTool?: string };

/** Ações configuradas por evento (em `diamind.json`, campo `hooks`). */
export type HookConfig = Partial<Record<HookEventName, HookAction[]>>;

export interface HookRunnerContext {
  workspaceRoot: string;
  sessionId: string;
  runId: string;
  signal: AbortSignal;
  permissions: PermissionPolicy;
  requestPermission?: PermissionApprover;
}

export interface HookToolPayload {
  toolName: string;
  title: string;
  args: Record<string, unknown>;
  ok?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface HookOutcome {
  notifications: string[];
  blockedReason?: string;
}

/** Interface estrutural consumida pelo registry/agente (implementada por HookService). */
export interface HookRunner {
  beforeTool?(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome>;
  afterTool?(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome>;
  beforeWrite?(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome>;
  afterWrite?(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome>;
  executeEvent?(event: HookEventName, ctx: HookRunnerContext, payload?: Record<string, unknown>): Promise<HookOutcome>;
}
