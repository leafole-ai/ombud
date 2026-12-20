import crypto from 'node:crypto';
import path from 'node:path';
import type { AppConfig } from '../../config.js';
import type { ProviderService } from '../../providers/service.js';
import type { ChatResponse, ProviderMessage, ResolvedProviderConfig } from '../../providers/types/index.js';
import type { WorkspacePolicy } from '../../security/workspace.js';
import { WorkspaceFS } from '../../security/workspace.js';
import { redactSecrets } from '../../security/redact.js';
import type { RunStore } from '../../sessions/run-store.js';
import type { SessionService } from '../../sessions/session-service.js';
import type { MessageRecord } from '../../sessions/types.js';
import { AppError } from '../../shared/errors.js';
import { truncateText, type AgentStatus, type ToolCall } from '../../shared/types.js';
import type { ToolContext, ToolExecutionOutcome } from '../../tools/types.js';
import type { CommandOutputRecord } from '../../tools/terminal/types.js';
import type { ToolRegistry } from '../../tools/registry.js';
import type { TerminalExecutor } from '../../tools/terminal/sandbox.js';
import type { SessionRecord } from '../../sessions/types.js';
import { buildContextMessages } from '../context/context-builder.js';
import { buildSystemPrompt } from '../prompts/system.js';
import type { AgentEvent, AgentEventEmitter, AgentProviderInfo } from './events.js';

const DEFAULT_TITLE = 'Nova conversa';
const MAX_USER_MESSAGE_CHARS = 50_000;

export interface AgentLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface AgentServiceDeps {
  config: AppConfig;
  providers: ProviderService;
  sessions: SessionService;
  runStore: RunStore;
  tools: ToolRegistry;
  workspacePolicy: WorkspacePolicy;
  terminal: TerminalExecutor;
  logger?: AgentLogger;
  providerIdOverride?: string;
  modelIdOverride?: string;
}

export interface RunnableInfo {
  session: SessionRecord;
  workspaceRoot: string;
  provider: ResolvedProviderConfig;
}

interface ActiveRun {
  controller: AbortController;
  sessionId: string;
}

const silentLogger: AgentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function deriveTitle(content: string): string {
  const cleaned = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return DEFAULT_TITLE;
  return truncateText(cleaned, 64, '…');
}

function toProviderMessage(message: MessageRecord): ProviderMessage {
  if (message.role === 'tool') {
    return {
      role: 'tool',
      content: message.content,
      toolCallId: message.toolCallId ?? undefined,
      name: message.name ?? undefined,
    };
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: message.content,
      ...(message.toolCalls && message.toolCalls.length > 0 ? { toolCalls: message.toolCalls } : {}),
    };
  }
  return { role: 'user', content: message.content };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ ok: false, error: { code: 'SERIALIZATION_ERROR', message: 'Não foi possível serializar o resultado.' } });
  }
}

/**
 * Limita o resultado de uma ferramenta ao orçamento de caracteres do modelo,
 * mantendo JSON válido. Campos de texto longos (stdout, stderr, content) são
 * reduzidos, preservando o final de saídas de comando (onde erros costumam
 * aparecer) e sinalizando claramente o truncamento.
 */
export function serializeToolResultForModel(result: Record<string, unknown>, maxChars: number): string {
  let json = safeStringify(result);
  if (json.length <= maxChars) return json;

  const clone: Record<string, unknown> = { ...result };
  const truncatedFields: string[] = [];
  const stringKeys = Object.keys(clone).filter((key) => typeof clone[key] === 'string' && (clone[key] as string).length > 600);
  if (stringKeys.length > 0) {
    const perField = Math.max(400, Math.floor((maxChars - 1_500) / stringKeys.length));
    for (const key of stringKeys) {
      const value = clone[key] as string;
      if (/stdout|stderr|tail|output/i.test(key)) {
        clone[key] = `[... truncado: exibindo o final ...]\n${value.slice(-perField)}`;
      } else {
        clone[key] = `${value.slice(0, perField)}\n… [truncado]`;
      }
      truncatedFields.push(key);
    }
    clone._truncated = true;
    clone._truncatedFields = truncatedFields;
    clone._truncationNote =
      'Resultado reduzido para caber no contexto do modelo. Para saídas de terminal, use terminal.output com o executionId para consultar outra parte.';
    json = safeStringify(clone);
    if (json.length <= maxChars) return json;
  }

  // Caso extremo (muitos campos ou estruturas aninhadas grandes): resumo válido.
  const fallbackBudget = Math.max(200, maxChars - 260);
  const summary = truncateText(json, fallbackBudget, '\n… [resumo truncado]');
  return JSON.stringify({
    ok: result.ok === true,
    _truncated: true,
    _truncationNote: 'Resultado grande demais; conteúdo parcial em "summary". Reduza o escopo da consulta (ex.: use intervalos de linhas, tailLines ou search mais específico).',
    summary,
  });
}

function statusForToolAction(action: ToolExecutionOutcome['action']): AgentStatus {
  switch (action) {
    case 'read':
    case 'list':
    case 'search':
    case 'inspect':
      return 'reading_file';
    case 'write':
    case 'edit':
      return 'modifying_file';
    case 'execute':
      return 'executing_command';
    case 'output':
      return 'awaiting_result';
    default:
      return 'executing_tool';
  }
}

/**
 * Núcleo do agente: coordena provedor, contexto, ferramentas, persistência,
 * timeout, cancelamento e limite de iterações.
 */
export class AgentService {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly logger: AgentLogger;
  private providerIdOverride: string | undefined;
  private modelIdOverride: string | undefined;

  constructor(private readonly deps: AgentServiceDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.providerIdOverride = deps.providerIdOverride;
    this.modelIdOverride = deps.modelIdOverride;
  }

  /**
   * Overrides por invocação (CLI `--provider`/`--model` e comandos `/provider`
   * e `/model`): não alteram o provedor persistido como ativo. Passe `null`
   * para limpar um override.
   */
  setProviderOverrides(patch: { providerId?: string | null; modelId?: string | null }): void {
    if (Object.prototype.hasOwnProperty.call(patch, 'providerId')) {
      this.providerIdOverride = patch.providerId ?? undefined;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'modelId')) {
      this.modelIdOverride = patch.modelId ?? undefined;
    }
  }

  getProviderOverrides(): { providerId?: string; modelId?: string } {
    return { providerId: this.providerIdOverride, modelId: this.modelIdOverride };
  }

  /** Valida se a sessão pode executar agora (workspace autorizado + provedor ativo). */
  async assertRunnable(sessionId: string): Promise<RunnableInfo> {
    const session = this.deps.sessions.require(sessionId);
    let workspaceRoot: string;
    try {
      workspaceRoot = await this.deps.workspacePolicy.reauthorize(session.workspacePath);
    } catch {
      throw new AppError(
        'WORKSPACE_NOT_AUTHORIZED',
        'O workspace associado a esta conversa não está mais autorizado. Crie uma nova conversa em um workspace permitido.',
      );
    }
    const resolvedProvider = this.deps.providers.getResolved(this.providerIdOverride);
    const provider = this.modelIdOverride ? { ...resolvedProvider, modelId: this.modelIdOverride } : resolvedProvider;
    return { session, workspaceRoot, provider };
  }

  isSessionRunning(sessionId: string): boolean {
    for (const run of this.activeRuns.values()) if (run.sessionId === sessionId) return true;
    return false;
  }

  cancel(runId: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  cancelSession(sessionId: string): number {
    let count = 0;
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId) {
        run.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  cancelAll(): void {
    for (const run of this.activeRuns.values()) run.controller.abort();
  }

  async run(input: {
    sessionId: string;
    userContent: string;
    emit: AgentEventEmitter;
    signal?: AbortSignal;
  }): Promise<void> {
    const content = typeof input.userContent === 'string' ? input.userContent.trim() : '';
    if (!content) throw new AppError('EMPTY_MESSAGE', 'A mensagem não pode ficar vazia.');
    if (content.length > MAX_USER_MESSAGE_CHARS) {
      throw new AppError('MESSAGE_TOO_LONG', `A mensagem excede o limite de ${MAX_USER_MESSAGE_CHARS} caracteres.`);
    }

    const pre = await this.assertRunnable(input.sessionId);
    if (this.isSessionRunning(input.sessionId)) {
      throw new AppError('SESSION_BUSY', 'Já existe uma execução em andamento nesta conversa. Aguarde ou cancele antes de enviar outra mensagem.');
    }

    const runId = crypto.randomUUID();
    const controller = new AbortController();
    this.activeRuns.set(runId, { controller, sessionId: input.sessionId });
    let detachExternal: (() => void) | undefined;
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else {
        const onAbort = (): void => controller.abort();
        input.signal.addEventListener('abort', onAbort, { once: true });
        detachExternal = () => input.signal?.removeEventListener('abort', onAbort);
      }
    }

    const { config, sessions, runStore, tools, terminal, providers } = this.deps;
    const sessionId = input.sessionId;
    const emit: AgentEventEmitter = (event: AgentEvent) => {
      try {
        input.emit(event);
      } catch (error) {
        this.logger.warn(`[agent] falha ao emitir evento ${event.type}: ${(error as Error).message}`);
      }
    };

    let iteration = 0;
    let runFinished = false;
    const finishRun = (status: 'completed' | 'failed' | 'cancelled', error?: string): void => {
      if (runFinished) return;
      runFinished = true;
      try {
        runStore.finishRun(runId, { status, error: error ? error.slice(0, 600) : null, iterations: iteration });
      } catch (persistError) {
        this.logger.error(`[agent] falha ao finalizar run ${runId}: ${(persistError as Error).message}`);
      }
    };

    try {
      // Revalida e persiste a mensagem do usuário.
      const pre2 = await this.assertRunnable(sessionId);
      const workspaceRoot = pre2.workspaceRoot;
      const provider = pre2.provider;
      const workspaceName = path.basename(workspaceRoot) || workspaceRoot;
      let session = pre2.session;

      let titleChanged = false;
      if (session.title === DEFAULT_TITLE && sessions.messageCount(session.id) === 0) {
        const title = deriveTitle(content);
        if (title !== session.title) {
          session = sessions.update(session.id, { title });
          titleChanged = true;
        }
      }

      sessions.addMessage({ sessionId, role: 'user', content });
      runStore.createRun({
        id: runId,
        sessionId,
        providerId: provider.id ?? null,
        providerName: provider.name,
        model: provider.modelId,
      });

      const providerInfo: AgentProviderInfo = { id: provider.id ?? null, name: provider.name, modelId: provider.modelId };
      emit({
        type: 'run_started',
        runId,
        sessionId,
        provider: providerInfo,
        workspace: { name: workspaceName },
        title: session.title,
      });
      if (titleChanged) emit({ type: 'session_updated', title: session.title });

      const history = sessions.getMessages(sessionId);
      const providerMessages: ProviderMessage[] = history.map(toProviderMessage);
      const turnMessages: ProviderMessage[] = [];
      const adapter = providers.getAdapter(provider);
      const fs = new WorkspaceFS(workspaceRoot);
      const commandOutputs = new Map<string, CommandOutputRecord>();
      const toolCtx: ToolContext = {
        workspaceRoot,
        workspaceName,
        fs,
        runId,
        signal: controller.signal,
        config,
        terminal,
        registerCommandOutput: (output) => {
          commandOutputs.set(output.executionId, output);
        },
        getCommandOutput: (executionId?: string) => {
          if (executionId) return commandOutputs.get(executionId);
          const values = [...commandOutputs.values()];
          return values.length > 0 ? values[values.length - 1] : undefined;
        },
        listCommandOutputs: () => [...commandOutputs.values()],
        reportStatus: (status, label) => emit({ type: 'status', status, label }),
      };

      const systemPrompt = buildSystemPrompt({
        workspaceName,
        workspacePath: workspaceRoot,
        terminal: terminal.getStatus(),
        maxIterations: config.maxIterations,
        toolNames: tools.names(),
      });

      const persistPartialIfAny = (messageId: string | null, partial: string): MessageRecord | null => {
        if (!messageId || partial.length === 0) return null;
        const message = sessions.addMessage({ id: messageId, sessionId, role: 'assistant', content: partial });
        emit({ type: 'assistant_completed', message });
        return message;
      };

      const cancelRun = (messageId: string | null = null, partial = '', partialAlreadyPersisted = false): void => {
        if (!partialAlreadyPersisted) persistPartialIfAny(messageId, partial);
        let messageIdForEvent: string | undefined;
        try {
          const cancelMessage = sessions.addMessage({
            sessionId,
            role: 'assistant',
            content: 'Execução cancelada pelo usuário.',
          });
          messageIdForEvent = cancelMessage.id;
          emit({ type: 'assistant_completed', message: cancelMessage });
        } catch (error) {
          this.logger.error(`[agent] falha ao persistir cancelamento: ${(error as Error).message}`);
        }
        finishRun('cancelled', 'Cancelado pelo usuário.');
        emit({ type: 'status', status: 'cancelled', label: 'Execução cancelada' });
        emit({ type: 'run_cancelled', runId, messageId: messageIdForEvent });
      };

      const failRun = (
        code: string,
        message: string,
        options: { messageId?: string | null; partial?: string } = {},
      ): void => {
        try {
          if (options.messageId && options.partial) persistPartialIfAny(options.messageId, options.partial);
          const errorMessage = sessions.addMessage({
            sessionId,
            role: 'assistant',
            content: `Não consegui concluir a tarefa: ${message}`,
          });
          emit({ type: 'assistant_completed', message: errorMessage });
          finishRun('failed', message);
          emit({ type: 'status', status: 'error', label: 'Erro' });
          emit({ type: 'run_failed', runId, code, message, messageId: errorMessage.id });
        } catch (persistError) {
          this.logger.error(`[agent] falha ao persistir erro: ${(persistError as Error).message}`);
          finishRun('failed', message);
          emit({ type: 'status', status: 'error', label: 'Erro' });
          emit({ type: 'run_failed', runId, code, message });
        }
      };

      const addCancelledToolMessage = (call: ToolCall): void => {
        const cancelPayload = JSON.stringify({
          ok: false,
          error: { code: 'OPERATION_CANCELLED', message: 'Execução cancelada pelo usuário antes da execução da ferramenta.' },
        });
        sessions.addMessage({ sessionId, role: 'tool', content: cancelPayload, toolCallId: call.id, name: call.name });
        turnMessages.push({ role: 'tool', content: cancelPayload, toolCallId: call.id, name: call.name });
      };

      for (iteration = 1; iteration <= config.maxIterations; iteration++) {
        if (controller.signal.aborted) {
          cancelRun();
          return;
        }

        emit({
          type: 'status',
          status: 'thinking',
          label: iteration === 1 ? 'Analisando a solicitação…' : 'Interpretando os resultados das ferramentas…',
        });

        const useTools = iteration < config.maxIterations;
        const messages = buildContextMessages(systemPrompt, [...providerMessages, ...turnMessages], config.maxContextChars);
        const messageId = crypto.randomUUID();
        let partialText = '';
        emit({ type: 'assistant_started', messageId, iteration });

        const timeoutSignal = AbortSignal.timeout(config.providerTimeoutMs);
        const providerSignal = AbortSignal.any([controller.signal, timeoutSignal]);
        let response: ChatResponse;
        try {
          response = await adapter.chat(provider, {
            messages,
            tools: useTools ? tools.definitions() : [],
            toolChoice: useTools ? 'auto' : 'none',
            stream: provider.stream,
            signal: providerSignal,
            onTextDelta: (delta) => {
              if (controller.signal.aborted) return;
              partialText += delta;
              emit({ type: 'assistant_delta', messageId, delta });
            },
          });
        } catch (error) {
          if (controller.signal.aborted) {
            cancelRun(messageId, partialText);
            return;
          }
          let code = 'PROVIDER_ERROR';
          let message = 'Falha ao consultar o provedor de IA.';
          if (timeoutSignal.aborted) {
            code = 'PROVIDER_TIMEOUT';
            message = `O provedor não respondeu dentro de ${Math.round(config.providerTimeoutMs / 1000)}s. Tente novamente ou aumente DIAMIND_PROVIDER_TIMEOUT_MS.`;
          } else if (error instanceof AppError) {
            code = error.code;
            message = error.message;
          } else {
            message = redactSecrets((error as Error).message || message, [provider.apiKey]);
          }
          this.logger.warn(`[agent] run ${runId} iteration ${iteration}: ${code}`);
          failRun(code, message, { messageId, partial: partialText });
          return;
        }

        if (controller.signal.aborted) {
          cancelRun(messageId, partialText);
          return;
        }

        const responseContent = response.content ?? '';
        const responseToolCalls = response.toolCalls ?? [];

        // Última iteração: ferramentas não são enviadas; a resposta precisa ser final.
        if (!useTools) {
          if (responseContent.trim().length > 0) {
            const finalMessage = sessions.addMessage({ id: messageId, sessionId, role: 'assistant', content: responseContent });
            emit({ type: 'assistant_completed', message: finalMessage, usage: response.usage });
            finishRun('completed');
            emit({ type: 'status', status: 'completed', label: 'Concluído' });
            emit({ type: 'run_completed', runId, messageId: finalMessage.id, usage: response.usage, iterations: iteration });
            return;
          }
          failRun(
            'ITERATION_LIMIT',
            `o limite de ${config.maxIterations} iterações foi atingido antes de a tarefa ser concluída. Divida a tarefa em partes menores ou aumente DIAMIND_MAX_ITERATIONS.`,
          );
          return;
        }

        if (responseToolCalls.length === 0) {
          if (responseContent.trim().length === 0) {
            failRun(
              'EMPTY_RESPONSE',
              'o modelo retornou uma resposta vazia, sem texto e sem chamadas de ferramenta. Verifique se o modelo configurado é compatível com Chat Completions e tool calling.',
              { messageId, partial: partialText },
            );
            return;
          }
          const finalMessage = sessions.addMessage({ id: messageId, sessionId, role: 'assistant', content: responseContent });
          emit({ type: 'assistant_completed', message: finalMessage, usage: response.usage });
          finishRun('completed');
          emit({ type: 'status', status: 'completed', label: 'Concluído' });
          emit({ type: 'run_completed', runId, messageId: finalMessage.id, usage: response.usage, iterations: iteration });
          return;
        }

        // O modelo pediu ferramentas: persiste a mensagem do assistente com os tool_calls.
        const assistantMessage = sessions.addMessage({
          id: messageId,
          sessionId,
          role: 'assistant',
          content: responseContent,
          toolCalls: responseToolCalls,
        });
        emit({ type: 'assistant_completed', message: assistantMessage, usage: response.usage });
        turnMessages.push({ role: 'assistant', content: responseContent, toolCalls: responseToolCalls });

        for (let toolIndex = 0; toolIndex < responseToolCalls.length; toolIndex++) {
          const call = responseToolCalls[toolIndex];
          if (controller.signal.aborted) {
            for (let pending = toolIndex; pending < responseToolCalls.length; pending++) addCancelledToolMessage(responseToolCalls[pending]);
            cancelRun();
            return;
          }

          const executionId = `tool_${crypto.randomUUID()}`;
          const info = tools.describe(call.name, call.arguments);
          const rawArgs = typeof call.arguments === 'string' ? call.arguments : safeStringify(call.arguments ?? {});
          const argsPreview = truncateText(rawArgs, 2_000);
          const argsStored = truncateText(rawArgs, 8_000);

          runStore.createToolExecution({
            id: executionId,
            runId,
            sessionId,
            toolName: call.name.slice(0, 120),
            arguments: argsStored,
          });
          emit({
            type: 'tool_started',
            toolCallId: call.id,
            executionId,
            name: call.name,
            action: info.action,
            title: info.title,
            argumentsPreview: argsPreview,
          });
          emit({
            type: 'status',
            status: statusForToolAction(info.action),
            label: `${info.title.replace(/…$/, '')}…`,
          });

          let outcome: ToolExecutionOutcome;
          try {
            outcome = await tools.execute(call.name, call.arguments, toolCtx);
          } catch (error) {
            outcome = {
              ok: false,
              result: {
                ok: false,
                error: { code: 'TOOL_INTERNAL_ERROR', message: error instanceof Error ? error.message : 'Erro interno na ferramenta.' },
              },
              durationMs: 0,
              action: info.action,
              title: info.title,
            };
          }

          const resultForModel = serializeToolResultForModel(outcome.result, config.maxToolResultChars);
          let resultForUi: Record<string, unknown>;
          try {
            const parsed = JSON.parse(resultForModel) as unknown;
            resultForUi = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { ok: outcome.ok, value: parsed };
          } catch {
            resultForUi = { ok: outcome.ok, _truncated: true };
          }
          const errorRecord = outcome.result.error;
          const errorMessage =
            !outcome.ok && errorRecord && typeof errorRecord === 'object' && typeof (errorRecord as Record<string, unknown>).message === 'string'
              ? ((errorRecord as Record<string, unknown>).message as string)
              : null;

          runStore.finishToolExecution(executionId, {
            status: outcome.ok ? 'completed' : 'failed',
            result: resultForModel,
            error: errorMessage,
            durationMs: outcome.durationMs,
          });
          emit({
            type: 'tool_completed',
            toolCallId: call.id,
            executionId,
            name: call.name,
            ok: outcome.ok,
            result: resultForUi,
            durationMs: outcome.durationMs,
          });

          sessions.addMessage({
            sessionId,
            role: 'tool',
            content: resultForModel,
            toolCallId: call.id,
            name: call.name,
          });
          turnMessages.push({ role: 'tool', content: resultForModel, toolCallId: call.id, name: call.name });
        }

        if (controller.signal.aborted) {
          cancelRun();
          return;
        }
      }

      // Inalcançável em condições normais (a última iteração sempre retorna),
      // mas mantém o agente seguro contra loops.
      failRun(
        'ITERATION_LIMIT',
        `o limite de ${config.maxIterations} iterações foi atingido antes de a tarefa ser concluída.`,
      );
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
      const message =
        error instanceof AppError
          ? error.message
          : 'Ocorreu um erro interno inesperado durante a execução. Verifique os logs do servidor.';
      this.logger.error(`[agent] run ${runId} falhou (${code}): ${redactSecrets(message)}`);
      if (!runFinished) {
        try {
          sessions.require(sessionId);
          const errorMessage = sessions.addMessage({
            sessionId,
            role: 'assistant',
            content: `Não consegui concluir a tarefa: ${message}`,
          });
          emit({ type: 'assistant_completed', message: errorMessage });
        } catch {
          // Sessão pode não existir mais; ainda assim finaliza o run.
        }
        finishRun('failed', message);
        emit({ type: 'status', status: 'error', label: 'Erro' });
        emit({ type: 'run_failed', runId, code, message });
      }
    } finally {
      detachExternal?.();
      this.activeRuns.delete(runId);
    }
  }
}
