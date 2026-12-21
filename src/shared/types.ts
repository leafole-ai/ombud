export type JsonObject = Record<string, unknown>;

/** Chamada de ferramenta no formato normalizado do Diamind (independente de provedor). */
export interface ToolCall {
  id: string;
  name: string;
  /** Argumentos como string JSON originalmente produzida pelo modelo. */
  arguments: string;
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export type AgentStatus =
  | 'connecting'
  | 'thinking'
  | 'executing_tool'
  | 'reading_file'
  | 'modifying_file'
  | 'executing_command'
  | 'awaiting_result'
  | 'compacting'
  | 'completed'
  | 'error'
  | 'cancelled';

export function nowIso(): string {
  return new Date().toISOString();
}

export function truncateText(text: string, maxChars: number, suffix = '\n… [truncado]'): string {
  if (text.length <= maxChars) return text;
  const cut = Math.max(0, maxChars - suffix.length);
  return text.slice(0, cut) + suffix;
}
