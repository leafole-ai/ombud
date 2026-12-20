import type { ToolCall, Usage } from '../../shared/types.js';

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

/** Configuração resolvida (com segredo) usada pelos adaptadores. Nunca é exposta pela apresentação. */
export interface ResolvedProviderConfig {
  id?: string;
  name: string;
  adapter: string;
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  stream: boolean;
  params: GenerationOptions;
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

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ProviderToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ProviderMessage[];
  tools?: ProviderToolDefinition[];
  toolChoice?: 'auto' | 'none';
  stream?: boolean;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage?: Usage;
  model?: string;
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

export interface ProviderAdapter {
  readonly protocol: string;
  chat(config: ResolvedProviderConfig, request: ChatRequest): Promise<ChatResponse>;
  testConnection(config: ResolvedProviderConfig, signal?: AbortSignal): Promise<ProviderTestResult>;
}
