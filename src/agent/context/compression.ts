import type { AppConfig } from '../../config.js';
import type { ProviderMessage } from '../../providers/types/index.js';
import type { Usage } from '../../shared/types.js';
import { nowIso } from '../../shared/types.js';
import { estimateTokens } from './token-estimate.js';
import {
  extractSessionState,
  stateToSummaryText,
  verifyStatePreservation,
  type SessionState,
} from './session-state.js';

export interface ContextBreakdown {
  systemTokens: number;
  userTokens: number;
  assistantTokens: number;
  toolTokens: number;
  totalTokens: number;
}

export interface ContextReport {
  estimatedTokens: number;
  windowTokens: number;
  percent: number;
  messageCount: number;
  breakdown: ContextBreakdown;
  compactThresholdPercent: number;
  criticalThresholdPercent: number;
}

export function estimateMessagesTokens(messages: ProviderMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += 4 + estimateTokens(message.content);
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        total += 12 + estimateTokens(call.name) + estimateTokens(call.arguments);
      }
    }
  }
  return total;
}

export function buildContextReport(input: {
  messages: ProviderMessage[];
  systemTokens: number;
  config: AppConfig;
  usageHint?: Usage;
}): ContextReport {
  const byRole = { userTokens: 0, assistantTokens: 0, toolTokens: 0 };
  for (const message of input.messages) {
    const tokens = estimateMessagesTokens([message]);
    if (message.role === 'user') byRole.userTokens += tokens;
    else if (message.role === 'assistant') byRole.assistantTokens += tokens;
    else if (message.role === 'tool') byRole.toolTokens += tokens;
  }
  const estimated = input.systemTokens + byRole.userTokens + byRole.assistantTokens + byRole.toolTokens;
  // Quando o provedor informou uso real recente, ele calibra a estimativa para cima se for maior.
  const hinted = input.usageHint?.promptTokens;
  const totalTokens = hinted && hinted > 0 ? Math.max(estimated, hinted) : estimated;
  const windowTokens = Math.max(1, input.config.contextWindowTokens);
  return {
    estimatedTokens: totalTokens,
    windowTokens,
    percent: Math.round((totalTokens / windowTokens) * 1000) / 10,
    messageCount: input.messages.length,
    breakdown: { systemTokens: input.systemTokens, ...byRole, totalTokens },
    compactThresholdPercent: input.config.compactThresholdPercent,
    criticalThresholdPercent: input.config.criticalThresholdPercent,
  };
}

function parseToolResult(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function dedupeKey(message: ProviderMessage): string | null {
  const parsed = parseToolResult(message.content);
  if (!parsed) return null;
  const parts: string[] = [message.name ?? 'tool'];
  for (const field of ['path', 'query']) {
    if (typeof parsed[field] === 'string') parts.push(`${field}=${parsed[field] as string}`);
  }
  if (typeof parsed.startLine === 'number') parts.push(`start=${parsed.startLine}`);
  if (typeof parsed.endLine === 'number') parts.push(`end=${parsed.endLine}`);
  return parts.length > 1 ? parts.join('|') : null;
}

/** Nível 1: remove duplicatas e trunca resultados antigos longos, preservando o pareamento tool_calls ↔ tool. */
export function level1Compact(messages: ProviderMessage[]): ProviderMessage[] {
  const result = messages.map((message) => ({ ...message }));

  const lastIndexByKey = new Map<string, number>();
  result.forEach((message, index) => {
    if (message.role !== 'tool') return;
    const key = dedupeKey(message);
    if (key) lastIndexByKey.set(key, index);
  });

  result.forEach((message, index) => {
    if (message.role !== 'tool') return;
    const key = dedupeKey(message);
    if (key && lastIndexByKey.get(key) !== index) {
      const parsed = parseToolResult(message.content);
      message.content = JSON.stringify({
        ok: true,
        _compacted: true,
        note: 'Resultado repetido removido na compactação de contexto. Leia novamente com a ferramenta se precisar do conteúdo.',
        ...(parsed && typeof parsed.path === 'string' ? { path: parsed.path } : {}),
      });
      return;
    }
    const isRecent = index >= result.length - 6;
    if (!isRecent && message.content.length > 3_000) {
      const parsed = parseToolResult(message.content);
      message.content = JSON.stringify({
        ok: true,
        _compacted: true,
        note: `Resultado extenso omitido na compactação (${message.content.length} caracteres). Recupere com filesystem.read/terminal.output conforme a ferramenta.`,
        ...(parsed && typeof parsed.path === 'string' ? { path: parsed.path } : {}),
        previewHead: message.content.slice(0, 400),
        previewTail: message.content.slice(-800),
      });
    }
  });
  return result;
}

function keepRecentTail(messages: ProviderMessage[], budgetTokens: number): ProviderMessage[] {
  const kept: ProviderMessage[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const cost = estimateMessagesTokens([messages[index]]);
    if (kept.length > 0 && used + cost > budgetTokens) break;
    kept.unshift(messages[index]);
    used += cost;
  }
  let start = messages.length - kept.length;
  while (start < messages.length && messages[start].role !== 'user') start += 1;
  if (start >= messages.length) {
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    return lastUser ? [lastUser] : kept;
  }
  return messages.slice(start);
}

function messagesToTranscript(messages: ProviderMessage[], maxChars: number): string {
  const lines: string[] = [];
  let total = 0;
  for (const message of messages) {
    const toolPart = message.toolCalls ? ` [tools: ${message.toolCalls.map((call) => call.name).join(', ')}]` : '';
    const line = `[${message.role}]${toolPart} ${message.content}`;
    total += line.length + 1;
    if (total > maxChars) break;
    lines.push(line);
  }
  const joined = lines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n… [transcrição truncada para a compactação]` : joined;
}

function buildLocalSummary(state: SessionState): string {
  return `[Estado estruturado da sessão]\n${stateToSummaryText(state)}`;
}

function parseCompactionResponse(raw: string): { summary: string; state?: Partial<SessionState> } | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
        const state = parsed.state && typeof parsed.state === 'object' && !Array.isArray(parsed.state)
          ? (parsed.state as Partial<SessionState>)
          : undefined;
        return { summary: parsed.summary.trim(), state };
      }
    } catch {
      // tenta o próximo candidato
    }
  }
  return null;
}

function normalizeState(candidate: Partial<SessionState> | undefined, fallback: SessionState): SessionState {
  const asStrings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 12) : [];
  return {
    objective: typeof candidate?.objective === 'string' && candidate.objective.trim() ? candidate.objective : fallback.objective,
    currentTask: typeof candidate?.currentTask === 'string' ? candidate.currentTask : fallback.currentTask,
    mode: typeof candidate?.mode === 'string' ? candidate.mode : fallback.mode,
    decisions: asStrings(candidate?.decisions).length > 0 ? asStrings(candidate?.decisions) : fallback.decisions,
    constraints: asStrings(candidate?.constraints).length > 0 ? asStrings(candidate?.constraints) : fallback.constraints,
    completedTasks: asStrings(candidate?.completedTasks).length > 0 ? asStrings(candidate?.completedTasks) : fallback.completedTasks,
    pendingTasks: asStrings(candidate?.pendingTasks).length > 0 ? asStrings(candidate?.pendingTasks) : fallback.pendingTasks,
    knownIssues: asStrings(candidate?.knownIssues).length > 0 ? asStrings(candidate?.knownIssues) : fallback.knownIssues,
    filesTouched: asStrings(candidate?.filesTouched).length > 0 ? asStrings(candidate?.filesTouched) : fallback.filesTouched,
    keyFacts: asStrings(candidate?.keyFacts).length > 0 ? asStrings(candidate?.keyFacts) : fallback.keyFacts,
    updatedAt: nowIso(),
  };
}

export interface CompressionInput {
  messages: ProviderMessage[];
  config: AppConfig;
  systemExtrasTokens: number;
  usageHint?: Usage;
  mode?: string;
  /** 3 = forçar reconstrução (manual); undefined = automático por limiares. */
  forceLevel?: number;
  summarize?: (input: { transcript: string; heuristicState: SessionState; budgetTokens: number }) => Promise<string>;
  signal?: AbortSignal;
}

export interface CompressionResult {
  messages: ProviderMessage[];
  level: number;
  beforeTokens: number;
  afterTokens: number;
  degraded: boolean;
  state: SessionState;
  summaryText?: string;
  tailKept: number;
}

/**
 * Compressão seletiva do histórico (transacional: em caso de falha do modelo,
 * usa o resumo local estruturado e nunca perde o histórico persistido).
 * Nível 1 leve → Nível 2 resumo estruturado → Nível 3 reconstrução (cauda menor).
 */
export async function compressContext(input: CompressionInput): Promise<CompressionResult> {
  const { messages, config } = input;
  const beforeTokens = estimateMessagesTokens(messages) + input.systemExtrasTokens;
  const heuristicState = extractSessionState(messages, input.mode ?? 'build');
  const compactThreshold = Math.floor((config.contextWindowTokens * config.compactThresholdPercent) / 100);
  const criticalThreshold = Math.floor((config.contextWindowTokens * config.criticalThresholdPercent) / 100);

  const level1 = level1Compact(messages);
  const level1Tokens = estimateMessagesTokens(level1) + input.systemExtrasTokens;
  if (!input.forceLevel && level1Tokens < compactThreshold) {
    return {
      messages: level1,
      level: 1,
      beforeTokens,
      afterTokens: level1Tokens,
      degraded: false,
      state: heuristicState,
      tailKept: messages.length,
    };
  }

  const wantsLevel3 = input.forceLevel === 3 || level1Tokens >= criticalThreshold;
  let summaryText: string | undefined;
  let state: SessionState = heuristicState;
  let degraded = false;

  if (input.summarize) {
    try {
      const budgetTokens = Math.max(800, Math.floor(config.contextWindowTokens * 0.3));
      const transcript = messagesToTranscript(messages, budgetTokens * 4);
      const raw = await input.summarize({ transcript, heuristicState, budgetTokens });
      const parsed = parseCompactionResponse(raw);
      if (!parsed) throw new Error('resposta de compactação inválida');
      const candidateState = normalizeState(parsed.state, heuristicState);
      const verification = verifyStatePreservation(heuristicState, candidateState);
      if (!verification.ok) {
        throw new Error(`verificação de qualidade falhou: ${verification.issues.join('; ')}`);
      }
      summaryText = parsed.summary.slice(0, 8_000);
      state = candidateState;
    } catch {
      degraded = true;
    }
  } else {
    degraded = true;
  }

  if (!summaryText) {
    degraded = true;
    summaryText = buildLocalSummary(heuristicState);
    state = heuristicState;
  }

  const tailBudget = wantsLevel3
    ? Math.floor(config.contextWindowTokens * 0.12)
    : Math.floor(config.contextWindowTokens * 0.25);
  const tail = keepRecentTail(messages, Math.max(400, tailBudget));
  const compacted: ProviderMessage[] = [
    { role: 'system', content: `[Contexto compactado da conversa]\n${summaryText}` },
    ...tail,
  ];
  const afterTokens = estimateMessagesTokens(compacted) + input.systemExtrasTokens;
  return {
    messages: compacted,
    level: wantsLevel3 ? 3 : 2,
    beforeTokens,
    afterTokens,
    degraded,
    state,
    summaryText,
    tailKept: tail.length,
  };
}
