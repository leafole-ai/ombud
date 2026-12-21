import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DiamindApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { findProvider } from '../providers/service.js';
import type { PublicProvider } from '../providers/types/index.js';
import {
  defaultPermissions,
  isPermissionDecision,
  type PermissionApprover,
  type PermissionDecision,
  type PermissionPolicy,
} from '../permissions/permissions.js';
import {
  intersectAllowedCommands,
  loadProjectConfig,
  projectPermissionRules,
  type ProjectConfig,
} from '../projects/project-config.js';
import type { AgentEvent } from '../agent/core/events.js';
import { AUTHORIZED_ROOTS_SETTING_KEY } from '../security/workspace.js';
import type { SessionRecord } from '../sessions/types.js';
import type { Checkpoint, RestoreResult } from '../snapshots/snapshot-service.js';
import type { AgentMode } from '../tools/types.js';
import { CancelledInputError, type PromptIO } from './editor.js';
import {
  clearMemory,
  listMemoryTopics,
  readMemoryTopic,
  rememberInProject,
  searchMemory,
} from '../memory/memory-service.js';
import { discoverSkills, loadSkill } from '../skills/skill-service.js';
import { loadAgentDefinitions } from '../agents/agent-definitions.js';
import { TerminalRenderer, truncateInline, type OutputStreamLike } from './render.js';

export type TurnOutcome = 'completed' | 'failed' | 'cancelled' | 'error';

export interface ReplState {
  session: SessionRecord;
  workspaceRoot: string;
  providerIdOverride?: string;
  modelIdOverride?: string;
  mode: AgentMode;
  permissions: PermissionPolicy;
  baseConfig: AppConfig;
  projectConfig: ProjectConfig | null;
  activeSkills: string[];
  modeExplicit: boolean;
  providerExplicit: boolean;
  autoApprove: boolean;
}

const HELP_TEXT = `Comandos disponíveis:
  /help                 mostra esta ajuda
  /mode                 mostra o modo atual (plan/build)
  /mode plan|build      alterna o modo (plan bloqueia escritas no backend)
  /status               provedor, modelo, modo, workspace e terminal atuais
  /permissions          mostra as permissões atuais
  /permissions set <ferramenta> <allow|ask|deny>  altera uma permissão (usuário)
  /permissions reset    restaura padrões + projeto
  /checkpoints          lista checkpoints da conversa
  /undo                 desfaz o último checkpoint
  /redo                 refaz o último checkpoint desfeito
  /rewind <id>          volta ao estado anterior ao checkpoint
  /diff                 alterações (git diff ou checkpoints, sem Git)
  /git status|diff      status/diff do repositório Git
  /context [usage|inspect]  consumo de contexto e estado estruturado
  /compact [force]      compactar o contexto agora
  /memory               memória persistente (show|search|remember|clear)
  /skills [list|load <nome>]  skills sob demanda
  /agents               lista agentes especializados
  /agents run <nome> <tarefa>  delega a um agente especializado
  /mcp [list|add|start|stop|test]  servidores MCP (Model Context Protocol)
  /lsp [status|diagnostics <arquivo>]  integração LSP
  /providers            lista provedores cadastrados
  /provider add         cadastrar provedor (assistente interativo)
  /provider <nome|id>   usar provedor nesta sessão
  /provider test        testar a conexão do provedor atual
  /provider remove <nome|id>  remover provedor
  /model <id>           trocar o modelo nesta sessão (sem argumento: mostrar atual)
  /sessions             listar conversas
  /resume <id|título>   abrir outra conversa
  /new                  nova conversa neste workspace
  /workspace            mostrar workspace e opções autorizadas
  /workspace <nome>     abrir nova conversa em outro workspace autorizado
  /authorize-root [caminho]  autorizar explicitamente um diretório (padrão: atual) como raiz, ex.: a raiz do projeto
  /authorized-roots     listar raízes autorizadas
  /unauthorize-root <caminho>  revogar uma raiz extra autorizada
  /tools                listar ferramentas do agente
  /clear                limpar a tela
  /cancel               cancelar execução em andamento (também: Ctrl+C)
  /exit                 sair (também: Ctrl+D)`;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function relativeTime(iso: string): string {
  const elapsed = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return '';
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 45) return 'agora';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `há ${days} d`;
  return new Date(iso).toLocaleDateString('pt-BR');
}

function setOverrides(app: DiamindApp, state: ReplState, patch: { providerId?: string | null; modelId?: string | null }): void {
  if (Object.prototype.hasOwnProperty.call(patch, 'providerId')) {
    state.providerIdOverride = patch.providerId ?? undefined;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'modelId')) {
    state.modelIdOverride = patch.modelId ?? undefined;
  }
  app.agentService.setProviderOverrides(patch);
}

function currentProviderLabel(app: DiamindApp, state: ReplState): string {
  try {
    const resolved = app.providerService.getResolved(state.providerIdOverride);
    const model = state.modelIdOverride ?? resolved.modelId;
    return `${resolved.name} · ${model}`;
  } catch {
    return 'nenhum provedor configurado (use /provider add)';
  }
}

export function latestSessionForWorkspace(app: DiamindApp, workspacePath: string): SessionRecord | undefined {
  const found = app.sessionService.list().find((session) => session.workspacePath === workspacePath);
  return found ? app.sessionService.require(found.id) : undefined;
}

export function getOrCreateSession(
  app: DiamindApp,
  workspacePath: string,
  preferredId?: string,
  forceNew = false,
): SessionRecord {
  if (preferredId) return app.sessionService.require(preferredId);
  if (!forceNew) {
    const latest = latestSessionForWorkspace(app, workspacePath);
    if (latest) return latest;
  }
  return app.sessionService.create({ workspacePath });
}

const USER_OVERRIDES_KEY = 'permissionOverrides';

function persistAuthorizedRoots(app: DiamindApp): void {
  app.settings.setJson(AUTHORIZED_ROOTS_SETTING_KEY, app.workspacePolicy.getAdditionalRoots());
}

export function loadUserPermissionOverrides(app: DiamindApp): Record<string, PermissionDecision> {
  try {
    const row = app.db.prepare('SELECT value FROM settings WHERE key = ?').get(USER_OVERRIDES_KEY) as { value?: string } | undefined;
    if (!row?.value) return {};
    const parsed = JSON.parse(row.value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, PermissionDecision> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isPermissionDecision(value)) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function saveUserPermissionOverrides(app: DiamindApp, overrides: Record<string, PermissionDecision>): void {
  if (Object.keys(overrides).length === 0) {
    app.db.prepare('DELETE FROM settings WHERE key = ?').run(USER_OVERRIDES_KEY);
    return;
  }
  app.db
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(USER_OVERRIDES_KEY, JSON.stringify(overrides));
}

/**
 * Permissões efetivas para um workspace: padrões → regras do projeto
 * (somente endurecendo) → overrides explícitos do usuário na CLI.
 */
export async function buildPermissionsForWorkspace(app: DiamindApp, workspaceRoot: string): Promise<PermissionPolicy> {
  const policy = defaultPermissions();
  const loaded = await loadProjectConfig(workspaceRoot).catch(() => null);
  if (loaded) policy.applyProjectRules(projectPermissionRules(loaded.config));
  for (const [tool, decision] of Object.entries(loadUserPermissionOverrides(app))) {
    policy.set(tool, decision);
  }
  return policy;
}

/**
 * Aplica `diamind.json` do workspace ao estado da sessão CLI: limites,
 * allowlist de comandos (interseção), permissões, modo e provedor/modelo
 * preferidos. Lança erro se o arquivo for inválido (antes de mutar estado).
 */
export async function applyWorkspaceSettings(app: DiamindApp, state: ReplState, workspaceRoot: string): Promise<void> {
  const loaded = await loadProjectConfig(workspaceRoot);
  const project = loaded?.config ?? null;
  state.projectConfig = project;
  const base = state.baseConfig;
  app.config.maxIterations = project?.limits?.maxIterations ?? base.maxIterations;
  app.config.maxContextChars = project?.limits?.maxContextChars ?? base.maxContextChars;
  app.config.providerTimeoutMs = project?.limits?.providerTimeoutMs ?? base.providerTimeoutMs;
  app.config.commandTimeoutMs = project?.limits?.commandTimeoutMs ?? base.commandTimeoutMs;
  app.config.contextWindowTokens = project?.limits?.contextWindowTokens ?? base.contextWindowTokens;
  app.config.compactThresholdPercent = project?.limits?.compactThresholdPercent ?? base.compactThresholdPercent;
  app.config.criticalThresholdPercent = project?.limits?.criticalThresholdPercent ?? base.criticalThresholdPercent;

  const allowed = intersectAllowedCommands(base.allowedCommands, project?.tools?.allowedCommands);
  app.config.allowedCommands = allowed;
  app.terminal.updateAllowedCommands(allowed);

  state.permissions = await buildPermissionsForWorkspace(app, workspaceRoot);

  if (!state.modeExplicit && project?.mode) state.mode = project.mode;
  if (!state.providerExplicit) {
    if (project?.provider) {
      const found = findProvider(app.providerService.listPublic().providers, project.provider);
      if (found) setOverrides(app, state, { providerId: found.id });
    }
    if (project?.model) setOverrides(app, state, { modelId: project.model });
  }
}

export interface TurnRenderer {
  handle(event: AgentEvent): void;
  printError(message: string): void;
  dispose(): void;
}

export interface ExecuteTurnOptions {
  app: DiamindApp;
  sessionId: string;
  content: string;
  renderer: TurnRenderer;
  io?: PromptIO;
  signal?: AbortSignal;
  mode?: AgentMode;
  permissions?: PermissionPolicy;
  requestPermission?: PermissionApprover;
  autoApprove?: boolean;
  agentInstructions?: string;
  additionalInstructions?: string;
}

/**
 * Executa um turno do agente ligando os eventos ao renderer.
 * Ctrl+C: via editor raw-mode quando `io.watchCancel` existe; caso contrário,
 * via handler de SIGINT do processo (segundo Ctrl+C força saída).
 */
export async function executeTurn(options: ExecuteTurnOptions): Promise<TurnOutcome> {
  const { app, sessionId, content, renderer, io } = options;
  const controller = new AbortController();
  const disposers: Array<() => void> = [];

  if (io?.watchCancel) {
    disposers.push(io.watchCancel(() => controller.abort()));
  } else {
    let cancelledOnce = false;
    const onSigint = (): void => {
      if (!cancelledOnce) {
        cancelledOnce = true;
        controller.abort();
      } else {
        process.exit(130);
      }
    };
    process.on('SIGINT', onSigint);
    disposers.push(() => process.off('SIGINT', onSigint));
  }

  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else {
      const onAbort = (): void => controller.abort();
      options.signal.addEventListener('abort', onAbort, { once: true });
      disposers.push(() => options.signal?.removeEventListener('abort', onAbort));
    }
  }

  let outcome: TurnOutcome = 'failed';
  const effectiveApprover: PermissionApprover | undefined =
    options.requestPermission ??
    (options.autoApprove
      ? async () => true
      : io?.question
        ? async (request) => {
            renderer.dispose();
            try {
              const answer = await io.question(`\nPermitir ${request.toolName} — ${request.title}? [s/N]: `);
              return Boolean(answer && /^[sSyY]/.test(answer.trim()));
            } catch {
              return false;
            }
          }
        : undefined);
  try {
    await app.agentService.run({
      sessionId,
      userContent: content,
      signal: controller.signal,
      mode: options.mode,
      permissions: options.permissions,
      requestPermission: effectiveApprover,
      agentInstructions: options.agentInstructions,
      additionalInstructions: options.additionalInstructions,
      emit: (event) => {
        renderer.handle(event);
        if (event.type === 'run_completed') outcome = 'completed';
        else if (event.type === 'run_cancelled') outcome = 'cancelled';
        else if (event.type === 'run_failed') outcome = 'failed';
      },
    });
  } catch (error) {
    renderer.printError(errorMessage(error, 'Erro ao iniciar a execução.'));
    return 'error';
  } finally {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
  }
  return outcome;
}

interface SlashContext {
  app: DiamindApp;
  io: PromptIO;
  output: OutputStreamLike;
  statusOutput: OutputStreamLike;
  renderer: TerminalRenderer;
  state: ReplState;
}

function formatProviderLine(provider: PublicProvider, activeProviderId: string | null, overrideId?: string): string {
  const markers: string[] = [];
  if (provider.id === activeProviderId) markers.push('ativo');
  if (provider.id === overrideId) markers.push('sessão');
  const suffix = markers.length > 0 ? ` (${markers.join(', ')})` : '';
  return `  ${provider.name}${suffix} — ${provider.modelId} · ${provider.baseUrl}${provider.hasApiKey ? ' · chave salva' : ''}`;
}

function printProviders(ctx: SlashContext): void {
  const { providers, activeProviderId } = ctx.app.providerService.listPublic();
  if (providers.length === 0) {
    ctx.output.write('Nenhum provedor cadastrado. Use /provider add para cadastrar.\n');
    return;
  }
  const lines = providers.map((provider) => formatProviderLine(provider, activeProviderId, ctx.state.providerIdOverride));
  ctx.output.write(`Provedores:\n${lines.join('\n')}\n`);
}

async function printTestResult(ctx: SlashContext, raw: Record<string, unknown>): Promise<void> {
  const result = await ctx.app.providerService.test(raw);
  const symbol = result.ok ? '✓' : '✗';
  ctx.output.write(`${symbol} ${result.message} (${result.latencyMs} ms)\n`);
}

function checkpointChangedCount(checkpoint: Checkpoint): number {
  const paths = new Set([...Object.keys(checkpoint.before), ...Object.keys(checkpoint.after)]);
  return [...paths].filter((entry) => checkpoint.before[entry] !== checkpoint.after[entry]).length;
}

async function printCheckpoints(ctx: SlashContext): Promise<void> {
  const list = await ctx.app.snapshots.list(ctx.state.workspaceRoot, ctx.state.session.id);
  if (list.length === 0) {
    ctx.output.write('Nenhum checkpoint nesta conversa ainda. Eles são criados antes de alterações do agente.\n');
    return;
  }
  const lines = list.map(
    (entry, index) =>
      `  ${index + 1}. ${entry.checkpoint.id.slice(0, 8)} ${entry.applied ? '(aplicado)' : '(desfeito)'} ${entry.checkpoint.label} — ${checkpointChangedCount(entry.checkpoint)} arquivo(s) · ${new Date(entry.checkpoint.createdAt).toLocaleString('pt-BR')}`,
  );
  ctx.output.write(`Checkpoints:\n${lines.join('\n')}\nUse /undo, /redo ou /rewind <id>.\n`);
}

function printRestore(ctx: SlashContext, result: RestoreResult | null, verb: string): void {
  if (!result) {
    ctx.output.write(`Nada para ${verb}.\n`);
    return;
  }
  const lines: string[] = [`${verb} a partir do checkpoint ${result.checkpointId.slice(0, 8)}:`];
  for (const entry of result.restored) lines.push(`  restaurado: ${entry}`);
  for (const entry of result.deleted) lines.push(`  removido: ${entry}`);
  for (const entry of result.conflicts) lines.push(`  CONFLITO (não sobrescrito): ${entry}`);
  if (result.conflicts.length > 0) lines.push('Resolva os conflitos manualmente e tente novamente.');
  ctx.output.write(`${lines.join('\n')}\n`);
}

async function runGitCommand(ctx: SlashContext, sub: string): Promise<void> {
  const output = await ctx.app.terminal.run({
    executionId: `cli_${crypto.randomUUID()}`,
    command: `git ${sub}`,
    cwdAbs: ctx.state.workspaceRoot,
    workspaceRoot: ctx.state.workspaceRoot,
    timeoutMs: 30_000,
    signal: new AbortController().signal,
  });
  const text = [output.stdout, output.stderr].filter(Boolean).join('\n').trim();
  ctx.output.write(`${text ? text : '(sem saída)'}\n`);
}

async function ensureMcpStarted(ctx: SlashContext, name: string): Promise<boolean> {
  const service = ctx.app.mcp;
  let config = service.getConfig(name);
  if (!config) {
    const loaded = await loadProjectConfig(ctx.state.workspaceRoot).catch(() => null);
    const declared = loaded?.config.mcpServers?.find((server) => server.name.toLowerCase() === name.trim().toLowerCase());
    if (!declared) {
      ctx.statusOutput.write(`Servidor MCP não encontrado: ${name}\n`);
      return false;
    }
    const answer = await ctx.io.question(
      `Iniciar o servidor MCP do projeto "${declared.name}" (${declared.command} ${(declared.args ?? []).join(' ')})? [s/N]: `,
    );
    if (!answer || !/^[sSyY]/.test(answer.trim())) {
      ctx.output.write('Início cancelado.\n');
      return false;
    }
    config = service.addServer(declared);
  }
  try {
    const tools = await service.start(config.name);
    ctx.output.write(`MCP "${config.name}" iniciado (${tools.length} ferramenta(s)): ${tools.map((tool) => tool.name).join(', ') || 'nenhuma'}\n`);
    return true;
  } catch (error) {
    ctx.statusOutput.write(`${errorMessage(error, 'Falha ao iniciar o servidor MCP.')}\n`);
    return false;
  }
}

async function providerAddWizard(ctx: SlashContext): Promise<void> {
  const ask = async (label: string): Promise<string | null> => ctx.io.question(label);
  const name = await ask('Nome do provedor: ');
  if (name === null) return;
  const baseUrl = await ask('Base URL (ex.: https://openrouter.ai/api/v1): ');
  if (baseUrl === null) return;
  const modelId = await ask('Model ID: ');
  if (modelId === null) return;
  const apiKey = await ctx.io.secret('API key (Enter para deixar em branco): ');
  if (apiKey === null) return;
  const streamAnswer = await ask('Streaming de respostas? [S/n]: ');
  if (streamAnswer === null) return;

  if (!baseUrl.trim() || !modelId.trim()) {
    ctx.statusOutput.write('Base URL e Model ID são obrigatórios; provedor não salvo.\n');
    return;
  }

  const provider = ctx.app.providerService.create({
    name: name.trim() || 'Provedor',
    adapter: 'openai-compatible',
    baseUrl: baseUrl.trim(),
    modelId: modelId.trim(),
    apiKey: apiKey.trim() || undefined,
    stream: !streamAnswer.trim().toLowerCase().startsWith('n'),
    params: {},
  });
  setOverrides(ctx.app, ctx.state, { providerId: provider.id, modelId: null });
  ctx.output.write(`Provedor "${provider.name}" salvo e ativo nesta sessão.\n`);
  await printTestResult(ctx, { id: provider.id });
}

async function handleSlashCommand(ctx: SlashContext, rawLine: string): Promise<boolean> {
  const trimmed = rawLine.trim().slice(1);
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const command = (parts[0] ?? '').toLowerCase();
  const args = parts.slice(1);
  const { app, io, output, statusOutput, state, renderer } = ctx;

  switch (command) {
    case 'help':
      output.write(`${HELP_TEXT}\n`);
      return false;
    case 'exit':
    case 'quit':
      return true;
    case 'clear':
      if (output.isTTY) output.write('\x1b[2J\x1b[3J\x1b[H');
      return false;
    case 'cancel':
      output.write('Nenhuma execução em andamento. Durante uma tarefa, pressione Ctrl+C para cancelar.\n');
      return false;
    case 'status': {
      const terminal = app.terminal.getStatus();
      const lines = [
        `Provedor: ${currentProviderLabel(app, state)}`,
        `Modo: ${state.mode}`,
        `Workspace: ${path.basename(state.workspaceRoot)} (${state.workspaceRoot})`,
        `Sessão: ${state.session.title} (${state.session.id.slice(0, 8)})`,
        `Terminal: ${terminal.label}`,
      ];
      if (terminal.warning) lines.push(`Aviso: ${terminal.warning}`);
      lines.push(`Máx. iterações: ${app.config.maxIterations} · comandos: ${app.config.allowedCommands.join(', ')}`);
      output.write(`${lines.join('\n')}\n`);
      return false;
    }
    case 'providers':
      printProviders(ctx);
      return false;
    case 'provider': {
      const sub = (args[0] ?? '').toLowerCase();
      if (!sub) {
        printProviders(ctx);
        output.write('Uso: /provider add | /provider <nome|id> | /provider test | /provider remove <nome|id>\n');
        return false;
      }
      if (sub === 'add' || sub === 'new') {
        await providerAddWizard(ctx);
        return false;
      }
      if (sub === 'test') {
        const targetId = state.providerIdOverride ?? app.providerService.getActiveProviderId();
        if (!targetId) {
          statusOutput.write('Nenhum provedor configurado para testar.\n');
          return false;
        }
        await printTestResult(ctx, { id: targetId });
        return false;
      }
      if (sub === 'remove' || sub === 'delete') {
        const query = args.slice(1).join(' ');
        if (!query) {
          statusOutput.write('Uso: /provider remove <nome|id>\n');
          return false;
        }
        const found = findProvider(app.providerService.listPublic().providers, query);
        if (!found) {
          statusOutput.write(`Provedor não encontrado: ${query}\n`);
          return false;
        }
        const answer = await io.question(`Remover o provedor "${found.name}"? [s/N]: `);
        if (answer && /^[sSyY]/.test(answer.trim())) {
          app.providerService.remove(found.id);
          if (state.providerIdOverride === found.id) setOverrides(app, state, { providerId: null });
          output.write(`Provedor "${found.name}" removido.\n`);
        } else {
          output.write('Remoção cancelada.\n');
        }
        return false;
      }
      const found = findProvider(app.providerService.listPublic().providers, args.join(' '));
      if (!found) {
        statusOutput.write(`Provedor não encontrado: ${args.join(' ')}\n`);
        printProviders(ctx);
        return false;
      }
      setOverrides(app, state, { providerId: found.id });
      output.write(`Provedor ativo nesta sessão: ${found.name} (${found.modelId})\n`);
      return false;
    }
    case 'model': {
      if (args.length === 0) {
        output.write(`Modelo atual: ${currentProviderLabel(app, state)}\n`);
        return false;
      }
      const modelId = args.join(' ');
      setOverrides(app, state, { modelId });
      output.write(`Modelo desta sessão: ${modelId}\n`);
      return false;
    }
    case 'sessions': {
      const sessions = app.sessionService.list();
      if (sessions.length === 0) {
        output.write('Nenhuma conversa salva.\n');
        return false;
      }
      const lines = sessions.map(
        (session) =>
          `  ${session.id === state.session.id ? '›' : ' '} ${session.id.slice(0, 8)}  ${truncateInline(session.title, 48)} (${session.workspaceName}, ${relativeTime(session.updatedAt)})`,
      );
      output.write(`Conversas:\n${lines.join('\n')}\nUse /resume <id|título> para abrir outra.\n`);
      return false;
    }
    case 'resume': {
      const query = args.join(' ');
      if (!query) {
        statusOutput.write('Uso: /resume <id|título>\n');
        return false;
      }
      const sessions = app.sessionService.list();
      const normalized = query.toLowerCase();
      const byId = sessions.find((session) => session.id.toLowerCase() === normalized);
      const byPrefix = sessions.filter((session) => session.id.toLowerCase().startsWith(normalized));
      const byTitle = sessions.find((session) => session.title.toLowerCase() === normalized);
      const target = byId ?? (byPrefix.length === 1 ? byPrefix[0] : undefined) ?? byTitle;
      if (!target) {
        statusOutput.write(`Conversa não encontrada: ${query}\n`);
        return false;
      }
      if (app.agentService.isSessionRunning(target.id)) {
        statusOutput.write('Essa conversa já está em execução.\n');
        return false;
      }
      state.session = app.sessionService.require(target.id);
      state.workspaceRoot = await app.workspacePolicy.reauthorize(state.session.workspacePath);
      try {
        await applyWorkspaceSettings(app, state, state.workspaceRoot);
      } catch (error) {
        statusOutput.write(`Configuração do projeto inválida: ${errorMessage(error, 'inválida')}\n`);
      }
      output.write(`Conversa aberta: ${state.session.title} (${path.basename(state.workspaceRoot)})\n`);
      return false;
    }
    case 'new': {
      state.session = app.sessionService.create({ workspacePath: state.workspaceRoot });
      output.write(`Nova conversa em ${path.basename(state.workspaceRoot)}.\n`);
      return false;
    }
    case 'workspace': {
      if (args.length === 0) {
        const workspaces = await app.workspacePolicy.listWorkspaces();
        const names = workspaces.map((workspace) => (workspace.path === '.' ? `${workspace.name} (raiz)` : workspace.name)).join(', ');
        output.write(`Workspace atual: ${path.basename(state.workspaceRoot)} (${state.workspaceRoot})\nRaiz autorizada: ${app.workspacePolicy.allowedRoot}\nOpções: ${names}\n`);
        return false;
      }
      const canonical = await app.workspacePolicy.authorize(args.join(' '));
      state.workspaceRoot = canonical;
      state.session = app.sessionService.create({ workspacePath: canonical });
      try {
        await applyWorkspaceSettings(app, state, canonical);
      } catch (error) {
        statusOutput.write(`Configuração do projeto inválida: ${errorMessage(error, 'inválida')}\n`);
      }
      output.write(`Nova conversa em ${path.basename(canonical)} (${canonical}).\n`);
      return false;
    }
    case 'tools': {
      const lines = app.toolRegistry.definitions().map((tool) => `  ${tool.name} — ${truncateInline(tool.description, 110)}`);
      output.write(`Ferramentas:\n${lines.join('\n')}\n`);
      return false;
    }
    case 'mode': {
      if (args.length === 0) {
        output.write(`Modo atual: ${state.mode}\nUso: /mode plan ou /mode build\n`);
        return false;
      }
      const next = args[0].toLowerCase();
      if (next !== 'plan' && next !== 'build') {
        statusOutput.write('Modo inválido. Use /mode plan ou /mode build.\n');
        return false;
      }
      state.mode = next;
      state.modeExplicit = true;
      output.write(
        next === 'plan'
          ? 'Modo plan ativo: somente leitura (escritas e terminal bloqueados no backend).\n'
          : 'Modo build ativo.\n',
      );
      return false;
    }
    case 'permissions': {
      const sub = (args[0] ?? '').toLowerCase();
      if (sub === 'set') {
        const tool = args[1];
        const decision = args[2];
        if (!tool || !decision || !isPermissionDecision(decision)) {
          statusOutput.write('Uso: /permissions set <ferramenta> <allow|ask|deny>\n');
          return false;
        }
        const overrides = loadUserPermissionOverrides(app);
        overrides[tool] = decision;
        saveUserPermissionOverrides(app, overrides);
        state.permissions.set(tool, decision);
        output.write(`Permissão de ${tool}: ${decision}\n`);
        return false;
      }
      if (sub === 'reset') {
        saveUserPermissionOverrides(app, {});
        state.permissions = await buildPermissionsForWorkspace(app, state.workspaceRoot);
        output.write('Permissões restauradas para padrões + projeto.\n');
        return false;
      }
      if (sub && sub !== 'show') {
        statusOutput.write('Uso: /permissions [show|set <ferramenta> <allow|ask|deny>|reset]\n');
        return false;
      }
      const known = [...new Set([...app.toolRegistry.names(), ...Object.keys(defaultPermissions().toRecord())])].sort();
      const lines = known.map((tool) => `  ${tool}: ${state.permissions.get(tool)}`);
      output.write(`Permissões atuais:\n${lines.join('\n')}\n`);
      return false;
    }
    case 'checkpoints':
      await printCheckpoints(ctx);
      return false;
    case 'undo': {
      const result = await app.snapshots.undo(state.workspaceRoot, state.session.id);
      printRestore(ctx, result, 'Undo');
      return false;
    }
    case 'redo': {
      const result = await app.snapshots.redo(state.workspaceRoot, state.session.id);
      printRestore(ctx, result, 'Redo');
      return false;
    }
    case 'rewind': {
      const query = args[0];
      if (!query) {
        statusOutput.write('Uso: /rewind <id-do-checkpoint>\n');
        return false;
      }
      const list = await app.snapshots.list(state.workspaceRoot, state.session.id);
      const found = list.find(
        (entry) => entry.checkpoint.id === query || entry.checkpoint.id.toLowerCase().startsWith(query.toLowerCase()),
      );
      if (!found) {
        statusOutput.write(`Checkpoint não encontrado: ${query}\n`);
        return false;
      }
      const result = await app.snapshots.rewindTo(state.workspaceRoot, state.session.id, found.checkpoint.id);
      printRestore(ctx, result, 'Rewind');
      return false;
    }
    case 'diff': {
      let isGit = false;
      try {
        await fs.stat(path.join(state.workspaceRoot, '.git'));
        isGit = true;
      } catch {
        isGit = false;
      }
      if (isGit) {
        await runGitCommand(ctx, 'diff');
        return false;
      }
      const list = await app.snapshots.list(state.workspaceRoot, state.session.id);
      if (list.length === 0) {
        output.write('Sem repositório Git e sem checkpoints nesta conversa.\n');
        return false;
      }
      const base = list[0].checkpoint.before;
      const current = (await app.snapshots.scan(state.workspaceRoot)).manifest;
      const allPaths = [...new Set([...Object.keys(base), ...Object.keys(current)])].sort();
      const created = allPaths.filter((entry) => !(entry in base));
      const deleted = allPaths.filter((entry) => !(entry in current));
      const modified = allPaths.filter((entry) => entry in base && entry in current && base[entry] !== current[entry]);
      const formatList = (label: string, entries: string[]): string[] =>
        entries.length === 0 ? [] : [`${label} (${entries.length}):`, ...entries.slice(0, 100).map((entry) => `  ${entry}`)];
      const lines = [...formatList('Criados', created), ...formatList('Modificados', modified), ...formatList('Removidos', deleted)];
      output.write(lines.length > 0 ? `${lines.join('\n')}\n` : 'Nenhuma alteração desde o primeiro checkpoint.\n');
      return false;
    }
    case 'git': {
      const sub = (args[0] ?? '').toLowerCase();
      if (sub === 'status' || sub === 'diff') {
        await runGitCommand(ctx, sub);
      } else {
        output.write('Uso: /git status ou /git diff\n');
      }
      return false;
    }
    case 'context': {
      const sub = (args[0] ?? 'usage').toLowerCase();
      const report = await app.agentService.getContextReport(state.session.id);
      if (sub === 'inspect') {
        const lines = [
          `Uso: ${report.percent}% (${report.estimatedTokens}/${report.windowTokens} tokens, ${report.messageCount} mensagens efetivas)`,
          `Limiares: compactação ${report.compactThresholdPercent}% · crítico ${report.criticalThresholdPercent}%`,
          report.storedCompaction
            ? `Compactação armazenada: nível ${report.storedCompaction.level}, cobrindo ${report.storedCompaction.coveredCount} mensagens (${report.storedCompaction.beforeTokens} → ${report.storedCompaction.afterTokens} tokens)`
            : 'Compactação armazenada: nenhuma',
        ];
        if (report.state) lines.push('', JSON.stringify(report.state, null, 2));
        else lines.push('Estado estruturado: ainda não registrado (é atualizado ao fim de execuções).');
        output.write(`${lines.join('\n')}\n`);
        return false;
      }
      const b = report.breakdown;
      output.write(
        `${[
          `Context usage: ${report.percent}% (${report.estimatedTokens}/${report.windowTokens} tokens estimados)`,
          `Compression threshold: ${report.compactThresholdPercent}%`,
          `Critical threshold: ${report.criticalThresholdPercent}%`,
          `Breakdown: sistema ${b.systemTokens} · você ${b.userTokens} · assistente ${b.assistantTokens} · ferramentas ${b.toolTokens}`,
          report.storedCompaction ? `Resumo compactado ativo (nível ${report.storedCompaction.level})` : '',
        ].filter(Boolean).join('\n')}\n`,
      );
      return false;
    }
    case 'compact': {
      const force = args[0]?.toLowerCase() === 'force';
      const result = await app.agentService.compactSession(state.session.id, { force });
      output.write(
        `Compactação nível ${result.level}: ${result.beforeTokens} → ${result.afterTokens} tokens${result.degraded ? ' (local/degradado — histórico original preservado)' : ''}\n`,
      );
      return false;
    }
    case 'memory': {
      const sub = (args[0] ?? 'show').toLowerCase();
      if (sub === 'search') {
        const query = args.slice(1).join(' ');
        if (!query) {
          statusOutput.write('Uso: /memory search <termo>\n');
          return false;
        }
        const matches = await searchMemory(state.workspaceRoot, query);
        output.write(matches.length > 0 ? `${matches.map((match) => `  ${match.topic}:${match.line} ${match.preview}`).join('\n')}\n` : 'Nenhuma memória encontrada.\n');
        return false;
      }
      if (sub === 'clear') {
        const topic = args[1];
        const answer = await io.question(`Limpar a memória${topic ? ` do tópico "${topic}"` : ' do projeto'}? [s/N]: `);
        if (answer && /^[sSyY]/.test(answer.trim())) {
          const removed = await clearMemory(state.workspaceRoot, topic);
          output.write(`Memória limpa (${removed.length} arquivo(s) removido(s)).\n`);
        } else {
          output.write('Limpeza cancelada.\n');
        }
        return false;
      }
      if (sub === 'remember') {
        const topic = args[1];
        const text = args.slice(2).join(' ');
        if (!topic || !text) {
          statusOutput.write('Uso: /memory remember <tópico> <texto>\n');
          return false;
        }
        const remembered = await rememberInProject(state.workspaceRoot, { topic, content: text, source: 'cli' });
        output.write(remembered.added ? `Memorizado em "${remembered.topic}".\n` : `Já estava memorizado em "${remembered.topic}".\n`);
        return false;
      }
      if (sub === 'show') {
        if (args[1]) {
          const content = await readMemoryTopic(state.workspaceRoot, args[1]);
          output.write(content ? `${content}\n` : `Tópico não encontrado: ${args[1]}\n`);
          return false;
        }
        const topics = await listMemoryTopics(state.workspaceRoot);
        output.write(
          topics.length > 0
            ? `Memória do projeto:\n${topics.map((topic) => `  ${topic.topic} (${topic.size} bytes, ${relativeTime(topic.updatedAt)}) — ${topic.summary}`).join('\n')}\n`
            : 'Nenhuma memória salva neste projeto.\n',
        );
        return false;
      }
      statusOutput.write('Uso: /memory [show [tópico]|search <termo>|remember <tópico> <texto>|clear [tópico]]\n');
      return false;
    }
    case 'skills': {
      const sub = (args[0] ?? 'list').toLowerCase();
      if (sub === 'load') {
        const name = args.slice(1).join(' ');
        if (!name) {
          statusOutput.write('Uso: /skills load <nome>\n');
          return false;
        }
        const skill = await loadSkill(state.workspaceRoot, name);
        if (!skill) {
          statusOutput.write(`Skill não encontrada: ${name}\n`);
          return false;
        }
        if (!state.activeSkills.includes(skill.name)) state.activeSkills.push(skill.name);
        output.write(`Skill "${skill.name}" ativa nesta sessão (${skill.scope}, ${skill.instructions.length} caracteres no contexto).\n`);
        return false;
      }
      if (sub === 'list') {
        const skills = await discoverSkills(state.workspaceRoot);
        output.write(
          skills.length > 0
            ? `Skills:\n${skills.map((skill) => `  ${skill.name} [${skill.scope}] — ${skill.description}${state.activeSkills.includes(skill.name) ? ' (ativa)' : ''}`).join('\n')}\n`
            : 'Nenhuma skill descoberta (.ombud/skills).\n',
        );
        return false;
      }
      statusOutput.write('Uso: /skills [list|load <nome>]\n');
      return false;
    }
    case 'agents': {
      const sub = (args[0] ?? 'list').toLowerCase();
      if (sub === 'run') {
        const agentName = args[1];
        const task = args.slice(2).join(' ');
        if (!agentName || !task) {
          statusOutput.write('Uso: /agents run <nome> <tarefa>\n');
          return false;
        }
        const approver: PermissionApprover | undefined = state.autoApprove
          ? async () => true
          : async (request) => {
              renderer.dispose();
              try {
                const answer = await io.question(`\nPermitir ${request.toolName} — ${request.title}? [s/N]: `);
                return Boolean(answer && /^[sSyY]/.test(answer.trim()));
              } catch {
                return false;
              }
            };
        const result = await app.agentService.runDelegate(
          { agent: agentName, task },
          {
            depth: 0,
            workspaceRoot: state.workspaceRoot,
            sessionId: state.session.id,
            requestPermission: approver,
            emit: (event) => renderer.handle(event),
          },
        );
        const childId = typeof result.childSessionId === 'string' ? result.childSessionId.slice(0, 8) : '?';
        statusOutput.write(`${renderer.dim(`Agente ${agentName} concluído (sessão ${childId})`)}\n`);
        return false;
      }
      if (sub === 'list') {
        const { agents, warnings } = await loadAgentDefinitions(state.workspaceRoot);
        if (warnings.length > 0) statusOutput.write(`Avisos: ${warnings.join('; ')}\n`);
        output.write(
          `Agentes especializados:\n${agents.map((agent) => `  ${agent.name} [${agent.mode}/${agent.source}] — ${agent.description}`).join('\n')}\n`,
        );
        return false;
      }
      statusOutput.write('Uso: /agents [list|run <nome> <tarefa>]\n');
      return false;
    }
    case 'mcp': {
      const sub = (args[0] ?? 'list').toLowerCase();
      if (sub === 'add') {
        const name = await io.question('Nome do servidor MCP: ');
        if (name === null) return false;
        const command = await io.question('Comando (ex.: node ou caminho do executável): ');
        if (command === null) return false;
        const argLine = await io.question('Argumentos separados por espaços (Enter para nenhum): ');
        if (argLine === null) return false;
        if (!name.trim() || !command.trim()) {
          statusOutput.write('Nome e comando são obrigatórios.\n');
          return false;
        }
        const config = app.mcp.addServer({
          name: name.trim(),
          command: command.trim(),
          args: argLine.trim() ? argLine.trim().split(/\s+/) : [],
        });
        output.write(`Servidor MCP "${config.name}" cadastrado.\n`);
        const startAnswer = await io.question('Iniciar agora? [S/n]: ');
        if (startAnswer === null || !/^[nN]/.test(startAnswer.trim())) await ensureMcpStarted(ctx, config.name);
        return false;
      }
      if (sub === 'start') {
        const name = args.slice(1).join(' ');
        if (!name) {
          statusOutput.write('Uso: /mcp start <nome>\n');
          return false;
        }
        await ensureMcpStarted(ctx, name);
        return false;
      }
      if (sub === 'stop') {
        const name = args.slice(1).join(' ');
        if (!name) {
          statusOutput.write('Uso: /mcp stop <nome>\n');
          return false;
        }
        const stopped = await app.mcp.stop(name);
        output.write(stopped ? `MCP "${name}" encerrado.\n` : `Servidor não estava em execução: ${name}\n`);
        return false;
      }
      if (sub === 'test') {
        const name = args.slice(1).join(' ');
        if (!name) {
          statusOutput.write('Uso: /mcp test <nome>\n');
          return false;
        }
        const started = await ensureMcpStarted(ctx, name);
        if (started) {
          const status = app.mcp.listServers().find((server) => server.config.name.toLowerCase() === name.trim().toLowerCase());
          output.write(`Ferramentas: ${status?.tools.join(', ') || 'nenhuma'}\n`);
          await app.mcp.stop(name);
          output.write('Servidor de teste encerrado.\n');
        }
        return false;
      }
      if (sub === 'list') {
        const userServers = app.mcp.listServers();
        const loaded = await loadProjectConfig(state.workspaceRoot).catch(() => null);
        const declared = (loaded?.config.mcpServers ?? []).filter(
          (server) => !userServers.some((user) => user.config.name.toLowerCase() === server.name.toLowerCase()),
        );
        const lines = userServers.map(
          (server) =>
            `  ${server.config.name} ${server.running ? '(em execução)' : '(parado)'} — ${server.config.command} ${(server.config.args ?? []).join(' ')}${server.running ? ` · ferramentas: ${server.tools.join(', ')}` : ''}`,
        );
        for (const server of declared) {
          lines.push(`  ${server.name} [projeto — requer confirmação] — ${server.command} ${(server.args ?? []).join(' ')}`);
        }
        output.write(lines.length > 0 ? `Servidores MCP:\n${lines.join('\n')}\n` : 'Nenhum servidor MCP cadastrado. Use /mcp add.\n');
        return false;
      }
      statusOutput.write('Uso: /mcp [list|add|start <nome>|stop <nome>|test <nome>]\n');
      return false;
    }
    case 'lsp': {
      const sub = (args[0] ?? 'status').toLowerCase();
      if (sub === 'diagnostics') {
        const file = args.slice(1).join(' ');
        if (!file) {
          statusOutput.write('Uso: /lsp diagnostics <arquivo>\n');
          return false;
        }
        const diagnostics = await app.lsp.diagnostics(state.workspaceRoot, file);
        output.write(
          diagnostics.length > 0
            ? `${diagnostics.map((item) => `  ${item.line}:${item.character} ${item.severity}: ${item.message}${item.source ? ` (${item.source})` : ''}`).join('\n')}\n`
            : 'Nenhum diagnóstico.\n',
        );
        return false;
      }
      if (sub === 'status') {
        const loaded = await loadProjectConfig(state.workspaceRoot).catch(() => null);
        const configured = loaded?.config.lsp ? Object.entries(loaded.config.lsp).map(([ext, cfg]) => `  ${ext}: ${cfg.command}`) : [];
        const running = app.lsp.status();
        output.write(
          `LSP configurado no projeto:\n${configured.length > 0 ? configured.join('\n') : '  (padrão TS/JS via typescript-language-server)'}\nClientes ativos: ${running.length > 0 ? running.map((client) => client.id).join(', ') : 'nenhum'}\n`,
        );
        return false;
      }
      statusOutput.write('Uso: /lsp [status|diagnostics <arquivo>]\n');
      return false;
    }
    case 'authorize-root': {
      const targetInput = args.join(' ').trim();
      const targetAbs = path.resolve(process.cwd(), targetInput || '.');
      let canonicalPreview = targetAbs;
      try {
        canonicalPreview = await fs.realpath(targetAbs);
      } catch {
        // addAuthorizedRoot reportará o erro abaixo
      }
      const answer = await io.question(
        `Autorizar "${canonicalPreview}" como raiz de workspace do Ombud? O agente poderá ler/editar arquivos e executar comandos dentro dela. [s/N]: `,
      );
      if (!answer || !/^[sSyY]/.test(answer.trim())) {
        output.write('Autorização cancelada.\n');
        return false;
      }
      try {
        const canonical = await app.workspacePolicy.addAuthorizedRoot(targetAbs);
        persistAuthorizedRoots(app);
        const canonicalWs = await app.workspacePolicy.authorize(canonical);
        state.workspaceRoot = canonicalWs;
        state.session = app.sessionService.create({ workspacePath: canonicalWs });
        try {
          await applyWorkspaceSettings(app, state, canonicalWs);
        } catch (error) {
          statusOutput.write(`Configuração do projeto inválida: ${errorMessage(error, 'inválida')}\n`);
        }
        output.write(`Raiz autorizada: ${canonicalWs}. Nova conversa aberta nela.\n`);
      } catch (error) {
        statusOutput.write(`${errorMessage(error, 'Não foi possível autorizar a raiz.')}\n`);
      }
      return false;
    }
    case 'authorized-roots': {
      const extras = app.workspacePolicy.getAdditionalRoots();
      output.write(
        `Raiz principal: ${app.workspacePolicy.allowedRoot}\nRaízes extras autorizadas: ${extras.length > 0 ? extras.join(', ') : 'nenhuma'}\n`,
      );
      return false;
    }
    case 'unauthorize-root': {
      const target = args.join(' ').trim();
      if (!target) {
        statusOutput.write('Uso: /unauthorize-root <caminho>\n');
        return false;
      }
      try {
        const removed = await app.workspacePolicy.removeAuthorizedRoot(path.resolve(process.cwd(), target));
        persistAuthorizedRoots(app);
        output.write(removed ? `Raiz revogada: ${target}\n` : `Nenhuma raiz extra corresponde a: ${target}\n`);
      } catch (error) {
        statusOutput.write(`${errorMessage(error, 'Não foi possível revogar a raiz.')}\n`);
      }
      return false;
    }
    default:
      statusOutput.write(`Comando desconhecido: /${command}. Use /help para ver os comandos.\n`);
      return false;
  }
}

export interface RunInteractiveOptions {
  app: DiamindApp;
  io: PromptIO;
  output: OutputStreamLike;
  statusOutput: OutputStreamLike;
  session: SessionRecord;
  workspaceRoot: string;
  providerIdOverride?: string;
  modelIdOverride?: string;
  initialMode?: AgentMode;
  modeExplicit?: boolean;
  autoApprove?: boolean;
}

export async function runInteractive(options: RunInteractiveOptions): Promise<void> {
  const { app, io, output, statusOutput } = options;
  const renderer = new TerminalRenderer({ output, statusOutput });
  const state: ReplState = {
    session: options.session,
    workspaceRoot: options.workspaceRoot,
    providerIdOverride: options.providerIdOverride,
    modelIdOverride: options.modelIdOverride,
    mode: options.initialMode ?? 'build',
    permissions: defaultPermissions(),
    baseConfig: { ...app.config, allowedCommands: [...app.config.allowedCommands] },
    projectConfig: null,
    activeSkills: [],
    modeExplicit: options.modeExplicit ?? false,
    providerExplicit: options.providerIdOverride !== undefined || options.modelIdOverride !== undefined,
    autoApprove: options.autoApprove ?? false,
  };
  try {
    await applyWorkspaceSettings(app, state, state.workspaceRoot);
  } catch (error) {
    renderer.printError(`Configuração do projeto inválida: ${errorMessage(error, 'configuração inválida')}`);
  }
  const terminal = app.terminal.getStatus();

  output.write('\n');
  output.write(`${renderer.accent('◆')} ${renderer.bold('Ombud')} ${renderer.dim('— Leafole AI · agente de programação')}\n`);
  output.write(`${renderer.dim('Workspace:')} ${path.basename(state.workspaceRoot)} (${state.workspaceRoot})\n`);
  output.write(`${renderer.dim('Provedor:')}  ${currentProviderLabel(app, state)}\n`);
  output.write(`${renderer.dim('Sessão:')}    ${state.session.title} (${state.session.id.slice(0, 8)})\n`);
  output.write(`${renderer.dim('Modo:')}      ${state.mode}\n`);
  output.write(`${renderer.dim('Terminal:')}  ${terminal.label}\n`);
  if (terminal.warning) output.write(`${renderer.dim('Aviso:')}      ${terminal.warning}\n`);
  output.write(`${renderer.dim('Digite /help para comandos. Enter envia; Ctrl+J quebra linha; colar preserva quebras. Ctrl+C cancela; na entrada vazia, sai.')}\n\n`);

  const slashCtx: SlashContext = { app, io, output, statusOutput, renderer, state };

  while (true) {
    let line: string | null;
    try {
      line = await io.question('› ');
    } catch (error) {
      if (error instanceof CancelledInputError) {
        output.write('\n');
        break;
      }
      throw error;
    }
    if (line === null) break;
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (state.mode === 'plan' && /^(aprovado|aprove|approve|approved)$/i.test(trimmed)) {
      state.mode = 'build';
      state.modeExplicit = true;
      output.write('Plano aprovado — modo build ativo. Envie a instrução para implementar.\n');
      continue;
    }

    if (trimmed.startsWith('/')) {
      try {
        const shouldExit = await handleSlashCommand(slashCtx, trimmed);
        if (shouldExit) break;
      } catch (error) {
        if (error instanceof CancelledInputError) {
          output.write('Operação cancelada.\n');
          continue;
        }
        renderer.printError(errorMessage(error, 'Erro ao executar o comando.'));
      }
      continue;
    }

    let skillInstructions: string | undefined;
    if (state.activeSkills.length > 0) {
      const parts: string[] = [];
      for (const skillName of state.activeSkills) {
        const loaded = await loadSkill(state.workspaceRoot, skillName).catch(() => null);
        if (loaded) parts.push(`## Skill ativa: ${loaded.name}\n${loaded.instructions}`);
      }
      if (parts.length > 0) skillInstructions = parts.join('\n\n');
    }

    await executeTurn({
      app,
      sessionId: state.session.id,
      content: line,
      renderer,
      io,
      mode: state.mode,
      permissions: state.permissions,
      autoApprove: state.autoApprove,
      additionalInstructions: skillInstructions,
    });
  }
}
