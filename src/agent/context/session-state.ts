import type { SettingsStore } from '../../database/settings.js';
import type { ProviderMessage } from '../../providers/types/index.js';
import { nowIso } from '../../shared/types.js';

export interface SessionState {
  objective: string;
  currentTask: string;
  mode: string;
  decisions: string[];
  constraints: string[];
  completedTasks: string[];
  pendingTasks: string[];
  knownIssues: string[];
  filesTouched: string[];
  keyFacts: string[];
  updatedAt: string;
}

const MAX_ITEMS = 10;

function cleanLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncate(text: string, max: number): string {
  const cleaned = cleanLine(text);
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (!item || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function linesMatching(messages: ProviderMessage[], roles: ProviderMessage['role'][], pattern: RegExp, maxChars = 220): string[] {
  const found: string[] = [];
  for (const message of messages) {
    if (!roles.includes(message.role)) continue;
    for (const rawLine of message.content.split(/\r\n|\r|\n/)) {
      const line = cleanLine(rawLine.replace(/^[-*#> ]+/, ''));
      if (line && pattern.test(line)) found.push(truncate(line, maxChars));
      if (found.length >= MAX_ITEMS) return dedupe(found);
    }
  }
  return dedupe(found);
}

function parseToolContent(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Extração heurística (local, sem chamada ao modelo) do estado estruturado a
 * partir do histórico. É a base de continuidade mesmo quando a compactação
 * via modelo falha.
 */
export function extractSessionState(messages: ProviderMessage[], mode = 'build'): SessionState {
  const userMessages = messages.filter((message) => message.role === 'user');
  const objective = userMessages.length > 0 ? truncate(userMessages[0].content, 300) : '';
  const currentTask = userMessages.length > 0 ? truncate(userMessages[userMessages.length - 1].content, 300) : '';

  const constraints = linesMatching(messages, ['user', 'assistant'], /(nunca|não pode|nao pode|não deve|nao deve|proibido|must not|never|obrigatório|obrigatorio)/i);
  const decisions = linesMatching(messages, ['user', 'assistant'], /(decidimos|decidido|decisão|decisao|vamos usar|escolhemos|optamos|chosen|decided)/i);
  const pendingTasks = linesMatching(messages, ['user', 'assistant'], /(TODO|pendente|pending|próximo passo|proximo passo|ainda falta|next steps?)/i);

  const filesTouched: string[] = [];
  const completedTasks: string[] = [];
  const knownIssues: string[] = [];

  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls) {
      for (const call of message.toolCalls) {
        try {
          const args = JSON.parse(call.arguments || '{}') as Record<string, unknown>;
          if (typeof args.path === 'string') filesTouched.push(args.path);
        } catch {
          // argumentos inválidos são ignorados nesta extração
        }
      }
    }
    if (message.role !== 'tool') continue;
    const parsed = parseToolContent(message.content);
    if (!parsed) continue;
    const toolName = message.name ?? 'tool';
    if (typeof parsed.path === 'string') filesTouched.push(parsed.path);
    if (parsed.ok === true) {
      const label =
        typeof parsed.path === 'string'
          ? parsed.path
          : typeof parsed.command === 'string'
            ? parsed.command
            : typeof parsed.query === 'string'
              ? `busca: ${parsed.query}`
              : '';
      completedTasks.push(truncate(`${toolName}${label ? `: ${label}` : ''}`, 200));
    } else if (parsed.ok === false) {
      const error = parsed.error as Record<string, unknown> | undefined;
      const errorMessage = error && typeof error.message === 'string' ? error.message : 'falha em ferramenta';
      knownIssues.push(truncate(`${toolName}: ${errorMessage}`, 220));
    }
  }

  const keyFacts = dedupe([...decisions, ...constraints]).slice(0, MAX_ITEMS);

  return {
    objective,
    currentTask,
    mode,
    decisions: decisions.slice(0, MAX_ITEMS),
    constraints: constraints.slice(0, MAX_ITEMS),
    completedTasks: dedupe(completedTasks).slice(-12),
    pendingTasks: pendingTasks.slice(0, MAX_ITEMS),
    knownIssues: dedupe(knownIssues).slice(-8),
    filesTouched: dedupe(filesTouched),
    keyFacts,
    updatedAt: nowIso(),
  };
}

export function stateToSummaryText(state: SessionState): string {
  const section = (title: string, items: string[]): string =>
    items.length > 0 ? `## ${title}\n${items.map((item) => `- ${item}`).join('\n')}` : `## ${title}\n- (nenhum)`;
  return [
    `Objetivo original: ${state.objective || '(não identificado)'}`,
    state.currentTask && state.currentTask !== state.objective ? `Tarefa mais recente: ${state.currentTask}` : '',
    section('Decisões', state.decisions),
    section('Restrições importantes', state.constraints),
    section('Concluído', state.completedTasks),
    section('Pendente', state.pendingTasks),
    section('Problemas conhecidos', state.knownIssues),
    section('Arquivos tocados', state.filesTouched),
  ]
    .filter(Boolean)
    .join('\n\n');
}

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/gu)
      .filter((word) => word.length > 3),
  );
}

function containsItem(container: string[], expected: string): boolean {
  const normalizedExpected = cleanLine(expected).toLowerCase();
  return container.some((item) => {
    const normalized = cleanLine(item).toLowerCase();
    return normalized.includes(normalizedExpected) || normalizedExpected.includes(normalized);
  });
}

/**
 * Verifica se um estado candidato (ex.: vindo do modelo) preservou o objetivo,
 * restrições, pendências e problemas do estado heurístico original.
 */
export function verifyStatePreservation(original: SessionState, candidate: SessionState): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  if (!candidate.objective.trim()) {
    issues.push('objetivo ausente no estado compactado');
  } else if (original.objective) {
    const originalTokens = tokenSet(original.objective);
    const candidateTokens = tokenSet(`${candidate.objective} ${candidate.currentTask}`);
    if (originalTokens.size > 0) {
      let overlap = 0;
      for (const token of originalTokens) if (candidateTokens.has(token)) overlap += 1;
      if (overlap / originalTokens.size < 0.5) issues.push('objetivo original pouco preservado');
    }
  }
  for (const constraint of original.constraints) {
    if (!containsItem(candidate.constraints, constraint)) {
      issues.push(`restrição perdida: ${truncate(constraint, 80)}`);
      break;
    }
  }
  for (const pending of original.pendingTasks) {
    if (!containsItem(candidate.pendingTasks, pending)) {
      issues.push(`pendência perdida: ${truncate(pending, 80)}`);
      break;
    }
  }
  for (const issue of original.knownIssues) {
    if (!containsItem(candidate.knownIssues, issue)) {
      issues.push(`problema conhecido perdido: ${truncate(issue, 80)}`);
      break;
    }
  }
  return { ok: issues.length === 0, issues };
}

const stateKey = (sessionId: string): string => `sessionState:${sessionId}`;

export function saveSessionState(settings: SettingsStore, sessionId: string, state: SessionState): void {
  settings.setJson(stateKey(sessionId), state);
}

export function loadSessionState(settings: SettingsStore, sessionId: string): SessionState | null {
  const parsed = settings.getJson<SessionState>(stateKey(sessionId));
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    objective: typeof parsed.objective === 'string' ? parsed.objective : '',
    currentTask: typeof parsed.currentTask === 'string' ? parsed.currentTask : '',
    mode: typeof parsed.mode === 'string' ? parsed.mode : 'build',
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions.filter((v) => typeof v === 'string') : [],
    constraints: Array.isArray(parsed.constraints) ? parsed.constraints.filter((v) => typeof v === 'string') : [],
    completedTasks: Array.isArray(parsed.completedTasks) ? parsed.completedTasks.filter((v) => typeof v === 'string') : [],
    pendingTasks: Array.isArray(parsed.pendingTasks) ? parsed.pendingTasks.filter((v) => typeof v === 'string') : [],
    knownIssues: Array.isArray(parsed.knownIssues) ? parsed.knownIssues.filter((v) => typeof v === 'string') : [],
    filesTouched: Array.isArray(parsed.filesTouched) ? parsed.filesTouched.filter((v) => typeof v === 'string') : [],
    keyFacts: Array.isArray(parsed.keyFacts) ? parsed.keyFacts.filter((v) => typeof v === 'string') : [],
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso(),
  };
}

export interface StoredCompaction {
  summaryText: string;
  state: SessionState;
  coveredCount: number;
  level: number;
  beforeTokens: number;
  afterTokens: number;
  createdAt: string;
}

const compactionKey = (sessionId: string): string => `compaction:${sessionId}`;

export function saveStoredCompaction(settings: SettingsStore, sessionId: string, compaction: StoredCompaction): void {
  settings.setJson(compactionKey(sessionId), compaction);
}

export function loadStoredCompaction(settings: SettingsStore, sessionId: string): StoredCompaction | null {
  const parsed = settings.getJson<StoredCompaction>(compactionKey(sessionId));
  if (!parsed || typeof parsed.summaryText !== 'string' || typeof parsed.coveredCount !== 'number') return null;
  return parsed;
}
