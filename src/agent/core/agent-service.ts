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
import { AppError, ToolError } from '../../shared/errors.js';
import { truncateText, nowIso, type AgentStatus, type ToolCall, type Usage } from '../../shared/types.js';
import type { ToolContext, ToolExecutionOutcome, AgentMode } from '../../tools/types.js';
import { defaultPermissions, type PermissionApprover, type PermissionPolicy } from '../../permissions/permissions.js';
import { loadInstructionBundle } from '../../projects/instructions.js';
import { loadProjectConfig, projectInstructionsText } from '../../projects/project-config.js';
import { discoverSkills, skillsSummaryText } from '../../skills/skill-service.js';
import { memoryIndexText } from '../../memory/memory-service.js';
import { expandAllowedTools, findAgent, loadAgentDefinitions } from '../../agents/agent-definitions.js';
import type { HookService } from '../../hooks/hook-service.js';
import type { LspService } from '../../lsp/lsp-service.js';
import type { HookEventName } from '../../hooks/types.js';
import type { SnapshotService, DraftCheckpoint } from '../../snapshots/snapshot-service.js';
import type { SettingsStore } from '../../database/settings.js';
import { buildContextReport, compressContext, type CompressionResult, type ContextReport } from '../context/compression.js';
import { estimateTokens } from '../context/token-estimate.js';
import {
  extractSessionState,
  loadSessionState,
  loadStoredCompaction,
  saveSessionState,
  saveStoredCompaction,
  type SessionState,
  type StoredCompaction,
} from '../context/session-state.js';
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
  snapshots?: SnapshotService;
  hooks?: HookService;
  lsp?: LspService;
  settings?: SettingsStore;
  delegateHost?: { current?: import('../../tools/types.js').DelegateHost };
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

  private makeSummarizer(provider: ResolvedProviderConfig, signal: AbortSignal) {
    const adapter = this.deps.providers.getAdapter(provider);
    return async (input: { transcript: string; heuristicState: SessionState; budgetTokens: number }): Promise<string> => {
      const capped: ResolvedProviderConfig = {
        ...provider,
        params: { ...provider.params, maxTokens: Math.min(2_500, Math.max(200, input.budgetTokens)) },
      };
      const promptText = [
        'Compacte o histórico abaixo preservando tudo que é necessário para continuar o trabalho.',
        'Responda APENAS com JSON válido no formato:',
        '{"summary":"<resumo organizado em markdown>","state":{"objective":"...","currentTask":"...","decisions":["..."],"constraints":["..."],"completedTasks":["..."],"pendingTasks":["..."],"knownIssues":["..."],"filesTouched":["..."],"keyFacts":["..."]}}',
        'Preserve objetivo original, restrições obrigatórias, decisões, estado da implementação, tarefas pendentes e problemas conhecidos. Não invente informações.',
        `Estado extraído localmente: ${JSON.stringify(input.heuristicState)}`,
        '',
        'TRANSCRIÇÃO:',
        input.transcript,
      ].join('\n');
      const response = await adapter.chat(capped, {
        messages: [
          { role: 'system', content: 'Você é o compactador de contexto do Diamind. Responda somente JSON válido.' },
          { role: 'user', content: promptText },
        ],
        tools: [],
        toolChoice: 'none',
        stream: false,
        signal,
      });
      return response.content;
    };
  }

  private async approxSystemTokens(workspaceRoot: string): Promise<number> {
    const bundle = await loadInstructionBundle(workspaceRoot).catch(() => ({ text: '', sources: [] }));
    const skills = await discoverSkills(workspaceRoot).catch(() => []);
    const prompt = buildSystemPrompt({
      workspaceName: path.basename(workspaceRoot) || workspaceRoot,
      workspacePath: workspaceRoot,
      terminal: this.deps.terminal.getStatus(),
      maxIterations: this.deps.config.maxIterations,
      toolNames: this.deps.tools.names(),
    });
    return estimateTokens(prompt) + estimateTokens(bundle.text) + estimateTokens(skillsSummaryText(skills));
  }

  /** Relatório de consumo de contexto (estimativa; usa uso real do provedor quando disponível). */
  async getContextReport(sessionId: string): Promise<ContextReport & { state: SessionState | null; storedCompaction: StoredCompaction | null }> {
    const session = this.deps.sessions.require(sessionId);
    let workspaceRoot = session.workspacePath;
    try {
      workspaceRoot = await this.deps.workspacePolicy.reauthorize(session.workspacePath);
    } catch {
      // relatório continua útil mesmo com o workspace não autorizado
    }
    const messages = this.deps.sessions.getMessages(sessionId).map(toProviderMessage);
    const stored = this.deps.settings ? loadStoredCompaction(this.deps.settings, sessionId) : null;
    const effective = stored ? messages.slice(Math.min(stored.coveredCount, messages.length)) : messages;
    const systemTokens = (await this.approxSystemTokens(workspaceRoot)) + (stored ? estimateTokens(stored.summaryText) : 0);
    const report = buildContextReport({ messages: effective, systemTokens, config: this.deps.config });
    const state = this.deps.settings ? loadSessionState(this.deps.settings, sessionId) : null;
    return { ...report, state, storedCompaction: stored };
  }

  /** Compactação manual/autônoma de uma sessão persistida (transacional; nunca apaga o histórico). */
  async compactSession(sessionId: string, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<CompressionResult> {
    const session = this.deps.sessions.require(sessionId);
    let workspaceRoot = session.workspacePath;
    try {
      workspaceRoot = await this.deps.workspacePolicy.reauthorize(session.workspacePath);
    } catch (error) {
      throw error instanceof AppError ? error : new AppError('WORKSPACE_NOT_AUTHORIZED', 'Workspace da conversa não autorizado.');
    }
    const messages = this.deps.sessions.getMessages(sessionId).map(toProviderMessage);
    const systemTokens = await this.approxSystemTokens(workspaceRoot);
    let provider: ResolvedProviderConfig | undefined;
    try {
      provider = this.deps.providers.getResolved(this.providerIdOverride);
      if (this.modelIdOverride) provider = { ...provider, modelId: this.modelIdOverride };
    } catch {
      provider = undefined;
    }
    const signal = AbortSignal.any([
      opts.signal ?? new AbortController().signal,
      AbortSignal.timeout(this.deps.config.providerTimeoutMs),
    ]);
    const result = await compressContext({
      messages,
      config: this.deps.config,
      systemExtrasTokens: systemTokens,
      forceLevel: opts.force ? 3 : undefined,
      summarize: provider ? this.makeSummarizer(provider, signal) : undefined,
      signal,
    });
    if (result.level >= 2 && result.summaryText && this.deps.settings) {
      saveStoredCompaction(this.deps.settings, sessionId, {
        summaryText: result.summaryText,
        state: result.state,
        coveredCount: Math.max(0, messages.length - result.tailKept),
        level: result.level,
        beforeTokens: result.beforeTokens,
        afterTokens: result.afterTokens,
        createdAt: nowIso(),
      });
      saveSessionState(this.deps.settings, sessionId, result.state);
    }
    return result;
  }

  /**
   * Delega uma tarefa autônoma a um agente especializado em uma sessão filha
   * isolada (histórico próprio), com modo, ferramentas, modelo e limites do
   * agente. Profundidade máxima de delegação: 1.
   */
  async runDelegate(
    request: { agent: string; task: string },
    info: {
      depth?: number;
      workspaceRoot: string;
      sessionId: string;
      signal?: AbortSignal;
      requestPermission?: PermissionApprover;
      onProgress?: (label: string) => void;
      emit?: AgentEventEmitter;
    },
  ): Promise<Record<string, unknown>> {
    const depth = info.depth ?? 0;
    if (depth >= 1) {
      throw new ToolError('DELEGATION_DEPTH_EXCEEDED', 'Limite de profundidade de delegação atingido (1).');
    }
    const { agents } = await loadAgentDefinitions(info.workspaceRoot);
    const definition = findAgent(agents, request.agent);
    if (!definition) {
      throw new ToolError(
        'AGENT_NOT_FOUND',
        `Agente não encontrado: "${request.agent}". Disponíveis: ${agents.map((agent) => agent.name).join(', ')}.`,
      );
    }

    const childSession = this.deps.sessions.create({
      workspacePath: info.workspaceRoot,
      title: `Agente ${definition.name}: ${request.task}`,
    });
    const allowed = expandAllowedTools(definition.allowedTools, this.deps.tools.names());
    let childFailure: { code: string; message: string } | null = null;
    const childEmit: AgentEventEmitter = (event) => {
      if (event.type === 'tool_started') info.onProgress?.(`Agente ${definition.name}: ${event.title}`);
      if (event.type === 'run_failed') childFailure = { code: event.code, message: event.message };
      info.emit?.(event);
    };

    const previousOverrides = this.getProviderOverrides();
    const patch: { providerId?: string; modelId?: string } = {};
    if (definition.providerId) patch.providerId = definition.providerId;
    if (definition.modelId) patch.modelId = definition.modelId;
    if (Object.keys(patch).length > 0) this.setProviderOverrides(patch);

    let runError: { code: string; message: string } | null = null;
    try {
      await this.run({
        sessionId: childSession.id,
        userContent: request.task,
        emit: childEmit,
        signal: info.signal,
        mode: definition.mode,
        allowedTools: [...allowed],
        maxIterationsOverride: definition.maxIterations
          ? Math.min(definition.maxIterations, this.deps.config.maxIterations)
          : undefined,
        delegationDepth: depth + 1,
        requestPermission: info.requestPermission,
        agentInstructions: definition.instructions,
      });
    } catch (error) {
      runError = {
        code: error instanceof AppError ? error.code : 'AGENT_RUN_ERROR',
        message: error instanceof Error ? error.message : 'Falha ao executar o agente especializado.',
      };
    } finally {
      this.setProviderOverrides({
        providerId: previousOverrides.providerId ?? null,
        modelId: previousOverrides.modelId ?? null,
      });
    }

    const messages = this.deps.sessions.getMessages(childSession.id);
    const finalAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
    const toolsUsed = this.deps.runStore.listToolExecutions(childSession.id).map((execution) => execution.toolName);
    const failure = childFailure ?? runError;
    return {
      agent: definition.name,
      mode: definition.mode,
      childSessionId: childSession.id,
      summary: finalAssistant?.content ?? '',
      toolsUsed,
      ...(failure ? { error: failure } : {}),
    };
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
    mode?: AgentMode;
    permissions?: PermissionPolicy;
    requestPermission?: PermissionApprover;
    allowedTools?: string[];
    maxIterationsOverride?: number;
    delegationDepth?: number;
    agentInstructions?: string;
    additionalInstructions?: string;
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
    let finalStatus: 'completed' | 'failed' | 'cancelled' | undefined;
    let snapshotDraft: DraftCheckpoint | null = null;
    let snapshotWorkspaceRoot: string | undefined;
    let runModeOuter: AgentMode = 'build';
    let sessionHookCtx:
      | { workspaceRoot: string; sessionId: string; runId: string; signal: AbortSignal; permissions: PermissionPolicy; requestPermission?: PermissionApprover }
      | undefined;
    const finishRun = (status: 'completed' | 'failed' | 'cancelled', error?: string): void => {
      if (runFinished) return;
      runFinished = true;
      finalStatus = status;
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
      const runMode: AgentMode = input.mode ?? 'build';
      runModeOuter = runMode;
      const runPermissions = input.permissions ?? defaultPermissions();
      const allowedSet = input.allowedTools ? new Set(input.allowedTools) : undefined;
      const maxIterations = input.maxIterationsOverride ?? config.maxIterations;
      emit({
        type: 'run_started',
        runId,
        sessionId,
        provider: providerInfo,
        workspace: { name: workspaceName },
        title: session.title,
        mode: runMode,
      });
      if (titleChanged) emit({ type: 'session_updated', title: session.title });

      const history = sessions.getMessages(sessionId);
      const providerMessages: ProviderMessage[] = history.map(toProviderMessage);
      const storedCompaction = this.deps.settings ? loadStoredCompaction(this.deps.settings, sessionId) : null;
      const priorCovered = storedCompaction ? Math.min(storedCompaction.coveredCount, providerMessages.length) : 0;
      const baseProviderMessages = providerMessages.slice(priorCovered);
      let lastUsage: Usage | undefined;
      let compactedMessages: ProviderMessage[] | null = null;
      let compactedTurnCount = 0;
      const turnMessages: ProviderMessage[] = [];
      const adapter = providers.getAdapter(provider);
      const fs = new WorkspaceFS(workspaceRoot);
      const commandOutputs = new Map<string, CommandOutputRecord>();
      const toolCtx: ToolContext = {
        workspaceRoot,
        workspaceName,
        sessionId,
        fs,
        runId,
        signal: controller.signal,
        config,
        terminal,
        mode: runMode,
        permissions: runPermissions,
        allowedTools: allowedSet,
        delegationDepth: input.delegationDepth ?? 0,
        requestPermission: input.requestPermission,
        hooks: this.deps.hooks,
        lsp: this.deps.lsp,
        delegate: this.deps.delegateHost?.current,
        reportHook: (event, message) => emit({ type: 'hook', event, message }),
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

      const instructionBundle = await loadInstructionBundle(workspaceRoot).catch(() => ({ text: '', sources: [] }));
      const projectConfigForRun = await loadProjectConfig(workspaceRoot).catch(() => null);
      const projectConfigInstructions = projectInstructionsText(projectConfigForRun?.config);
      const combinedProjectInstructions = [projectConfigInstructions, instructionBundle.text].map((s) => s.trim()).filter(Boolean).join('\n\n');
      const discoveredSkills = await discoverSkills(workspaceRoot).catch(() => []);
      const memoryIndex = await memoryIndexText(workspaceRoot).catch(() => '');
      const visibleToolNames = allowedSet ? tools.names().filter((name) => allowedSet.has(name)) : tools.names();
      const combinedAgentInstructions = [input.agentInstructions, input.additionalInstructions]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join('\n\n');
      const systemPrompt = buildSystemPrompt({
        workspaceName,
        workspacePath: workspaceRoot,
        terminal: terminal.getStatus(),
        maxIterations,
        toolNames: visibleToolNames,
        mode: runMode,
        projectInstructions: combinedProjectInstructions || undefined,
        skillsSummary: skillsSummaryText(discoveredSkills),
        memoryIndex,
        compactionSummary: storedCompaction?.summaryText,
        agentInstructions: combinedAgentInstructions || undefined,
      });

      sessionHookCtx = {
        workspaceRoot,
        sessionId,
        runId,
        signal: controller.signal,
        permissions: runPermissions,
        requestPermission: input.requestPermission,
      };
      if (this.deps.hooks?.executeEvent) {
        try {
          const outcome = await this.deps.hooks.executeEvent('session.start', sessionHookCtx, { mode: runMode });
          for (const message of outcome.notifications) emit({ type: 'hook', event: 'session.start', message });
        } catch (error) {
          this.logger.warn(`[agent] hook session.start falhou: ${(error as Error).message}`);
        }
      }

      const maybeBeginSnapshot = async (toolName: string): Promise<void> => {
        if (runMode !== 'build' || !this.deps.snapshots || snapshotDraft) return;
        if (toolName !== 'filesystem.write' && toolName !== 'filesystem.edit' && toolName !== 'terminal.execute' && toolName !== 'agent.delegate' && !toolName.startsWith('mcp.')) return;
        try {
          snapshotDraft = await this.deps.snapshots.begin({ workspaceRoot, sessionId, runId });
          snapshotWorkspaceRoot = workspaceRoot;
        } catch (error) {
          this.logger.warn(`[agent] falha ao iniciar checkpoint: ${(error as Error).message}`);
        }
      };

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

      for (iteration = 1; iteration <= maxIterations; iteration++) {
        if (controller.signal.aborted) {
          cancelRun();
          return;
        }

        emit({
          type: 'status',
          status: 'thinking',
          label: iteration === 1 ? 'Analisando a solicitação…' : 'Interpretando os resultados das ferramentas…',
        });

        const useTools = iteration < maxIterations;
        let effectiveMessages = compactedMessages
          ? [...compactedMessages, ...turnMessages.slice(compactedTurnCount)]
          : [...baseProviderMessages, ...turnMessages];
        {
          const systemTokensNow = estimateTokens(systemPrompt);
          const preReport = buildContextReport({
            messages: effectiveMessages,
            systemTokens: systemTokensNow,
            config: this.deps.config,
            usageHint: lastUsage,
          });
          if (preReport.percent >= config.compactThresholdPercent) {
            emit({ type: 'status', status: 'compacting', label: `Compactando contexto (${preReport.percent}% da janela)…` });
            if (this.deps.hooks?.executeEvent && sessionHookCtx) {
              try {
                const outcome = await this.deps.hooks.executeEvent('before.compact', sessionHookCtx, {});
                for (const message of outcome.notifications) emit({ type: 'hook', event: 'before.compact', message });
              } catch {
                // hooks de compactação não bloqueiam o fluxo
              }
            }
            try {
              const firstCompactionInRun = compactedMessages === null;
              const compSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.providerTimeoutMs)]);
              const compaction = await compressContext({
                messages: effectiveMessages,
                config: this.deps.config,
                systemExtrasTokens: systemTokensNow,
                usageHint: lastUsage,
                mode: runMode,
                signal: compSignal,
                summarize: this.makeSummarizer(provider, compSignal),
              });
              if (compaction.afterTokens < compaction.beforeTokens || compaction.level >= 2) {
                effectiveMessages = compaction.messages;
                compactedMessages = compaction.messages;
                compactedTurnCount = turnMessages.length;
                emit({
                  type: 'context_compacted',
                  level: compaction.level,
                  beforeTokens: compaction.beforeTokens,
                  afterTokens: compaction.afterTokens,
                  degraded: compaction.degraded,
                });
                if (firstCompactionInRun && compaction.level >= 2 && compaction.summaryText && this.deps.settings) {
                  const coveredCount = providerMessages.length + turnMessages.length - compaction.tailKept;
                  saveStoredCompaction(this.deps.settings, sessionId, {
                    summaryText: compaction.summaryText,
                    state: compaction.state,
                    coveredCount: Math.max(priorCovered, coveredCount),
                    level: compaction.level,
                    beforeTokens: compaction.beforeTokens,
                    afterTokens: compaction.afterTokens,
                    createdAt: nowIso(),
                  });
                  saveSessionState(this.deps.settings, sessionId, compaction.state);
                }
              }
            } catch (error) {
              this.logger.warn(`[agent] compactação automática falhou (contexto preservado): ${(error as Error).message}`);
            }
            if (this.deps.hooks?.executeEvent && sessionHookCtx) {
              try {
                const outcome = await this.deps.hooks.executeEvent('after.compact', sessionHookCtx, {});
                for (const message of outcome.notifications) emit({ type: 'hook', event: 'after.compact', message });
              } catch {
                // ignore
              }
            }
          }
        }
        const messages = buildContextMessages(systemPrompt, effectiveMessages, config.maxContextChars);
        const messageId = crypto.randomUUID();
        let partialText = '';
        emit({ type: 'assistant_started', messageId, iteration });

        const timeoutSignal = AbortSignal.timeout(config.providerTimeoutMs);
        const providerSignal = AbortSignal.any([controller.signal, timeoutSignal]);
        let response: ChatResponse;
        try {
          response = await adapter.chat(provider, {
            messages,
            tools: useTools ? (allowedSet ? tools.definitions().filter((definition) => allowedSet.has(definition.name)) : tools.definitions()) : [],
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
        if (response.usage) lastUsage = response.usage;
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
            `o limite de ${maxIterations} iterações foi atingido antes de a tarefa ser concluída. Divida a tarefa em partes menores ou aumente DIAMIND_MAX_ITERATIONS.`,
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
          await maybeBeginSnapshot(call.name);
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
        `o limite de ${maxIterations} iterações foi atingido antes de a tarefa ser concluída.`,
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
      if (snapshotDraft && this.deps.snapshots && snapshotWorkspaceRoot) {
        try {
          const checkpoint = await this.deps.snapshots.finalize(snapshotWorkspaceRoot, snapshotDraft);
          if (checkpoint) {
            const paths = new Set([...Object.keys(checkpoint.before), ...Object.keys(checkpoint.after)]);
            const changed = [...paths].filter((entry) => checkpoint.before[entry] !== checkpoint.after[entry]).length;
            emit({
              type: 'hook',
              event: 'snapshot',
              message: `Checkpoint ${checkpoint.id.slice(0, 8)} criado (${changed} arquivo(s) alterado(s)). Use /undo para desfazer.`,
            });
          }
        } catch (error) {
          this.logger.warn(`[agent] falha ao finalizar checkpoint: ${(error as Error).message}`);
        }
      }
      if (this.deps.hooks?.executeEvent && sessionHookCtx && finalStatus) {
        try {
          const endOutcome = await this.deps.hooks.executeEvent('session.end', sessionHookCtx, { status: finalStatus });
          for (const message of endOutcome.notifications) emit({ type: 'hook', event: 'session.end', message });
          if (finalStatus === 'completed') {
            const completeOutcome = await this.deps.hooks.executeEvent('task.complete', sessionHookCtx, { status: finalStatus });
            for (const message of completeOutcome.notifications) emit({ type: 'hook', event: 'task.complete', message });
          }
        } catch (error) {
          this.logger.warn(`[agent] hook de fim de sessão falhou: ${(error as Error).message}`);
        }
      }
      if (finalStatus && this.deps.settings) {
        try {
          const allMessages = sessions.getMessages(sessionId).map(toProviderMessage);
          saveSessionState(this.deps.settings, sessionId, extractSessionState(allMessages, runModeOuter));
        } catch {
          // estado estruturado é best-effort
        }
      }
      detachExternal?.();
      this.activeRuns.delete(runId);
    }
  }
}
