import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { loadProjectConfig } from '../projects/project-config.js';
import type { TerminalExecutor } from '../tools/terminal/sandbox.js';
import type {
  HookAction,
  HookConfig,
  HookEventName,
  HookOutcome,
  HookRunner,
  HookRunnerContext,
  HookToolPayload,
} from './types.js';

interface CacheEntry {
  mtimeMs: number;
  fileName: string;
  hooks: HookConfig;
}

function expandTemplate(text: string, payload?: HookToolPayload | Record<string, unknown>): string {
  const record = (payload ?? {}) as Record<string, unknown>;
  const args = (record.args && typeof record.args === 'object' ? (record.args as Record<string, unknown>) : {}) as Record<string, unknown>;
  const replacements: Record<string, string> = {
    '{{tool}}': String(record.toolName ?? record.event ?? ''),
    '{{title}}': String(record.title ?? ''),
    '{{path}}': typeof args.path === 'string' ? args.path : '',
    '{{command}}': typeof args.command === 'string' ? args.command : '',
    '{{ok}}': record.ok === undefined ? '' : String(record.ok),
  };
  let output = text;
  for (const [token, value] of Object.entries(replacements)) {
    output = output.split(token).join(value);
  }
  return output;
}

/**
 * Hooks configurados em `ombud.json` (campo `hooks`; `diamind.json` legado é aceito).
 * - log/notify: viram notificações exibidas na CLI (não executam nada);
 * - command: executado pelo TerminalExecutor (allowlist do usuário + política
 *   de permissões da sessão; `ask` exige aprovação pelo approver);
 * - block: apenas em eventos `before.*`, veta a ferramenta.
 * Erros de leitura de config degradam para “sem hooks” (a CLI valida o
 * arquivo na abertura e reporta inválidos antes de executar tarefas).
 */
export class HookService implements HookRunner {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly terminal: TerminalExecutor) {}

  clearCache(workspaceRoot?: string): void {
    if (workspaceRoot) this.cache.delete(workspaceRoot);
    else this.cache.clear();
  }

  async hooksFor(workspaceRoot: string): Promise<HookConfig> {
    let mtimeMs = 0;
    let fileName = '';
    for (const name of ['ombud.json', 'diamind.json'] as const) {
      try {
        mtimeMs = (await fs.stat(path.join(workspaceRoot, name))).mtimeMs;
        fileName = name;
        break;
      } catch {
        // próximo candidato
      }
    }
    const cached = this.cache.get(workspaceRoot);
    if (cached && cached.mtimeMs === mtimeMs && cached.fileName === fileName) return cached.hooks;
    let hooks: HookConfig = {};
    try {
      const loaded = await loadProjectConfig(workspaceRoot);
      hooks = (loaded?.config.hooks as HookConfig | undefined) ?? {};
    } catch {
      hooks = {};
    }
    this.cache.set(workspaceRoot, { mtimeMs, fileName, hooks });
    return hooks;
  }

  async executeEvent(event: HookEventName, ctx: HookRunnerContext, payload?: Record<string, unknown>): Promise<HookOutcome> {
    return this.run(event, ctx, payload);
  }

  async beforeTool(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome> {
    return this.run('before.tool', ctx, payload as unknown as Record<string, unknown>);
  }

  async afterTool(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome> {
    return this.run('after.tool', ctx, payload as unknown as Record<string, unknown>);
  }

  async beforeWrite(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome> {
    return this.run('before.write', ctx, payload as unknown as Record<string, unknown>);
  }

  async afterWrite(ctx: HookRunnerContext, payload: HookToolPayload): Promise<HookOutcome> {
    return this.run('after.write', ctx, payload as unknown as Record<string, unknown>);
  }

  private async run(event: HookEventName, ctx: HookRunnerContext, payload?: Record<string, unknown>): Promise<HookOutcome> {
    const hooks = await this.hooksFor(ctx.workspaceRoot);
    const actions = hooks[event] ?? [];
    const notifications: string[] = [];
    let blockedReason: string | undefined;
    const toolName = typeof payload?.toolName === 'string' ? payload.toolName : undefined;

    for (const action of actions) {
      if (action.type === 'log' || action.type === 'notify') {
        notifications.push(expandTemplate(action.message, payload));
      } else if (action.type === 'block') {
        if (event.startsWith('before.') && (!action.whenTool || action.whenTool === toolName)) {
          blockedReason ??= expandTemplate(action.reason ?? `Bloqueado por hook (${event}).`, payload);
        }
      } else if (action.type === 'command') {
        notifications.push(await this.runCommand(action, ctx, payload));
      }
    }
    return { notifications, blockedReason };
  }

  private async runCommand(action: Extract<HookAction, { type: 'command' }>, ctx: HookRunnerContext, payload?: Record<string, unknown>): Promise<string> {
    const command = expandTemplate(action.command, payload);
    const decision = ctx.permissions.get('terminal.execute');
    if (decision === 'deny') return `hook (${command}): ignorado por permissão "deny"`;
    if (decision === 'ask') {
      let approved = false;
      if (ctx.requestPermission) {
        try {
          approved = await ctx.requestPermission({ toolName: 'terminal.execute', title: `Hook: ${command}`, argumentsPreview: command });
        } catch {
          approved = false;
        }
      }
      if (!approved) return `hook (${command}): não aprovado`;
    }
    try {
      const output = await this.terminal.run({
        executionId: `hook_${crypto.randomUUID()}`,
        command,
        cwdAbs: ctx.workspaceRoot,
        workspaceRoot: ctx.workspaceRoot,
        timeoutMs: action.timeoutMs ?? 15_000,
        signal: ctx.signal,
      });
      return `hook (${command}): exit ${output.exitCode ?? '?'} (${Math.round(output.durationMs)} ms)`;
    } catch (error) {
      return `hook (${command}): erro — ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}
