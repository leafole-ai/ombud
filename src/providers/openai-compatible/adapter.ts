import crypto from 'node:crypto';
import { redactSecrets } from '../../security/redact.js';
import type { ToolCall, Usage } from '../../shared/types.js';
import {
  ProviderError,
  extractProviderErrorDetail,
  mapFetchError,
  mapHttpError,
} from '../errors.js';
import type {
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderMessage,
  ProviderTestResult,
  ResolvedProviderConfig,
} from '../types/index.js';
import { parseSseStream } from './sse.js';

const USER_AGENT = 'Diamind/0.1.0 (+Leafole AI)';
const TEST_TIMEOUT_MS = 20_000;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Monta a URL de `chat/completions` ou `models` a partir da Base URL configurada. */
export function buildEndpoint(baseUrl: string, resource: 'chat/completions' | 'models'): string {
  const url = new URL(baseUrl);
  let pathname = url.pathname.replace(/\/+$/, '');
  if (resource === 'chat/completions') {
    if (!pathname.endsWith('/chat/completions')) pathname = `${pathname}/chat/completions`;
  } else {
    if (pathname.endsWith('/chat/completions')) pathname = pathname.slice(0, -'/chat/completions'.length);
    pathname = `${pathname.replace(/\/+$/, '')}/models`;
  }
  url.pathname = pathname || '/';
  url.hash = '';
  return url.toString();
}

function extractContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (isRecord(part) && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

function extractUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const promptTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined;
  const completionTokens = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : undefined;
  const totalTokens = typeof raw.total_tokens === 'number' ? raw.total_tokens : undefined;
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}

function normalizeArguments(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '{}';
  return JSON.stringify(raw);
}

function toOpenAiMessages(messages: ProviderMessage[]): JsonRecord[] {
  return messages.map((message) => {
    if (message.role === 'assistant') {
      if (message.toolCalls && message.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: message.content.length > 0 ? message.content : null,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments || '{}' },
          })),
        };
      }
      return { role: 'assistant', content: message.content };
    }
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.toolCallId ?? '', content: message.content };
    }
    return { role: message.role, content: message.content };
  });
}

function buildRequestBody(config: ResolvedProviderConfig, request: ChatRequest, stream: boolean): JsonRecord {
  const params = config.params ?? {};
  const body: JsonRecord = {};
  if (params.extra && isRecord(params.extra)) Object.assign(body, params.extra);

  body.model = config.modelId;
  body.messages = toOpenAiMessages(request.messages);
  body.stream = stream;

  if (params.temperature !== undefined) body.temperature = params.temperature;
  if (params.topP !== undefined) body.top_p = params.topP;
  if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
  if (params.presencePenalty !== undefined) body.presence_penalty = params.presencePenalty;
  if (params.frequencyPenalty !== undefined) body.frequency_penalty = params.frequencyPenalty;
  if (params.seed !== undefined) body.seed = params.seed;
  if (params.stop !== undefined && params.stop.length > 0) body.stop = params.stop;

  const tools = request.tools ?? [];
  if (tools.length > 0 && request.toolChoice !== 'none') {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    body.tool_choice = request.toolChoice ?? 'auto';
  }
  return body;
}

function parseToolCalls(raw: unknown, allowLegacyFunctionCall: boolean): { toolCalls: ToolCall[]; sawLegacy: boolean } {
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const fn = item.function;
      if (!isRecord(fn) || typeof fn.name !== 'string' || fn.name.length === 0) continue;
      toolCalls.push({
        id: typeof item.id === 'string' && item.id.length > 0 ? item.id : `call_${crypto.randomUUID()}`,
        name: fn.name,
        arguments: normalizeArguments(fn.arguments),
      });
    }
  }
  const sawLegacy = allowLegacyFunctionCall && toolCalls.length === 0 && raw === undefined;
  return { toolCalls, sawLegacy };
}

async function readBodyLimited(response: Response, maxBytes = 65_536): Promise<string> {
  try {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  } catch {
    return '';
  }
}

function errorFromPayload(payload: unknown, config: ResolvedProviderConfig, hadTools: boolean, signal?: AbortSignal): ProviderError {
  if (payload instanceof ProviderError) return payload;
  if (isRecord(payload) && isRecord(payload.error)) {
    const code = Number(payload.error.code ?? payload.error.status);
    const status = Number.isFinite(code) && code >= 400 && code <= 599 ? code : 502;
    const fakeResponse = JSON.stringify({ error: payload.error });
    if (status >= 400 && status <= 599) {
      return mapHttpError(status, fakeResponse, { apiKey: config.apiKey, modelId: config.modelId, hadTools });
    }
  }
  return mapFetchError(payload, config.apiKey, signal);
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly protocol = 'openai-compatible';

  async chat(config: ResolvedProviderConfig, request: ChatRequest): Promise<ChatResponse> {
    const useStream = request.stream ?? config.stream;
    const chatUrl = buildEndpoint(config.baseUrl, 'chat/completions');
    const hadTools = (request.tools?.length ?? 0) > 0 && request.toolChoice !== 'none';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: useStream ? 'text/event-stream, application/json' : 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

    let response: Response;
    try {
      response = await fetch(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildRequestBody(config, request, useStream)),
        signal: request.signal,
      });
    } catch (error) {
      throw mapFetchError(error, config.apiKey, request.signal);
    }

    if (!response.ok) {
      const bodyText = await readBodyLimited(response);
      throw mapHttpError(response.status, bodyText, {
        apiKey: config.apiKey,
        modelId: config.modelId,
        hadTools,
      });
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/json')) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        throw mapFetchError(error, config.apiKey, request.signal);
      }
      return this.parseNonStreamingResponse(payload, config, request, hadTools);
    }

    if (!useStream) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        const text = await readBodyLimited(response);
        throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'O provedor retornou uma resposta que não é JSON válido.', {
          providerMessage: redactSecrets(text, [config.apiKey]).slice(0, 300),
        });
      }
      return this.parseNonStreamingResponse(payload, config, request, hadTools);
    }

    if (!response.body) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'O provedor respondeu sem corpo para o streaming.');
    }
    return this.parseStreamingResponse(response.body, config, request, hadTools);
  }

  private parseNonStreamingResponse(
    payload: unknown,
    config: ResolvedProviderConfig,
    request: ChatRequest,
    hadTools: boolean,
  ): ChatResponse {
    if (!isRecord(payload)) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'Resposta do provedor em formato inesperado.');
    }
    if (payload.error) throw errorFromPayload(payload, config, hadTools, request.signal);

    const choices = payload.choices;
    if (!Array.isArray(choices) || choices.length === 0 || !isRecord(choices[0])) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'Resposta do provedor sem "choices".');
    }
    const choice = choices[0];
    const message = isRecord(choice.message) ? choice.message : {};
    const content = extractContent(message.content);

    let rawToolCalls: unknown = message.tool_calls;
    let legacy = false;
    if (rawToolCalls === undefined && isRecord(message.function_call)) {
      legacy = true;
      rawToolCalls = [{ id: `call_${crypto.randomUUID()}`, function: message.function_call }];
    }
    if (legacy) {
      throw new ProviderError(
        'PROVIDER_TOOL_CALLING_UNSUPPORTED',
        'O provedor retornou o formato legado "function_call". Este MVP suporta apenas tool calling moderno (tool_calls).',
      );
    }
    const { toolCalls } = parseToolCalls(rawToolCalls, false);
    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
    if (toolCalls.length === 0 && (finishReason === 'tool_calls' || finishReason === 'function_call')) {
      throw new ProviderError(
        'PROVIDER_INVALID_RESPONSE',
        'O provedor informou tool_calls, mas não enviou chamadas de ferramenta válidas.',
      );
    }

    return {
      content,
      toolCalls,
      finishReason,
      usage: extractUsage(payload.usage),
      model: typeof payload.model === 'string' ? payload.model : undefined,
    };
  }

  private async parseStreamingResponse(
    body: ReadableStream<Uint8Array>,
    config: ResolvedProviderConfig,
    request: ChatRequest,
    hadTools: boolean,
  ): Promise<ChatResponse> {
    let content = '';
    let finishReason: string | null = null;
    let usage: Usage | undefined;
    let model: string | undefined;
    const toolAccumulators = new Map<number, { id: string; name: string; arguments: string }>();
    let sawLegacy = false;

    try {
      for await (const data of parseSseStream(body)) {
        const trimmed = data.trim();
        if (!trimmed) continue;
        if (trimmed === '[DONE]') break;

        let chunk: unknown;
        try {
          chunk = JSON.parse(trimmed);
        } catch {
          throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'O provedor enviou um evento de streaming que não é JSON válido.');
        }
        if (!isRecord(chunk)) continue;
        if (chunk.error) throw errorFromPayload(chunk, config, hadTools, request.signal);
        if (typeof chunk.model === 'string') model = chunk.model;
        if (chunk.usage) usage = extractUsage(chunk.usage) ?? usage;

        const choices = chunk.choices;
        if (!Array.isArray(choices) || choices.length === 0 || !isRecord(choices[0])) continue;
        const choice = choices[0];
        if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;

        const delta = isRecord(choice.delta) ? choice.delta : undefined;
        if (!delta) continue;

        const text = extractContent(delta.content);
        if (text.length > 0) {
          content += text;
          request.onTextDelta?.(text);
        }

        if (isRecord(delta.function_call)) sawLegacy = true;

        const deltaToolCalls = delta.tool_calls;
        if (Array.isArray(deltaToolCalls)) {
          for (let position = 0; position < deltaToolCalls.length; position++) {
            const part = deltaToolCalls[position];
            if (!isRecord(part)) continue;
            const index = typeof part.index === 'number' ? part.index : position;
            let entry = toolAccumulators.get(index);
            if (!entry) {
              entry = { id: '', name: '', arguments: '' };
              toolAccumulators.set(index, entry);
            }
            if (typeof part.id === 'string' && part.id.length > 0) entry.id = part.id;
            const fn = part.function;
            if (isRecord(fn)) {
              if (typeof fn.name === 'string') entry.name += fn.name;
              if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw mapFetchError(error, config.apiKey, request.signal);
    }

    if (sawLegacy && toolAccumulators.size === 0) {
      throw new ProviderError(
        'PROVIDER_TOOL_CALLING_UNSUPPORTED',
        'O provedor enviou o formato legado "function_call" em streaming. Este MVP suporta apenas tool_calls.',
      );
    }

    const toolCalls: ToolCall[] = [...toolAccumulators.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, entry]) => entry.name.length > 0)
      .map(([, entry]) => ({
        id: entry.id || `call_${crypto.randomUUID()}`,
        name: entry.name,
        arguments: entry.arguments.trim().length > 0 ? entry.arguments : '{}',
      }));

    if (toolCalls.length === 0 && (finishReason === 'tool_calls' || finishReason === 'function_call')) {
      throw new ProviderError(
        'PROVIDER_INVALID_RESPONSE',
        'O provedor informou tool_calls no streaming, mas não enviou chamadas de ferramenta válidas.',
      );
    }

    return { content, toolCalls, finishReason, usage, model };
  }

  async testConnection(config: ResolvedProviderConfig, signal?: AbortSignal): Promise<ProviderTestResult> {
    const started = performance.now();
    const effectiveSignal = signal ?? AbortSignal.timeout(TEST_TIMEOUT_MS);
    const elapsed = (): number => Math.round(performance.now() - started);
    const modelsHeaders: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    if (config.apiKey) modelsHeaders.Authorization = `Bearer ${config.apiKey}`;

    let modelsResponse: Response;
    try {
      modelsResponse = await fetch(buildEndpoint(config.baseUrl, 'models'), {
        method: 'GET',
        headers: modelsHeaders,
        signal: effectiveSignal,
      });
    } catch (error) {
      throw mapFetchError(error, config.apiKey, effectiveSignal);
    }

    if (modelsResponse.ok) {
      let modelIds: string[] | null = null;
      try {
        const payload = (await modelsResponse.json()) as unknown;
        if (isRecord(payload) && Array.isArray(payload.data)) {
          modelIds = payload.data
            .map((item) => (isRecord(item) && typeof item.id === 'string' ? item.id : null))
            .filter((id): id is string => id !== null);
        }
      } catch {
        modelIds = null;
      }

      if (modelIds !== null) {
        let modelAvailable: boolean | undefined;
        if (config.modelId && modelIds.length > 0) modelAvailable = modelIds.includes(config.modelId);
        const latencyMs = elapsed();
        if (modelAvailable === false) {
          return {
            ok: true,
            method: 'models',
            latencyMs,
            modelCount: modelIds.length,
            modelAvailable,
            message: `Conexão estabelecida (${modelIds.length} modelos listados), mas "${config.modelId}" não aparece na lista. Confirme o Model ID antes de conversar.`,
          };
        }
        const modelNote = modelAvailable === true ? ` Modelo "${config.modelId}" disponível.` : '';
        return {
          ok: true,
          method: 'models',
          latencyMs,
          modelCount: modelIds.length,
          modelAvailable,
          message: `Conexão estabelecida com o provedor.${modelNote}`,
        };
      }
      // Resposta 200 sem JSON de lista: tenta o chat de teste abaixo.
    } else {
      const bodyText = await readBodyLimited(modelsResponse);
      if (modelsResponse.status !== 404 && modelsResponse.status !== 405 && modelsResponse.status !== 501) {
        throw mapHttpError(modelsResponse.status, bodyText, { apiKey: config.apiKey, modelId: config.modelId });
      }
    }

    // Fallback: alguns provedores não expõem /models. Faz um chat mínimo real.
    const chatUrl = buildEndpoint(config.baseUrl, 'chat/completions');
    const chatHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (config.apiKey) chatHeaders.Authorization = `Bearer ${config.apiKey}`;

    const postPing = async (tokenField: 'max_tokens' | 'max_completion_tokens'): Promise<Response> => {
      try {
        return await fetch(chatUrl, {
          method: 'POST',
          headers: chatHeaders,
          body: JSON.stringify({
            model: config.modelId,
            messages: [{ role: 'user', content: 'Reply with OK.' }],
            stream: false,
            [tokenField]: 1,
          }),
          signal: effectiveSignal,
        });
      } catch (error) {
        throw mapFetchError(error, config.apiKey, effectiveSignal);
      }
    };

    let pingResponse = await postPing('max_tokens');
    if (pingResponse.status === 400) {
      const firstBody = await readBodyLimited(pingResponse);
      if (/max_tokens|max_completion_tokens/i.test(firstBody)) {
        pingResponse = await postPing('max_completion_tokens');
      } else {
        throw mapHttpError(400, firstBody, { apiKey: config.apiKey, modelId: config.modelId });
      }
    }
    if (!pingResponse.ok) {
      const bodyText = await readBodyLimited(pingResponse);
      throw mapHttpError(pingResponse.status, bodyText, { apiKey: config.apiKey, modelId: config.modelId });
    }

    let pingPayload: unknown;
    try {
      pingPayload = await pingResponse.json();
    } catch {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'O chat de teste retornou uma resposta inválida.');
    }
    if (isRecord(pingPayload) && pingPayload.error) {
      throw errorFromPayload(pingPayload, config, false, effectiveSignal);
    }
    if (!isRecord(pingPayload) || !Array.isArray(pingPayload.choices)) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'O chat de teste retornou uma resposta sem "choices".');
    }

    return {
      ok: true,
      method: 'chat',
      latencyMs: elapsed(),
      modelAvailable: true,
      message: `Conexão e geração validadas com um chat de teste no modelo "${config.modelId}".`,
    };
  }
}
