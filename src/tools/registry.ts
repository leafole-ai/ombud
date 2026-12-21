import { zodToJsonSchema } from 'zod-to-json-schema';
import { AppError } from '../shared/errors.js';
import { defaultPermissions } from '../permissions/permissions.js';
import type { HookOutcome, HookRunnerContext, HookToolPayload } from '../hooks/types.js';
import { truncateText } from '../shared/types.js';
import type { ProviderToolDefinition } from '../providers/types/index.js';
import type { ToolAction, ToolContext, ToolDefinition, ToolExecutionOutcome } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRawArguments(rawArgs: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (isRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs !== 'string') throw new AppError('INVALID_ARGUMENTS', 'Os argumentos da ferramenta devem ser um objeto JSON.');
  const trimmed = rawArgs.trim();
  if (trimmed === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new AppError('INVALID_ARGUMENTS', 'Os argumentos da ferramenta não são um JSON válido.');
  }
  if (!isRecord(parsed)) throw new AppError('INVALID_ARGUMENTS', 'Os argumentos da ferramenta devem ser um objeto JSON.');
  return parsed;
}

function jsonSchemaFor(tool: ToolDefinition): Record<string, unknown> {
  const schema = zodToJsonSchema(tool.schema, {
    $refStrategy: 'none',
    target: 'jsonSchema7',
  }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

/**
 * Registro modular de ferramentas. Valida argumentos com Zod, aplica timeout,
 * captura erros e devolve sempre um resultado estruturado.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(tool.name)) {
      throw new Error(`Nome de ferramenta inválido: ${tool.name}`);
    }
    if (this.tools.has(tool.name)) throw new Error(`Ferramenta duplicada: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  definitions(): ProviderToolDefinition[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: jsonSchemaFor(tool),
    }));
  }

  describe(name: string, rawArgs?: string | Record<string, unknown>): { action: ToolAction; title: string } {
    const tool = this.tools.get(name);
    if (!tool) return { action: 'execute', title: name };
    try {
      const args = parseRawArguments(rawArgs);
      const parsed = tool.schema.safeParse(args);
      const title = parsed.success ? tool.summarize(parsed.data) : name;
      return { action: tool.action, title: title || name };
    } catch {
      return { action: tool.action, title: name };
    }
  }

  async execute(
    name: string,
    rawArgs: string | Record<string, unknown> | undefined,
    ctx: ToolContext,
  ): Promise<ToolExecutionOutcome> {
    const started = performance.now();
    const tool = this.tools.get(name);
    const describeFallback = (): { action: ToolAction; title: string } =>
      tool ? { action: tool.action, title: name } : { action: 'execute', title: name };

    const finish = (ok: boolean, result: Record<string, unknown>, info = describeFallback()): ToolExecutionOutcome => ({
      ok,
      result,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      action: info.action,
      title: info.title,
    });

    const fail = (code: string, message: string, details?: unknown, info = describeFallback()): ToolExecutionOutcome =>
      finish(false, { ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } }, info);

    if (!tool) {
      return fail('UNKNOWN_TOOL', `Ferramenta desconhecida: "${name}". Ferramentas disponíveis: ${this.names().join(', ')}.`);
    }

    let args: Record<string, unknown>;
    try {
      args = parseRawArguments(rawArgs);
    } catch (error) {
      return fail((error as AppError).code ?? 'INVALID_ARGUMENTS', (error as Error).message);
    }

    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({
        path: issue.path.join('.') || '(raiz)',
        message: issue.message,
      }));
      return fail('INVALID_ARGUMENTS', 'Argumentos inválidos para a ferramenta.', { issues });
    }

    let title = name;
    try {
      title = tool.summarize(parsed.data) || name;
    } catch {
      title = name;
    }
    const info = { action: tool.action, title };

    // Políticas aplicadas ANTES da execução (modo, agente, permissões, hooks).
    // As proteções internas das ferramentas (workspace, sensíveis, allowlist
    // do terminal) continuam valendo mesmo com permissão "allow".
    if (ctx.allowedTools && !ctx.allowedTools.has(name)) {
      return fail('TOOL_NOT_ALLOWED_FOR_AGENT', `A ferramenta "${name}" não está disponível para este agente especializado.`, undefined, info);
    }
    if (ctx.mode === 'plan' && (tool.action === 'write' || tool.action === 'edit' || tool.action === 'execute')) {
      return fail(
        'PERMISSION_DENIED_MODE',
        `Modo plan: "${name}" pode modificar arquivos ou produzir efeitos colaterais e foi bloqueada no backend. Investigue e planeje; use /mode build para implementar.`,
        undefined,
        info,
      );
    }

    const policy = ctx.permissions ?? defaultPermissions();
    const decision = policy.get(name);
    if (decision === 'deny') {
      return fail('PERMISSION_DENIED', `Permissão negada para "${name}" pela política atual.`, undefined, info);
    }
    if (decision === 'ask') {
      let approved = false;
      if (ctx.requestPermission) {
        try {
          const previewSource = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
          approved = await ctx.requestPermission({ toolName: name, title, argumentsPreview: truncateText(previewSource, 2000) });
        } catch {
          approved = false;
        }
      }
      if (!approved) {
        return fail('PERMISSION_DENIED_BY_USER', `A execução de "${name}" requer aprovação (permissão "ask") e não foi aprovada.`, undefined, info);
      }
    }

    const hookCtx: HookRunnerContext = {
      workspaceRoot: ctx.workspaceRoot,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      signal: ctx.signal,
      permissions: policy,
      requestPermission: ctx.requestPermission,
    };
    const hookPayload: HookToolPayload = { toolName: name, title, args: parsed.data as Record<string, unknown> };
    const isWriteTool = name === 'filesystem.write' || name === 'filesystem.edit';
    const reportNotifications = (event: string, outcome: HookOutcome): void => {
      for (const message of outcome.notifications) ctx.reportHook?.(event, message);
    };

    if (ctx.hooks) {
      try {
        if (ctx.hooks.beforeTool) {
          const outcome = await ctx.hooks.beforeTool(hookCtx, hookPayload);
          reportNotifications('before.tool', outcome);
          if (outcome.blockedReason) return fail('HOOK_BLOCKED', outcome.blockedReason, undefined, info);
        }
        if (isWriteTool && ctx.hooks.beforeWrite) {
          const outcome = await ctx.hooks.beforeWrite(hookCtx, hookPayload);
          reportNotifications('before.write', outcome);
          if (outcome.blockedReason) return fail('HOOK_BLOCKED', outcome.blockedReason, undefined, info);
        }
      } catch (error) {
        return fail('HOOK_ERROR', `Um hook "before" falhou e a ferramenta foi bloqueada por segurança: ${(error as Error).message}`, undefined, info);
      }
    }

    const timeoutMs = tool.timeoutMs ?? ctx.config.toolTimeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = AbortSignal.any([ctx.signal, timeoutSignal]);
    const toolCtx: ToolContext = { ...ctx, signal: combinedSignal };

    try {
      const data = await tool.execute(parsed.data, toolCtx);
      if (ctx.hooks) {
        try {
          const afterPayload: HookToolPayload = { ...hookPayload, ok: true };
          if (ctx.hooks.afterTool) reportNotifications('after.tool', await ctx.hooks.afterTool(hookCtx, afterPayload));
          if (isWriteTool && ctx.hooks.afterWrite) reportNotifications('after.write', await ctx.hooks.afterWrite(hookCtx, afterPayload));
        } catch {
          // Hooks "after" não revertem a ferramenta já executada.
        }
      }
      return finish(true, { ok: true, ...data }, info);
    } catch (error) {
      if (ctx.hooks) {
        try {
          const afterPayload: HookToolPayload = {
            ...hookPayload,
            ok: false,
            errorCode: error instanceof AppError ? error.code : undefined,
            errorMessage: error instanceof Error ? error.message : undefined,
          };
          if (ctx.hooks.afterTool) reportNotifications('after.tool', await ctx.hooks.afterTool(hookCtx, afterPayload));
          if (isWriteTool && ctx.hooks.afterWrite) reportNotifications('after.write', await ctx.hooks.afterWrite(hookCtx, afterPayload));
        } catch {
          // ignore: preserva o erro original da ferramenta
        }
      }
      if (ctx.signal.aborted) {
        return fail('OPERATION_CANCELLED', 'A operação foi cancelada.', undefined, info);
      }
      if (timeoutSignal.aborted) {
        return fail('TOOL_TIMEOUT', `A ferramenta excedeu o tempo limite de ${Math.round(timeoutMs / 1000)}s.`, undefined, info);
      }
      if (error instanceof AppError) {
        return fail(error.code, error.message, error.details, info);
      }
      const message = error instanceof Error ? error.message : 'Erro interno na ferramenta.';
      return fail('TOOL_INTERNAL_ERROR', `Erro interno ao executar a ferramenta: ${message}`, undefined, info);
    }
  }
}

export const jsonSchemaForTool = jsonSchemaFor;
