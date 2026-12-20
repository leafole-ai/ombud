import { AppError } from '../shared/errors.js';
import { redactSecrets } from '../security/redact.js';

export type ProviderErrorCode =
  | 'PROVIDER_AUTH_ERROR'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_MODEL_NOT_FOUND'
  | 'PROVIDER_ENDPOINT_NOT_FOUND'
  | 'PROVIDER_BAD_REQUEST'
  | 'PROVIDER_TOOL_CALLING_UNSUPPORTED'
  | 'PROVIDER_STREAMING_UNSUPPORTED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_CANCELLED'
  | 'PROVIDER_INVALID_RESPONSE';

export class ProviderError extends AppError {
  readonly status?: number;
  readonly retryable: boolean;
  readonly providerMessage?: string;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options: { status?: number; retryable?: boolean; providerMessage?: string; details?: unknown } = {},
  ) {
    super(code, message, options.details);
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.providerMessage = options.providerMessage;
  }
}

export function extractProviderErrorDetail(bodyText: string, apiKey?: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const error = parsed.error;
    if (typeof error === 'string') return redactSecrets(error, [apiKey]).slice(0, 600);
    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>;
      const message = typeof record.message === 'string' ? record.message : JSON.stringify(record);
      return redactSecrets(message, [apiKey]).slice(0, 600);
    }
    if (typeof parsed.message === 'string') return redactSecrets(parsed.message, [apiKey]).slice(0, 600);
  } catch {
    // Corpo não-JSON: usa texto puro limitado.
  }
  return redactSecrets(trimmed, [apiKey]).slice(0, 600);
}

export function mapHttpError(
  status: number,
  bodyText: string,
  context: { apiKey?: string; modelId?: string; hadTools?: boolean } = {},
): ProviderError {
  const detail = extractProviderErrorDetail(bodyText, context.apiKey);
  const lower = detail.toLowerCase();
  const suffix = detail ? ` Detalhe do provedor: ${detail}` : '';
  const options = { status, providerMessage: detail || undefined };

  if (status === 401 || status === 403) {
    return new ProviderError(
      'PROVIDER_AUTH_ERROR',
      `Falha de autenticação no provedor (HTTP ${status}). Verifique a API key e as permissões da chave.${suffix}`,
      options,
    );
  }
  if (status === 404) {
    if (/model|modelo/.test(lower)) {
      return new ProviderError(
        'PROVIDER_MODEL_NOT_FOUND',
        `O provedor não encontrou o modelo "${context.modelId ?? ''}" (HTTP 404). Confira o Model ID.${suffix}`,
        options,
      );
    }
    return new ProviderError(
      'PROVIDER_ENDPOINT_NOT_FOUND',
      `Endpoint não encontrado (HTTP 404). Verifique a Base URL — ela deve apontar para a raiz da API, por exemplo https://api.openai.com/v1.${suffix}`,
      options,
    );
  }
  if (status === 429) {
    return new ProviderError(
      'PROVIDER_RATE_LIMITED',
      `O provedor limitou as requisições ou o saldo/limite da conta (HTTP 429). Tente novamente em instantes.${suffix}`,
      { ...options, retryable: true },
    );
  }
  if (status === 400 || status === 422) {
    if (context.hadTools && /tool|function|tool_choice|tools/.test(lower)) {
      return new ProviderError(
        'PROVIDER_TOOL_CALLING_UNSUPPORTED',
        `O provedor/modelo rejeitou tool calling (HTTP ${status}). Escolha um modelo com suporte a function/tool calling ou desative ferramentas.${suffix}`,
        options,
      );
    }
    if (/stream/.test(lower)) {
      return new ProviderError(
        'PROVIDER_STREAMING_UNSUPPORTED',
        `O provedor rejeitou streaming (HTTP ${status}). Desative a opção "Streaming" nas configurações do provedor.${suffix}`,
        options,
      );
    }
    return new ProviderError('PROVIDER_BAD_REQUEST', `O provedor rejeitou a requisição (HTTP ${status}).${suffix}`, options);
  }
  if (status === 408 || status === 504) {
    return new ProviderError(
      'PROVIDER_TIMEOUT',
      `O provedor não respondeu a tempo (HTTP ${status}). Tente novamente.${suffix}`,
      { ...options, retryable: true },
    );
  }
  if (status >= 500) {
    return new ProviderError(
      'PROVIDER_UNAVAILABLE',
      `O provedor está temporariamente indisponível (HTTP ${status}). Tente novamente em instantes.${suffix}`,
      { ...options, retryable: true },
    );
  }
  return new ProviderError('PROVIDER_BAD_REQUEST', `Erro do provedor (HTTP ${status}).${suffix}`, options);
}

/** Converte erros de `fetch`/stream em ProviderError sem vazar a API key. */
export function mapFetchError(error: unknown, apiKey?: string, signal?: AbortSignal): ProviderError {
  if (error instanceof ProviderError) return error;
  const record = (error ?? {}) as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const reasonName = (signal?.reason as { name?: string } | undefined)?.name;
  const code = record.cause?.code;

  if (record.name === 'TimeoutError' || reasonName === 'TimeoutError') {
    return new ProviderError('PROVIDER_TIMEOUT', 'O provedor não respondeu dentro do tempo limite.');
  }
  if (record.name === 'AbortError' || signal?.aborted || code === 'UND_ERR_ABORTED' || code === 'ABORT_ERR') {
    return new ProviderError('PROVIDER_CANCELLED', 'A requisição ao provedor foi cancelada.');
  }
  const safeMessage = redactSecrets(record.cause?.message ?? record.message ?? 'falha de rede', [apiKey]);
  let hint = '';
  if (code === 'ECONNREFUSED') hint = ' Conexão recusada — verifique se a Base URL e a porta estão corretas e se o serviço está no ar.';
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') hint = ' Host não encontrado — verifique a Base URL e a conexão de rede.';
  else if (code === 'CERT_HAS_EXPIRED' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    hint = ' Falha de certificado TLS ao conectar ao provedor.';
  }
  return new ProviderError('PROVIDER_NETWORK_ERROR', `Não foi possível conectar ao provedor: ${safeMessage}.${hint}`, {
    retryable: true,
  });
}
