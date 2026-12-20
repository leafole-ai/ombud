import type {
  AgentEvent,
  ProviderInput,
  ProviderTestResult,
  PublicProvider,
  SessionDetail,
  SessionSummary,
  StatusInfo,
  WorkspaceInfo,
} from './types';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(message: string, code: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'X-Diamind-Client': 'web',
};

interface ErrorBody {
  error?: { code?: string; message?: string; details?: unknown };
}

async function readError(res: Response): Promise<never> {
  let data: ErrorBody | null = null;
  try {
    data = (await res.json()) as ErrorBody;
  } catch {
    data = null;
  }
  const message = data?.error?.message ?? `Erro HTTP ${res.status}.`;
  const code = data?.error?.code ?? 'HTTP_ERROR';
  throw new ApiError(message, code, res.status, data?.error?.details);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...JSON_HEADERS, ...(init.headers ?? {}) },
  });
  if (res.status === 204) return undefined as T;
  if (!res.ok) await readError(res);
  return (await res.json()) as T;
}

interface SseOptions {
  onEvent: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

function dispatchSseBlock(block: string, onEvent: (event: AgentEvent) => void): void {
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) return;
  const payload = dataLines.join('\n');
  if (!payload.trim()) return;
  try {
    onEvent(JSON.parse(payload) as AgentEvent);
  } catch {
    // Evento malformado: ignora para não derrubar a conversa.
  }
}

async function consumeSseStream(body: ReadableStream<Uint8Array>, options: SseOptions): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const flush = (final: boolean): void => {
    buffer = buffer.replace(/\r\n/g, '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      dispatchSseBlock(block, options.onEvent);
      boundary = buffer.indexOf('\n\n');
    }
    if (final && buffer.trim().length > 0) {
      dispatchSseBlock(buffer, options.onEvent);
      buffer = '';
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      flush(false);
    }
    buffer += decoder.decode();
    flush(true);
  } finally {
    reader.releaseLock();
  }
}

export const api = {
  async health(): Promise<{ ok: boolean; name: string; version: string }> {
    return request('/api/health');
  },

  async status(): Promise<StatusInfo> {
    return request<StatusInfo>('/api/status');
  },

  async presets(): Promise<{ presets: import('./types').ProviderPreset[] }> {
    return request('/api/provider-presets');
  },

  async providers(): Promise<{ providers: PublicProvider[]; activeProviderId: string | null }> {
    return request('/api/providers');
  },

  async createProvider(input: ProviderInput): Promise<{ provider: PublicProvider }> {
    return request('/api/providers', { method: 'POST', body: JSON.stringify(input) });
  },

  async updateProvider(id: string, input: ProviderInput): Promise<{ provider: PublicProvider }> {
    return request(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },

  async deleteProvider(id: string): Promise<void> {
    await request(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async activateProvider(id: string): Promise<{ provider: PublicProvider; activeProviderId: string }> {
    return request(`/api/providers/${encodeURIComponent(id)}/activate`, { method: 'POST', body: '{}' });
  },

  async testProvider(input: ProviderInput): Promise<{ result: ProviderTestResult }> {
    return request('/api/providers/test', { method: 'POST', body: JSON.stringify(input) });
  },

  async workspaces(): Promise<{ allowedRoot: string; workspaces: WorkspaceInfo[] }> {
    return request('/api/workspaces');
  },

  async sessions(): Promise<{ sessions: SessionSummary[] }> {
    return request('/api/sessions');
  },

  async createSession(workspace: string): Promise<{ session: import('./types').SessionRecord }> {
    return request('/api/sessions', { method: 'POST', body: JSON.stringify({ workspace }) });
  },

  async getSession(id: string): Promise<SessionDetail> {
    return request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);
  },

  async updateSession(
    id: string,
    patch: { title?: string; workspace?: string },
  ): Promise<{ session: import('./types').SessionRecord }> {
    return request(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async deleteSession(id: string): Promise<void> {
    await request(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async cancelRun(runId: string): Promise<{ cancelled: boolean }> {
    return request(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: '{}' });
  },

  async streamMessage(sessionId: string, content: string, options: SseOptions): Promise<void> {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      headers: {
        ...JSON_HEADERS,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ content }),
      signal: options.signal,
    });
    if (!res.ok) await readError(res);
    if (!res.body) throw new ApiError('O servidor não retornou um fluxo de resposta.', 'EMPTY_STREAM', res.status);
    await consumeSseStream(res.body, options);
  },
};

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
