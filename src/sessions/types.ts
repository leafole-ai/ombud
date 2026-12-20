import type { ToolCall } from '../shared/types.js';

export type MessageRole = 'user' | 'assistant' | 'tool';

export interface SessionRecord {
  id: string;
  title: string;
  workspacePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSummary extends SessionRecord {
  messageCount: number;
  workspaceName: string;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  toolCalls: ToolCall[] | null;
  toolCallId: string | null;
  name: string | null;
  createdAt: string;
}

export interface SessionDetail {
  session: SessionRecord;
  messages: MessageRecord[];
  toolExecutions: ToolExecutionRecord[];
}

export interface ToolExecutionRecord {
  id: string;
  runId: string;
  sessionId: string;
  toolName: string;
  arguments: string;
  status: 'running' | 'completed' | 'failed';
  result: string | null;
  error: string | null;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  providerId: string | null;
  providerName: string;
  model: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  error: string | null;
  iterations: number;
  startedAt: string;
  finishedAt: string | null;
}
