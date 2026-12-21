import type { Usage } from '../../shared/types.js';
import type { MessageRecord } from '../../sessions/types.js';
import type { ToolAction } from '../../tools/types.js';
import type { AgentStatus } from '../../shared/types.js';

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
      mode?: 'plan' | 'build';
    }
  | { type: 'session_updated'; title: string }
  | { type: 'status'; status: AgentStatus; label: string }
  | { type: 'assistant_started'; messageId: string; iteration: number }
  | { type: 'assistant_delta'; messageId: string; delta: string }
  | { type: 'assistant_completed'; message: MessageRecord; usage?: Usage }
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
  | { type: 'run_completed'; runId: string; messageId: string; usage?: Usage; iterations: number }
  | { type: 'run_failed'; runId: string; code: string; message: string; messageId?: string }
  | { type: 'run_cancelled'; runId: string; messageId?: string }
  | { type: 'hook'; event: string; message: string }
  | { type: 'context_compacted'; level: number; beforeTokens: number; afterTokens: number; degraded: boolean; message?: string };

export type AgentEventEmitter = (event: AgentEvent) => void;
