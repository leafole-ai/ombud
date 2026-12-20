export type AgentStatus =
  | 'connecting'
  | 'thinking'
  | 'executing_tool'
  | 'reading_file'
  | 'modifying_file'
  | 'executing_command'
  | 'awaiting_result'
  | 'completed'
  | 'error'
  | 'cancelled';

export type MessageRole = 'user' | 'assistant' | 'tool';

export interface GenerationOptions {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stop?: string[];
  extra?: Record<string, unknown>;
}

export interface ProviderPreset {
  id: string;
  name: string;
  adapter: string;
  baseUrl: string;
  modelId: string;
  requiresApiKey: boolean;
  description: string;
  docsUrl: string;
}

export interface PublicProvider {
  id: string;
  name: string;
  adapter: string;
  baseUrl: string;
  modelId: string;
  hasApiKey: boolean;
  stream: boolean;
  params: GenerationOptions;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderInput {
  id?: string;
  name: string;
  adapter: string;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  modelId: string;
  stream: boolean;
  params: GenerationOptions;
}

export interface ProviderTestResult {
  ok: boolean;
  code?: string;
  message: string;
  latencyMs: number;
  method?: 'models' | 'chat';
  modelCount?: number;
  modelAvailable?: boolean;
}

export interface WorkspaceInfo {
  path: string;
  name: string;
  canonicalPath: string;
}

export interface SessionRecord {
  id: string;
  title: string;
  workspacePath: string;
  createdAt: string;
  updatedAt: string;
  workspaceName?: string;
}

export interface SessionSummary extends SessionRecord {
  messageCount: number;
  workspaceName: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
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

export type ToolAction =
  | 'list'
  | 'read'
  | 'write'
  | 'edit'
  | 'search'
  | 'execute'
  | 'output'
  | 'inspect';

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
  /** Metadados derivados na UI (não persistidos). */
  action?: ToolAction;
  title?: string;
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

export interface SessionDetail {
  session: SessionRecord;
  messages: MessageRecord[];
  toolExecutions: ToolExecutionRecord[];
  runs: RunRecord[];
}

export interface TerminalStatusInfo {
  mode: 'docker' | 'host-policy' | 'disabled' | 'docker-unavailable';
  isolated: boolean;
  label: string;
  description: string;
  warning?: string;
  network?: string;
  image?: string;
}

export interface StatusInfo {
  name: string;
  version: string;
  workspaceRoot: { path: string; name: string };
  terminal: TerminalStatusInfo;
  limits: {
    maxIterations: number;
    maxContextChars: number;
    providerTimeoutMs: number;
    commandTimeoutMs: number;
    maxReadBytes: number;
  };
  allowedCommands: string[];
}

export interface AgentProviderInfo {
  id: string | null;
  name: string;
  modelId: string;
}

export type AgentEvent =
  | {
      type: 'run_started';
      runId: string;
      sessionId: string;
      provider: AgentProviderInfo;
      workspace: { name: string };
      title: string;
    }
  | { type: 'session_updated'; title: string }
  | { type: 'status'; status: AgentStatus; label: string }
  | { type: 'assistant_started'; messageId: string; iteration: number }
  | { type: 'assistant_delta'; messageId: string; delta: string }
  | { type: 'assistant_completed'; message: MessageRecord; usage?: Record<string, unknown> }
  | {
      type: 'tool_started';
      toolCallId: string;
      executionId: string;
      name: string;
      action: ToolAction;
      title: string;
      argumentsPreview: string;
    }
  | {
      type: 'tool_completed';
      toolCallId: string;
      executionId: string;
      name: string;
      ok: boolean;
      result: Record<string, unknown>;
      durationMs: number;
    }
  | { type: 'run_completed'; runId: string; messageId: string; usage?: Record<string, unknown>; iterations: number }
  | { type: 'run_failed'; runId: string; code: string; message: string; messageId?: string }
  | { type: 'run_cancelled'; runId: string; messageId?: string };

/** Estado ao vivo de uma execução sendo exibida na interface. */
export interface LiveRunState {
  runId: string | null;
  sessionId: string;
  status: AgentStatus;
  statusLabel: string;
  assistant: { messageId: string; content: string } | null;
  liveTools: ToolExecutionRecord[];
  startedAt: string;
}

export interface RunNotice {
  kind: 'error' | 'cancelled' | 'info';
  message: string;
  sessionId: string;
}
