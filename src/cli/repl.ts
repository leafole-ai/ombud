import path from 'node:path';
import type { DiamindApp } from '../app.js';
import { findProvider } from '../providers/service.js';
import type { PublicProvider } from '../providers/types/index.js';
import type { SessionRecord } from '../sessions/types.js';
import { CancelledInputError, type PromptIO } from './editor.js';
import { TerminalRenderer, truncateInline, type OutputStreamLike } from './render.js';

export type TurnOutcome = 'completed' | 'failed' | 'cancelled' | 'error';

export interface ReplState {
  session: SessionRecord;
  workspaceRoot: string;
  providerIdOverride?: string;
  modelIdOverride?: string;
}

const HELP_TEXT = `Comandos disponíveis:
  /help                 mostra esta ajuda
  /status               provedor, modelo, workspace e terminal atuais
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

export interface ExecuteTurnOptions {
  app: DiamindApp;
  sessionId: string;
  content: string;
  renderer: TerminalRenderer;
  io?: PromptIO;
  signal?: AbortSignal;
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
  try {
    await app.agentService.run({
      sessionId,
      userContent: content,
      signal: controller.signal,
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
  const { app, io, output, statusOutput, state } = ctx;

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
      output.write(`Nova conversa em ${path.basename(canonical)} (${canonical}).\n`);
      return false;
    }
    case 'tools': {
      const lines = app.toolRegistry.definitions().map((tool) => `  ${tool.name} — ${truncateInline(tool.description, 110)}`);
      output.write(`Ferramentas:\n${lines.join('\n')}\n`);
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
}

export async function runInteractive(options: RunInteractiveOptions): Promise<void> {
  const { app, io, output, statusOutput } = options;
  const renderer = new TerminalRenderer({ output, statusOutput });
  const state: ReplState = {
    session: options.session,
    workspaceRoot: options.workspaceRoot,
    providerIdOverride: options.providerIdOverride,
    modelIdOverride: options.modelIdOverride,
  };
  const terminal = app.terminal.getStatus();

  output.write('\n');
  output.write(`${renderer.accent('◆')} ${renderer.bold('Diamind')} ${renderer.dim('— Leafole AI · agente de programação')}\n`);
  output.write(`${renderer.dim('Workspace:')} ${path.basename(state.workspaceRoot)} (${state.workspaceRoot})\n`);
  output.write(`${renderer.dim('Provedor:')}  ${currentProviderLabel(app, state)}\n`);
  output.write(`${renderer.dim('Sessão:')}    ${state.session.title} (${state.session.id.slice(0, 8)})\n`);
  output.write(`${renderer.dim('Terminal:')}  ${terminal.label}\n`);
  if (terminal.warning) output.write(`${renderer.dim('Aviso:')}      ${terminal.warning}\n`);
  output.write(`${renderer.dim('Digite /help para comandos. Ctrl+C cancela a execução; na entrada vazia, sai.')}\n\n`);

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

    await executeTurn({ app, sessionId: state.session.id, content: line, renderer, io });
  }
}
