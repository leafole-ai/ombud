import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Diamond,
  FolderGit2,
  Loader2,
  Menu,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { api, ApiError, isAbortError } from './api';
import { ChatView } from './components/ChatView';
import { Composer } from './components/Composer';
import { Spinner } from './components/Markdown';
import { SettingsView } from './components/SettingsView';
import type {
  AgentEvent,
  LiveRunState,
  MessageRecord,
  ProviderPreset,
  PublicProvider,
  RunNotice,
  SessionDetail,
  SessionRecord,
  SessionSummary,
  StatusInfo,
  ToolExecutionRecord,
  WorkspaceInfo,
} from './types';
import { formatRelativeTime, truncateMiddle } from './utils';

const WORKSPACE_STORAGE_KEY = 'diamind.workspace';
const SESSION_STORAGE_KEY = 'diamind.session';

type View = 'chat' | 'settings';

function basenamePath(value: string): string {
  const normalized = value.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

function toSummary(session: SessionRecord, messageCount = 0): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    workspacePath: session.workspacePath,
    workspaceName: session.workspaceName ?? basenamePath(session.workspacePath),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount,
  };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return fallback;
}

function upsertMessage(messages: MessageRecord[], next: MessageRecord): MessageRecord[] {
  const index = messages.findIndex((message) => message.id === next.id);
  if (index < 0) return [...messages, next];
  return messages.map((message, position) => (position === index ? next : message));
}

function upsertExecution(executions: ToolExecutionRecord[], next: ToolExecutionRecord): ToolExecutionRecord[] {
  const index = executions.findIndex((execution) => execution.id === next.id);
  if (index < 0) return [...executions, next];
  return executions.map((execution, position) => (position === index ? next : execution));
}

function extractToolError(result: Record<string, unknown>): string | null {
  const error = result.error;
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string') return message;
  }
  if (typeof error === 'string') return error;
  return null;
}

export default function App() {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [workspacesRoot, setWorkspacesRoot] = useState('');
  const [selectedWorkspace, setSelectedWorkspace] = useState('.');
  const [providers, setProviders] = useState<PublicProvider[]>([]);
  const [activeProviderId, setActiveProviderId] = useState<string | null>(null);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionFilter, setSessionFilter] = useState('');
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [view, setView] = useState<View>('chat');
  const [loading, setLoading] = useState(true);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [liveRun, setLiveRun] = useState<LiveRunState | null>(null);
  const [notice, setNotice] = useState<RunNotice | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);

  const currentSessionIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const activeProvider = useMemo(
    () => providers.find((provider) => provider.id === activeProviderId) ?? null,
    [activeProviderId, providers],
  );

  const filteredSessions = useMemo(() => {
    const query = sessionFilter.trim().toLowerCase();
    if (!query) return sessions;
    return sessions.filter(
      (session) => session.title.toLowerCase().includes(query) || session.workspaceName.toLowerCase().includes(query),
    );
  }, [sessionFilter, sessions]);

  const isRunningHere = Boolean(liveRun && detail && liveRun.sessionId === detail.session.id);
  const runningElsewhere = Boolean(liveRun && (!detail || liveRun.sessionId !== detail.session.id));

  useEffect(() => {
    void bootstrap();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function bootstrap(): Promise<void> {
    setLoading(true);
    setFatalError(null);
    try {
      const [statusRes, wsRes, provRes, presetsRes, sessRes] = await Promise.all([
        api.status(),
        api.workspaces(),
        api.providers(),
        api.presets(),
        api.sessions(),
      ]);
      setStatus(statusRes);
      setWorkspaces(wsRes.workspaces);
      setWorkspacesRoot(wsRes.allowedRoot);
      setProviders(provRes.providers);
      setActiveProviderId(provRes.activeProviderId);
      setPresets(presetsRes.presets);
      setSessions(sessRes.sessions);

      const savedWorkspace = window.localStorage.getItem(WORKSPACE_STORAGE_KEY);
      const initialWorkspace = wsRes.workspaces.find((workspace) => workspace.path === savedWorkspace) ?? wsRes.workspaces[0];
      const initialWorkspacePath = initialWorkspace?.path ?? '.';
      setSelectedWorkspace(initialWorkspacePath);
      if (initialWorkspace) window.localStorage.setItem(WORKSPACE_STORAGE_KEY, initialWorkspace.path);

      let list = sessRes.sessions;
      if (list.length === 0) {
        const created = await api.createSession(initialWorkspacePath);
        list = [toSummary(created.session)];
        setSessions(list);
      }
      const savedSession = window.localStorage.getItem(SESSION_STORAGE_KEY);
      const initialSession = list.find((session) => session.id === savedSession) ?? list[0];
      if (initialSession) {
        await openSession(initialSession.id, wsRes.workspaces);
      }
    } catch (error) {
      setFatalError(
        errorMessage(
          error,
          'Não foi possível conectar ao servidor local do Diamind. Verifique se o servidor está em execução (npm run dev) e tente novamente.',
        ),
      );
    } finally {
      setLoading(false);
    }
  }

  async function openSession(id: string, knownWorkspaces: WorkspaceInfo[] = workspaces): Promise<void> {
    currentSessionIdRef.current = id;
    setCurrentSessionId(id);
    window.localStorage.setItem(SESSION_STORAGE_KEY, id);
    const nextDetail = await api.getSession(id);
    setDetail(nextDetail);
    const workspace = knownWorkspaces.find((item) => item.canonicalPath === nextDetail.session.workspacePath);
    if (workspace) {
      setSelectedWorkspace(workspace.path);
      window.localStorage.setItem(WORKSPACE_STORAGE_KEY, workspace.path);
    }
    setView('chat');
    setNotice(null);
    setBannerError(null);
    setSidebarOpen(false);
  }

  async function refreshDetail(id: string): Promise<SessionDetail> {
    const nextDetail = await api.getSession(id);
    if (currentSessionIdRef.current === id) setDetail(nextDetail);
    return nextDetail;
  }

  async function refreshSessions(): Promise<void> {
    const res = await api.sessions();
    setSessions(res.sessions);
  }

  async function refreshProviders(): Promise<void> {
    const res = await api.providers();
    setProviders(res.providers);
    setActiveProviderId(res.activeProviderId);
  }

  async function finalizeRun(sessionId: string, runId?: string | null): Promise<void> {
    await Promise.allSettled([refreshDetail(sessionId), refreshSessions()]);
    setLiveRun((previous) => {
      if (!previous || previous.sessionId !== sessionId) return previous;
      if (runId && previous.runId && previous.runId !== runId) return previous;
      return null;
    });
  }

  async function handleSelectSession(id: string): Promise<void> {
    try {
      await openSession(id);
    } catch (error) {
      setBannerError(errorMessage(error, 'Não foi possível abrir a conversa.'));
    }
  }

  async function handleNewChat(): Promise<void> {
    setBannerError(null);
    if (detail && detail.messages.length === 0 && !liveRun) {
      const currentWorkspace = workspaces.find((workspace) => workspace.canonicalPath === detail.session.workspacePath);
      if (currentWorkspace && currentWorkspace.path !== selectedWorkspace) {
        try {
          const { session } = await api.updateSession(detail.session.id, { workspace: selectedWorkspace });
          setDetail((previous) => (previous ? { ...previous, session } : previous));
          setSessions((previous) =>
            previous.map((item) => (item.id === session.id ? toSummary(session, item.messageCount) : item)),
          );
        } catch (error) {
          setBannerError(errorMessage(error, 'Não foi possível trocar o workspace da conversa vazia.'));
          return;
        }
      }
      setView('chat');
      setSidebarOpen(false);
      return;
    }

    try {
      const { session } = await api.createSession(selectedWorkspace);
      setSessions((previous) => [toSummary(session), ...previous]);
      await openSession(session.id);
    } catch (error) {
      setBannerError(errorMessage(error, 'Não foi possível criar uma nova conversa.'));
    }
  }

  async function handleWorkspaceSelect(path: string): Promise<void> {
    setSelectedWorkspace(path);
    window.localStorage.setItem(WORKSPACE_STORAGE_KEY, path);
    setBannerError(null);
    if (!detail) return;

    if (detail.messages.length === 0 && !liveRun) {
      try {
        const { session } = await api.updateSession(detail.session.id, { workspace: path });
        setDetail((previous) => (previous ? { ...previous, session } : previous));
        setSessions((previous) =>
          previous.map((item) => (item.id === session.id ? toSummary(session, item.messageCount) : item)),
        );
      } catch (error) {
        setBannerError(errorMessage(error, 'Não foi possível trocar o workspace da conversa vazia.'));
      }
      return;
    }

    try {
      const { session } = await api.createSession(path);
      setSessions((previous) => [toSummary(session), ...previous]);
      await openSession(session.id);
    } catch (error) {
      setBannerError(errorMessage(error, 'Não foi possível abrir o workspace selecionado.'));
    }
  }

  async function handleDeleteConfirmed(): Promise<void> {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    try {
      await api.deleteSession(targetId);
      const listRes = await api.sessions();
      setSessions(listRes.sessions);
      if (targetId === currentSessionIdRef.current) {
        const next = listRes.sessions[0];
        if (next) {
          await openSession(next.id);
        } else {
          const created = await api.createSession(selectedWorkspace);
          const summary = toSummary(created.session);
          setSessions([summary]);
          await openSession(created.session.id);
        }
      }
    } catch (error) {
      setBannerError(errorMessage(error, 'Não foi possível excluir a conversa.'));
    }
  }

  async function stopRun(): Promise<void> {
    const controller = abortRef.current;
    const runId = liveRun?.runId ?? null;
    setLiveRun((previous) => (previous ? { ...previous, statusLabel: 'Cancelando…' } : previous));
    if (runId) {
      try {
        const res = await api.cancelRun(runId);
        if (!res.cancelled) controller?.abort();
        else window.setTimeout(() => controller?.abort(), 2_500);
      } catch {
        controller?.abort();
      }
    } else {
      controller?.abort();
    }
  }

  async function sendMessage(content: string): Promise<void> {
    if (!detail || liveRun) return;
    if (!activeProvider) {
      setView('settings');
      return;
    }

    const sessionId = detail.session.id;
    const optimistic: MessageRecord = {
      id: `local-${crypto.randomUUID()}`,
      sessionId,
      role: 'user',
      content,
      toolCalls: null,
      toolCallId: null,
      name: null,
      createdAt: new Date().toISOString(),
    };
    setDetail((previous) => (previous ? { ...previous, messages: [...previous.messages, optimistic] } : previous));
    setNotice(null);
    setBannerError(null);
    setLiveRun({
      runId: null,
      sessionId,
      status: 'connecting',
      statusLabel: 'Conectando ao provedor…',
      assistant: null,
      liveTools: [],
      startedAt: new Date().toISOString(),
    });

    const controller = new AbortController();
    abortRef.current = controller;
    let eventRunId: string | null = null;
    let terminalSeen = false;

    const handleEvent = (event: AgentEvent): void => {
      switch (event.type) {
        case 'run_started': {
          eventRunId = event.runId;
          setLiveRun((previous) =>
            previous && previous.sessionId === sessionId
              ? { ...previous, runId: event.runId, status: 'connecting', statusLabel: 'Conectando ao provedor…' }
              : previous,
          );
          setSessions((previous) => previous.map((item) => (item.id === sessionId ? { ...item, title: event.title } : item)));
          setDetail((previous) =>
            previous && previous.session.id === sessionId
              ? { ...previous, session: { ...previous.session, title: event.title } }
              : previous,
          );
          break;
        }
        case 'session_updated': {
          setSessions((previous) => previous.map((item) => (item.id === sessionId ? { ...item, title: event.title } : item)));
          setDetail((previous) =>
            previous && previous.session.id === sessionId
              ? { ...previous, session: { ...previous.session, title: event.title } }
              : previous,
          );
          break;
        }
        case 'status': {
          setLiveRun((previous) =>
            previous && previous.sessionId === sessionId ? { ...previous, status: event.status, statusLabel: event.label } : previous,
          );
          break;
        }
        case 'assistant_started': {
          setLiveRun((previous) =>
            previous && previous.sessionId === sessionId
              ? { ...previous, assistant: { messageId: event.messageId, content: '' } }
              : previous,
          );
          break;
        }
        case 'assistant_delta': {
          setLiveRun((previous) => {
            if (!previous || previous.sessionId !== sessionId) return previous;
            const current =
              previous.assistant && previous.assistant.messageId === event.messageId ? previous.assistant.content : '';
            return { ...previous, assistant: { messageId: event.messageId, content: current + event.delta } };
          });
          break;
        }
        case 'assistant_completed': {
          const message = event.message;
          setDetail((previous) =>
            previous && previous.session.id === sessionId ? { ...previous, messages: upsertMessage(previous.messages, message) } : previous,
          );
          setLiveRun((previous) =>
            previous && previous.assistant?.messageId === message.id ? { ...previous, assistant: null } : previous,
          );
          break;
        }
        case 'tool_started': {
          const execution: ToolExecutionRecord = {
            id: event.executionId,
            runId: eventRunId ?? '',
            sessionId,
            toolName: event.name,
            arguments: event.argumentsPreview,
            status: 'running',
            result: null,
            error: null,
            durationMs: null,
            startedAt: new Date().toISOString(),
            finishedAt: null,
            action: event.action,
            title: event.title,
          };
          setLiveRun((previous) =>
            previous && previous.sessionId === sessionId
              ? { ...previous, status: 'executing_tool', statusLabel: `${event.title.replace(/…$/, '')}…`, liveTools: upsertExecution(previous.liveTools, execution) }
              : previous,
          );
          break;
        }
        case 'tool_completed': {
          setLiveRun((previous) => {
            if (!previous || previous.sessionId !== sessionId) return previous;
            return {
              ...previous,
              liveTools: previous.liveTools.map((execution) =>
                execution.id === event.executionId
                  ? {
                      ...execution,
                      status: event.ok ? 'completed' : 'failed',
                      result: JSON.stringify(event.result),
                      error: extractToolError(event.result),
                      durationMs: event.durationMs,
                      finishedAt: new Date().toISOString(),
                    }
                  : execution,
              ),
            };
          });
          break;
        }
        case 'run_completed': {
          terminalSeen = true;
          void finalizeRun(sessionId, event.runId);
          break;
        }
        case 'run_failed': {
          terminalSeen = true;
          setNotice({ kind: 'error', message: event.message, sessionId });
          void finalizeRun(sessionId, event.runId);
          break;
        }
        case 'run_cancelled': {
          terminalSeen = true;
          setNotice({ kind: 'cancelled', message: 'Execução cancelada.', sessionId });
          void finalizeRun(sessionId, event.runId);
          break;
        }
      }
    };

    try {
      await api.streamMessage(sessionId, content, { signal: controller.signal, onEvent: handleEvent });
      if (!terminalSeen) {
        await finalizeRun(sessionId, eventRunId);
      }
    } catch (error) {
      if (isAbortError(error)) {
        setNotice({ kind: 'cancelled', message: 'Execução cancelada.', sessionId });
      } else {
        setNotice({ kind: 'error', message: errorMessage(error, 'Falha ao executar a tarefa. Tente novamente.'), sessionId });
      }
      await finalizeRun(sessionId, eventRunId);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  const composerDisabledReason = !detail
    ? 'Carregando conversa…'
    : !activeProvider
      ? 'Configure um provedor para começar.'
      : runningElsewhere
        ? 'Uma execução está em andamento em outra conversa.'
        : null;

  const topbarSubtitle = view === 'settings'
    ? 'Provedores OpenAI-compatible e terminal'
    : detail
      ? `${detail.session.workspaceName ?? ''}${activeProvider ? ` · ${activeProvider.name} · ${activeProvider.modelId}` : ' · nenhum provedor'}`
      : '';

  return (
    <div className="app-shell">
      <aside className={`sidebar${sidebarOpen ? ' sidebar--open' : ''}`} aria-label="Painel lateral">
        <div className="brand-row">
          <button
            type="button"
            className="brand"
            onClick={() => {
              setView('chat');
              setSidebarOpen(false);
            }}
            aria-label="Ir para a conversa"
          >
            <span className="brand-mark" aria-hidden="true">
              <Diamond size={18} />
            </span>
            <span className="brand-text">
              <strong>Diamind</strong>
              <small>Leafole AI</small>
            </span>
          </button>
          <button type="button" className="icon-button sidebar-close" onClick={() => setSidebarOpen(false)} aria-label="Fechar painel">
            <X size={18} />
          </button>
        </div>

        <button type="button" className="button button-primary new-chat-button" onClick={() => void handleNewChat()} disabled={loading}>
          <Plus size={16} /> Nova conversa
        </button>

        <label className="sidebar-field">
          <span>Workspace</span>
          <span className="select-wrap">
            <FolderGit2 size={15} />
            <select
              value={selectedWorkspace}
              onChange={(event) => void handleWorkspaceSelect(event.target.value)}
              disabled={workspaces.length === 0 || loading}
              aria-label="Selecionar workspace para novas conversas"
            >
              {workspaces.map((workspace) => (
                <option key={workspace.path} value={workspace.path}>
                  {workspace.path === '.' ? `${workspace.name} (raiz autorizada)` : workspace.name}
                </option>
              ))}
            </select>
          </span>
          {workspacesRoot ? <small title={workspacesRoot}>{truncateMiddle(workspacesRoot, 44)}</small> : null}
        </label>

        <label className="sidebar-field">
          <span>Conversas</span>
          <span className="search-wrap">
            <Search size={15} />
            <input value={sessionFilter} onChange={(event) => setSessionFilter(event.target.value)} placeholder="Buscar conversas" aria-label="Buscar conversas" />
          </span>
        </label>

        <nav className="session-list" aria-label="Histórico de conversas">
          {filteredSessions.length === 0 ? (
            <p className="session-empty">{sessions.length === 0 ? 'Nenhuma conversa ainda.' : 'Nenhuma conversa encontrada.'}</p>
          ) : (
            filteredSessions.map((session) => {
              const active = session.id === currentSessionId;
              const running = liveRun?.sessionId === session.id;
              return (
                <div key={session.id} className={`session-item${active ? ' session-item--active' : ''}`}>
                  <button type="button" className="session-main" onClick={() => void handleSelectSession(session.id)} aria-pressed={active}>
                    <span className="session-title">
                      {running ? <Loader2 size={14} className="spin" /> : <MessageSquare size={14} />}
                      <span>{session.title}</span>
                    </span>
                    <span className="session-meta">
                      {session.workspaceName} · {formatRelativeTime(session.updatedAt)}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-button session-delete"
                    onClick={() => setDeleteTarget(session)}
                    disabled={running}
                    title={running ? 'Execução em andamento' : 'Excluir conversa'}
                    aria-label={`Excluir conversa ${session.title}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })
          )}
        </nav>

        <div className="sidebar-footer">
          <div className="provider-chip" title={activeProvider ? `${activeProvider.baseUrl}` : undefined}>
            <span className={`provider-dot${activeProvider ? ' provider-dot--on' : ''}`} aria-hidden="true" />
            <span>{activeProvider ? `${activeProvider.name} · ${activeProvider.modelId}` : 'Nenhum provedor configurado'}</span>
          </div>
          <button
            type="button"
            className={`nav-button${view === 'settings' ? ' nav-button--active' : ''}`}
            onClick={() => {
              setView('settings');
              setSidebarOpen(false);
            }}
          >
            <Settings size={16} /> Configurações
          </button>
          <p className="sidebar-version">Diamind MVP · dados locais neste computador</p>
        </div>
      </aside>

      {sidebarOpen ? (
        <button type="button" className="sidebar-scrim" onClick={() => setSidebarOpen(false)} aria-label="Fechar painel lateral" />
      ) : null}

      <main className="main-panel">
        <header className="topbar">
          <button type="button" className="icon-button menu-button" onClick={() => setSidebarOpen(true)} aria-label="Abrir painel lateral">
            <Menu size={19} />
          </button>
          <div className="topbar-title">
            <h1>{view === 'settings' ? 'Configurações' : detail?.session.title ?? 'Conversa'}</h1>
            <p>{topbarSubtitle}</p>
          </div>
          <div className="topbar-actions">
            {liveRun ? (
              <span className="running-pill" role="status">
                <Loader2 size={13} className="spin" /> {liveRun.statusLabel}
              </span>
            ) : null}
            <button
              type="button"
              className={`button button-sm ${view === 'settings' ? 'button-secondary' : 'button-ghost'}`}
              onClick={() => {
                setView('settings');
                setSidebarOpen(false);
              }}
            >
              <Settings size={14} /> <span className="topbar-settings-label">Configurações</span>
            </button>
          </div>
        </header>

        {bannerError ? (
          <div className="global-banner" role="alert">
            <TriangleAlert size={16} />
            <span>{bannerError}</span>
            <button type="button" className="icon-button" onClick={() => setBannerError(null)} aria-label="Fechar aviso">
              <X size={15} />
            </button>
          </div>
        ) : null}

        {loading ? (
          <div className="loading-screen">
            <Spinner size={22} />
            <p>Conectando ao Diamind local…</p>
          </div>
        ) : fatalError ? (
          <div className="fatal-screen">
            <TriangleAlert size={28} />
            <h2>Servidor local indisponível</h2>
            <p>{fatalError}</p>
            <button type="button" className="button button-primary" onClick={() => void bootstrap()}>
              Tentar novamente
            </button>
          </div>
        ) : view === 'settings' ? (
          <div className="main-scroll">
            <SettingsView
              providers={providers}
              activeProviderId={activeProviderId}
              presets={presets}
              status={status}
              onProvidersChanged={refreshProviders}
              onBackToChat={() => setView('chat')}
            />
          </div>
        ) : (
          <>
            <ChatView
              detail={detail}
              liveRun={liveRun}
              isRunningHere={isRunningHere}
              runningElsewhere={runningElsewhere}
              onStop={() => void stopRun()}
              onGoToRunningSession={() => {
                if (liveRun) void handleSelectSession(liveRun.sessionId);
              }}
              notice={notice}
              onDismissNotice={() => setNotice(null)}
              providersConfigured={Boolean(activeProvider)}
              onOpenSettings={() => setView('settings')}
            />
            <div className="composer-wrap">
              <Composer
                disabledReason={composerDisabledReason}
                isRunning={isRunningHere}
                onSend={(content) => void sendMessage(content)}
                onStop={() => void stopRun()}
              />
            </div>
          </>
        )}
      </main>

      {deleteTarget ? (
        <div className="modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="delete-session-title" onClick={(event) => event.stopPropagation()}>
            <h2 id="delete-session-title">Excluir conversa?</h2>
            <p>
              “{deleteTarget.title}” e o histórico desta conversa serão removidos deste computador. Esta ação não pode ser desfeita.
            </p>
            <div className="modal-actions">
              <button type="button" className="button button-ghost" onClick={() => setDeleteTarget(null)}>
                Cancelar
              </button>
              <button type="button" className="button button-danger" onClick={() => void handleDeleteConfirmed()}>
                <Trash2 size={15} /> Excluir
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
