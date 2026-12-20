import type { LucideIcon } from 'lucide-react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Edit3,
  FilePlus2,
  FileSearch,
  FolderOpen,
  Loader2,
  Search,
  SquareTerminal,
  Terminal,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import type { ToolExecutionRecord } from '../types';
import { actionForToolName, describeToolTitle, formatBytes, formatDuration, parseMaybeJson } from '../utils';

function iconFor(action: string): LucideIcon {
  switch (action) {
    case 'read':
      return FileSearch;
    case 'write':
      return FilePlus2;
    case 'edit':
      return Edit3;
    case 'search':
      return Search;
    case 'execute':
      return SquareTerminal;
    case 'output':
      return Terminal;
    case 'inspect':
      return FolderOpen;
    case 'list':
      return FolderOpen;
    default:
      return Clock3;
  }
}

function summarizeResult(execution: ToolExecutionRecord): { label: string; tone: 'ok' | 'error' | 'info' } {
  if (execution.status === 'running') return { label: 'Executando…', tone: 'info' };
  const parsed = parseMaybeJson(execution.result);
  const record =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  if (execution.status === 'failed' || (record && record.ok === false)) {
    const error = record?.error as Record<string, unknown> | undefined;
    const message = typeof error?.message === 'string' ? error.message : undefined;
    return { label: message ?? execution.error ?? 'Falhou', tone: 'error' };
  }
  if (execution.toolName === 'filesystem.write' || execution.toolName === 'filesystem.edit') {
    const bytes = typeof record?.bytes === 'number' ? record.bytes : undefined;
    const created = record?.created === true;
    const verb = execution.toolName === 'filesystem.write' ? (created ? 'Criado' : 'Escrito') : 'Editado';
    return { label: bytes !== undefined ? `${verb} · ${formatBytes(bytes)} · verificado` : `${verb} · verificado`, tone: 'ok' };
  }
  if (execution.toolName === 'terminal.execute') {
    const exitCode = record?.exitCode;
    const succeeded = record?.succeeded === true;
    return { label: succeeded ? `Concluído (código ${String(exitCode ?? 0)})` : `Saiu com código ${String(exitCode ?? '?')}`, tone: succeeded ? 'ok' : 'error' };
  }
  if (execution.toolName === 'filesystem.read') {
    const bytes = typeof record?.bytes === 'number' ? record.bytes : undefined;
    return { label: bytes !== undefined ? `Lido · ${formatBytes(bytes)}` : 'Lido', tone: 'ok' };
  }
  if (execution.toolName === 'filesystem.list') {
    const count = typeof record?.count === 'number' ? record.count : undefined;
    return { label: count !== undefined ? `${count} entrada(s)` : 'Listado', tone: 'ok' };
  }
  if (execution.toolName === 'filesystem.search') {
    const count = typeof record?.count === 'number' ? record.count : undefined;
    return { label: count !== undefined ? `${count} ocorrência(s)` : 'Pesquisado', tone: 'ok' };
  }
  if (execution.toolName === 'project.inspect') {
    const stack = Array.isArray(record?.stack) ? (record.stack as unknown[]) : [];
    return { label: stack.length > 0 ? stack.slice(0, 3).join(' · ') : 'Inspecionado', tone: 'ok' };
  }
  return { label: 'Concluído', tone: 'ok' };
}

function JsonBlock({ value }: { value: unknown }) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return <pre className="tool-json">{text}</pre>;
}

export function ToolCard({ execution }: { execution: ToolExecutionRecord }) {
  const [expanded, setExpanded] = useState(false);
  const action = execution.action ?? actionForToolName(execution.toolName);
  const Icon = iconFor(action);
  const title = execution.title ?? describeToolTitle(execution);
  const summary = summarizeResult(execution);
  const parsedResult = parseMaybeJson(execution.result);
  const isRunning = execution.status === 'running';

  return (
    <article className={`tool-card tool-card--${execution.status}`}>
      <button
        type="button"
        className="tool-card-head"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
      >
        <span className={`tool-icon tool-icon--${action}`}>
          {isRunning ? <Loader2 size={15} className="spin" /> : <Icon size={15} />}
        </span>
        <span className="tool-card-main">
          <span className="tool-card-title">{title}</span>
          <span className={`tool-card-summary tone-${summary.tone}`}>
            {summary.tone === 'ok' ? <CheckCircle2 size={13} /> : summary.tone === 'error' ? <XCircle size={13} /> : <AlertTriangle size={13} />}
            {summary.label}
            {execution.durationMs !== null ? <span className="tool-duration">· {formatDuration(execution.durationMs)}</span> : null}
          </span>
        </span>
        <span className="tool-chevron">{expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</span>
      </button>
      {expanded ? (
        <div className="tool-card-body">
          <div className="tool-detail">
            <span>Ferramenta</span>
            <code>{execution.toolName}</code>
          </div>
          <details className="tool-details" open>
            <summary>Argumentos</summary>
            <JsonBlock value={parseMaybeJson(execution.arguments)} />
          </details>
          {execution.error ? (
            <div className="tool-detail tool-detail--error">
              <span>Erro</span>
              <p>{execution.error}</p>
            </div>
          ) : null}
          <details className="tool-details" open>
            <summary>Resultado</summary>
            <JsonBlock value={parsedResult} />
          </details>
        </div>
      ) : null}
    </article>
  );
}

export function ToolTimeline({ executions }: { executions: ToolExecutionRecord[] }) {
  if (executions.length === 0) return null;
  return (
    <div className="tool-timeline" aria-label="Ferramentas utilizadas">
      <div className="tool-timeline-label">Ferramentas utilizadas ({executions.length})</div>
      <div className="tool-timeline-list">
        {executions.map((execution) => (
          <ToolCard key={execution.id} execution={execution} />
        ))}
      </div>
    </div>
  );
}
