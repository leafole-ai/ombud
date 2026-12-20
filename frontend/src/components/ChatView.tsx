import { useEffect, useRef } from 'react';
import { AlertTriangle, ArrowUp, Bot, FolderGit2, Loader2, Settings2, Square, XCircle } from 'lucide-react';
import type { LiveRunState, MessageRecord, RunNotice, SessionDetail, ToolExecutionRecord } from '../types';
import { formatRelativeTime, greetingForHour } from '../utils';
import { Markdown, Spinner } from './Markdown';
import { ToolTimeline } from './ToolCard';

interface ChatViewProps {
  detail: SessionDetail | null;
  liveRun: LiveRunState | null;
  isRunningHere: boolean;
  runningElsewhere: boolean;
  onStop: () => void;
  onGoToRunningSession: () => void;
  notice: RunNotice | null;
  onDismissNotice: () => void;
  providersConfigured: boolean;
  onOpenSettings: () => void;
  onComposerChange?: (hasText: boolean) => void;
}

const SUGGESTIONS = [
  'Inspecione este projeto e explique a estrutura e as tecnologias utilizadas.',
  'Crie uma API REST simples em Express com uma rota /health.',
  'Encontre onde a autenticação é configurada e explique o fluxo.',
  'Execute os testes do projeto e corrija as falhas encontradas.',
];

function statusMessage(liveRun: LiveRunState | null): string {
  if (!liveRun) return '';
  switch (liveRun.status) {
    case 'connecting':
      return 'Conectando ao provedor…';
    case 'thinking':
      return 'Pensando…';
    case 'reading_file':
      return 'Lendo arquivos…';
    case 'modifying_file':
      return 'Modificando arquivo…';
    case 'executing_command':
      return 'Executando comando…';
    case 'awaiting_result':
      return 'Aguardando resultado…';
    case 'executing_tool':
      return 'Executando ferramenta…';
    default:
      return liveRun.statusLabel || 'Trabalhando…';
  }
}

function mergeExecutions(detail: SessionDetail | null, liveRun: LiveRunState | null, isRunningHere: boolean): ToolExecutionRecord[] {
  const persisted = detail?.toolExecutions ?? [];
  if (!isRunningHere || !liveRun) return persisted;
  const byId = new Map<string, ToolExecutionRecord>();
  for (const execution of persisted) byId.set(execution.id, execution);
  for (const execution of liveRun.liveTools) byId.set(execution.id, execution);
  return [...byId.values()].sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime());
}

function MessageBubble({
  message,
  streaming,
}: {
  message: MessageRecord;
  streaming?: boolean;
}) {
  const isUser = message.role === 'user';
  return (
    <article className={`message message--${message.role}`}>
      <div className="message-avatar" aria-hidden="true">
        {isUser ? <span className="avatar-user">Você</span> : <Bot size={17} />}
      </div>
      <div className="message-body">
        <header className="message-head">
          <span>{isUser ? 'Você' : 'Diamind'}</span>
          <time dateTime={message.createdAt}>{formatRelativeTime(message.createdAt)}</time>
          {streaming ? <span className="streaming-badge">gerando…</span> : null}
        </header>
        {isUser ? (
          <div className="message-text message-text--user">{message.content}</div>
        ) : (
          <div className="message-text markdown">
            <Markdown>{message.content || '…'}</Markdown>
          </div>
        )}
      </div>
    </article>
  );
}

export function ChatView({
  detail,
  liveRun,
  isRunningHere,
  runningElsewhere,
  onStop,
  onGoToRunningSession,
  notice,
  onDismissNotice,
  providersConfigured,
  onOpenSettings,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: 'auto' });
  }, [detail?.messages.length, detail ? detail.messages[detail.messages.length - 1]?.content : null, liveRun?.assistant?.content, liveRun?.liveTools.length, isRunningHere]);

  if (!detail) {
    return (
      <div className="empty-state">
        <Spinner size={20} />
        <p>Carregando conversa…</p>
      </div>
    );
  }

  const executions = mergeExecutions(detail, liveRun, isRunningHere);
  const hasMessages = detail.messages.length > 0 || executions.length > 0 || (isRunningHere && Boolean(liveRun?.assistant));

  return (
    <section className="chat-panel">
      <div className="chat-scroll" ref={scrollRef}>
        {hasMessages ? (
          <div className="chat-stream">
            {detail.messages.map((message) => (
              <MessageBubble key={message.id} message={message} />
            ))}
            {isRunningHere && liveRun?.assistant ? (
              <MessageBubble
                message={{
                  id: liveRun.assistant.messageId,
                  sessionId: detail.session.id,
                  role: 'assistant',
                  content: liveRun.assistant.content,
                  toolCalls: null,
                  toolCallId: null,
                  name: null,
                  createdAt: new Date().toISOString(),
                }}
                streaming
              />
            ) : null}
            {executions.length > 0 ? <ToolTimeline executions={executions} /> : null}
            {isRunningHere && liveRun ? (
              <div className="run-status" role="status" aria-live="polite">
                <Loader2 size={15} className="spin" />
                <span>{statusMessage(liveRun)}</span>
                <span className="run-status-dot" aria-hidden="true" />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="welcome">
            <div className="welcome-mark" aria-hidden="true">
              <span className="brand-mark brand-mark--lg">◆</span>
            </div>
            <p className="welcome-kicker">Leafole AI · Project Diamind</p>
            <h1>
              {greetingForHour()}. Como posso ajudar no seu projeto?
            </h1>
            <p className="welcome-subtitle">
              Peça para inspecionar, pesquisar, criar ou editar arquivos e executar comandos autorizados neste workspace.
            </p>
            {providersConfigured ? (
              <div className="suggestion-grid">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="suggestion-card"
                    onClick={() => {
                      const event = new CustomEvent<string>('diamind:suggest', { detail: suggestion });
                      window.dispatchEvent(event);
                    }}
                  >
                    <span>{suggestion}</span>
                    <ArrowUp size={14} />
                  </button>
                ))}
              </div>
            ) : (
              <div className="setup-callout">
                <AlertTriangle size={18} />
                <div>
                  <strong>Nenhum provedor de IA configurado</strong>
                  <p>Cadastre um provedor compatível com OpenAI (OpenAI, OpenRouter ou API própria) para conversar com o Diamind.</p>
                </div>
                <button type="button" className="button button-primary" onClick={onOpenSettings}>
                  <Settings2 size={15} /> Configurar provedor
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {notice && notice.sessionId === detail.session.id ? (
        <div className={`notice notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.kind === 'error' ? <XCircle size={16} /> : <AlertTriangle size={16} />}
          <span>{notice.message}</span>
          <button type="button" className="notice-close" onClick={onDismissNotice} aria-label="Fechar aviso">
            ×
          </button>
        </div>
      ) : null}

      {runningElsewhere ? (
        <div className="running-elsewhere">
          <Loader2 size={15} className="spin" />
          <span>Uma execução está em andamento em outra conversa.</span>
          <button type="button" className="button button-ghost button-sm" onClick={onGoToRunningSession}>
            Ir para a conversa
          </button>
          <button type="button" className="button button-danger button-sm" onClick={onStop}>
            <Square size={13} /> Cancelar
          </button>
        </div>
      ) : null}

      <div className="composer-anchor" id="composer-anchor">
        <div className="workspace-chip">
          <FolderGit2 size={14} />
          <span>
            Workspace: <strong>{detail.session.workspaceName ?? 'projeto'}</strong>
          </span>
        </div>
      </div>
    </section>
  );
}
