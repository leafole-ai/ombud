import crypto from 'node:crypto';
import type { DiamindDatabase } from '../database/database.js';
import type { SecretBox } from '../security/secrets.js';
import { AppError } from '../shared/errors.js';
import { nowIso } from '../shared/types.js';
import type { ProviderRegistry } from './registry.js';
import type {
  GenerationOptions,
  ProviderAdapter,
  ProviderTestResult,
  PublicProvider,
  ResolvedProviderConfig,
} from './types/index.js';

interface ProviderRow {
  id: string;
  name: string;
  adapter: string;
  base_url: string;
  api_key_enc: string | null;
  model_id: string;
  stream: number;
  params: string;
  created_at: string;
  updated_at: string;
}

interface NormalizedProviderInput {
  name: string;
  adapter: string;
  baseUrl: string;
  apiKey?: string;
  clearApiKey: boolean;
  modelId: string;
  stream: boolean;
  params: GenerationOptions;
}

interface TestProviderInput {
  id?: string;
  adapter: string;
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  params: GenerationOptions;
  stream: boolean;
}

const ACTIVE_PROVIDER_SETTING = 'activeProviderId';
const ADAPTER_DEFAULT = 'openai-compatible';
const RESERVED_EXTRA_KEYS = new Set(['model', 'messages', 'stream', 'tools', 'tool_choice', 'tool_calls']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): AppError {
  return new AppError('INVALID_PROVIDER_CONFIG', message);
}

export function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('Informe a Base URL do provedor.');
  const trimmed = value.trim();
  if (trimmed.length > 2048) throw invalid('A Base URL é longa demais.');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid('Base URL inválida. Exemplo: https://api.openai.com/v1');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid('A Base URL deve usar http:// ou https://.');
  }
  if (url.username || url.password) {
    throw invalid('Não inclua usuário/senha na Base URL. Use o campo API key.');
  }
  url.hash = '';
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname === '' ? '/' : pathname;
  return url.toString().replace(/\/+$/, (match) => (url.search ? match : ''));
}

function normalizeModelId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('Informe o Model ID.');
  const modelId = value.trim();
  if (modelId.length > 200) throw invalid('O Model ID é longo demais.');
  return modelId;
}

function normalizeApiKey(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid('API key inválida.');
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > 4096) throw invalid('A API key é longa demais.');
  return trimmed;
}

export function parseGenerationParams(raw: unknown): GenerationOptions {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw invalid('Os parâmetros de geração devem ser um objeto.');
  const result: GenerationOptions = {};

  const numberField = (
    key: 'temperature' | 'topP' | 'maxTokens' | 'presencePenalty' | 'frequencyPenalty' | 'seed',
    min: number,
    max: number,
    integer = false,
  ): void => {
    const value = raw[key];
    if (value === undefined || value === null || value === '') return;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`O parâmetro "${key}" deve ser numérico.`);
    if (value < min || value > max) throw invalid(`O parâmetro "${key}" deve estar entre ${min} e ${max}.`);
    if (integer && !Number.isInteger(value)) throw invalid(`O parâmetro "${key}" deve ser inteiro.`);
    result[key] = value;
  };

  numberField('temperature', 0, 2);
  numberField('topP', 0, 1);
  numberField('maxTokens', 1, 200_000, true);
  numberField('presencePenalty', -2, 2);
  numberField('frequencyPenalty', -2, 2);
  numberField('seed', -2_147_483_648, 2_147_483_647, true);

  if (raw.stop !== undefined && raw.stop !== null) {
    if (!Array.isArray(raw.stop) || raw.stop.some((item) => typeof item !== 'string' || item.length > 200)) {
      throw invalid('O parâmetro "stop" deve ser uma lista de textos curtos.');
    }
    if (raw.stop.length > 0) result.stop = raw.stop.slice(0, 8);
  }

  if (raw.extra !== undefined && raw.extra !== null) {
    if (!isRecord(raw.extra)) throw invalid('O parâmetro "extra" deve ser um objeto JSON.');
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw.extra)) {
      if (value === undefined) continue;
      if (RESERVED_EXTRA_KEYS.has(key)) {
        throw invalid(`O campo extra "${key}" é reservado e não pode ser sobrescrito.`);
      }
      extra[key] = value;
    }
    if (Object.keys(extra).length > 0) result.extra = extra;
  }
  return result;
}

function parseAdapter(value: unknown, registry: ProviderRegistry): string {
  const adapter = (typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : ADAPTER_DEFAULT);
  if (!registry.has(adapter)) {
    throw invalid(`Adaptador "${adapter}" não está registrado. Disponíveis: ${registry.list().join(', ')}.`);
  }
  return adapter;
}

function normalizeFullInput(raw: unknown, registry: ProviderRegistry): NormalizedProviderInput {
  if (!isRecord(raw)) throw invalid('Dados do provedor inválidos.');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) throw invalid('Informe um nome para o provedor.');
  if (name.length > 80) throw invalid('O nome do provedor é longo demais.');
  return {
    name,
    adapter: parseAdapter(raw.adapter, registry),
    baseUrl: normalizeBaseUrl(raw.baseUrl),
    apiKey: normalizeApiKey(raw.apiKey),
    clearApiKey: raw.clearApiKey === true,
    modelId: normalizeModelId(raw.modelId),
    stream: raw.stream === undefined ? true : Boolean(raw.stream),
    params: parseGenerationParams(raw.params),
  };
}

function parseStoredParams(raw: string): GenerationOptions {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? (parsed as GenerationOptions) : {};
  } catch {
    return {};
  }
}

function rowToConfig(row: ProviderRow, apiKey: string | undefined): ResolvedProviderConfig {
  return {
    id: row.id,
    name: row.name,
    adapter: row.adapter,
    baseUrl: row.base_url,
    apiKey,
    modelId: row.model_id,
    stream: Boolean(row.stream),
    params: parseStoredParams(row.params),
  };
}

/**
 * Localiza um provedor por ID exato, nome exato (sem diferenciar caixa) ou
 * prefixo único de ID/nome. Usado por `--provider` e pelos comandos da CLI.
 */
export function findProvider(providers: PublicProvider[], query: string): PublicProvider | undefined {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return undefined;
  const byId = providers.find((provider) => provider.id.toLowerCase() === normalized);
  if (byId) return byId;
  const byName = providers.find((provider) => provider.name.toLowerCase() === normalized);
  if (byName) return byName;
  const byPrefix = providers.filter(
    (provider) => provider.id.toLowerCase().startsWith(normalized) || provider.name.toLowerCase().startsWith(normalized),
  );
  return byPrefix.length === 1 ? byPrefix[0] : undefined;
}

/**
 * Gerencia provedores cadastrados, segredos e seleção do provedor ativo.
 * A API key nunca sai do backend em texto puro: é cifrada no SQLite e o
 * objeto público expõe apenas `hasApiKey`.
 */
export class ProviderService {
  constructor(
    private readonly db: DiamindDatabase,
    private readonly secretBox: SecretBox,
    private readonly registry: ProviderRegistry,
  ) {}

  listPublic(): { providers: PublicProvider[]; activeProviderId: string | null } {
    const activeProviderId = this.getActiveProviderId();
    const rows = this.db.prepare('SELECT * FROM providers ORDER BY created_at ASC, rowid ASC').all() as unknown as ProviderRow[];
    return { providers: rows.map((row) => this.toPublic(row, activeProviderId)), activeProviderId };
  }

  create(raw: unknown): PublicProvider {
    const input = normalizeFullInput(raw, this.registry);
    const now = nowIso();
    const id = crypto.randomUUID();
    const encrypted = input.apiKey ? this.secretBox.encrypt(input.apiKey) : null;
    this.db
      .prepare(
        `INSERT INTO providers (id, name, adapter, base_url, api_key_enc, model_id, stream, params, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.adapter,
        input.baseUrl,
        encrypted,
        input.modelId,
        input.stream ? 1 : 0,
        JSON.stringify(input.params),
        now,
        now,
      );
    // O provedor recém-cadastrado passa a ser o ativo.
    this.setSetting(ACTIVE_PROVIDER_SETTING, id);
    return this.toPublic(this.requireRow(id), id);
  }

  update(id: string, raw: unknown): PublicProvider {
    const existing = this.requireRow(id);
    const input = normalizeFullInput(raw, this.registry);
    let encrypted = existing.api_key_enc;
    if (input.clearApiKey) encrypted = null;
    else if (input.apiKey) encrypted = this.secretBox.encrypt(input.apiKey);

    this.db
      .prepare(
        `UPDATE providers
         SET name = ?, adapter = ?, base_url = ?, api_key_enc = ?, model_id = ?, stream = ?, params = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.adapter,
        input.baseUrl,
        encrypted,
        input.modelId,
        input.stream ? 1 : 0,
        JSON.stringify(input.params),
        nowIso(),
        id,
      );
    return this.toPublic(this.requireRow(id), this.getActiveProviderId());
  }

  remove(id: string): void {
    this.requireRow(id);
    this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    if (this.getActiveProviderId() === id) {
      const next = this.db.prepare('SELECT id FROM providers ORDER BY created_at ASC, rowid ASC LIMIT 1').get() as
        | { id?: string }
        | undefined;
      if (next?.id) this.setSetting(ACTIVE_PROVIDER_SETTING, next.id);
      else this.deleteSetting(ACTIVE_PROVIDER_SETTING);
    }
  }

  activate(id: string): PublicProvider {
    const row = this.requireRow(id);
    this.setSetting(ACTIVE_PROVIDER_SETTING, id);
    return this.toPublic(row, id);
  }

  getActiveProviderId(): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(ACTIVE_PROVIDER_SETTING) as
      | { value?: string }
      | undefined;
    return row?.value ?? null;
  }

  getResolved(id?: string): ResolvedProviderConfig {
    const targetId = id ?? this.getActiveProviderId();
    if (!targetId) throw new AppError('NO_ACTIVE_PROVIDER', 'Nenhum provedor de IA configurado. Na sessão interativa, use /provider add para cadastrar um provedor.');
    const row = this.requireRow(targetId);
    let apiKey: string | undefined;
    if (row.api_key_enc) {
      try {
        apiKey = this.secretBox.decrypt(row.api_key_enc);
      } catch {
        throw new AppError(
          'PROVIDER_SECRET_UNREADABLE',
          'Não foi possível decifrar a API key armazenada. Cadastre a chave novamente nas configurações do provedor.',
        );
      }
    }
    return rowToConfig(row, apiKey);
  }

  getAdapter(config: ResolvedProviderConfig): ProviderAdapter {
    return this.registry.get(config.adapter);
  }

  async test(raw: unknown, signal?: AbortSignal): Promise<ProviderTestResult> {
    if (!isRecord(raw)) throw invalid('Dados para teste inválidos.');
    const existing = typeof raw.id === 'string' && raw.id ? this.requireRow(raw.id) : undefined;

    const baseUrl = normalizeBaseUrl(raw.baseUrl ?? existing?.base_url);
    const modelId = normalizeModelId(raw.modelId ?? existing?.model_id);
    const adapter = parseAdapter(raw.adapter ?? existing?.adapter, this.registry);
    const formKey = normalizeApiKey(raw.apiKey);
    let apiKey = formKey;
    if (!apiKey && existing?.api_key_enc && raw.clearApiKey !== true) {
      try {
        apiKey = this.secretBox.decrypt(existing.api_key_enc);
      } catch {
        throw new AppError('PROVIDER_SECRET_UNREADABLE', 'Não foi possível decifrar a API key armazenada. Informe a chave novamente.');
      }
    }

    const input: TestProviderInput = {
      id: existing?.id,
      adapter,
      baseUrl,
      apiKey,
      modelId,
      params: raw.params !== undefined ? parseGenerationParams(raw.params) : parseStoredParams(existing?.params ?? '{}'),
      stream: raw.stream === undefined ? true : Boolean(raw.stream),
    };
    const config: ResolvedProviderConfig = {
      id: input.id,
      name: existing?.name ?? 'Teste de conexão',
      adapter: input.adapter,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      modelId: input.modelId,
      stream: input.stream,
      params: input.params,
    };

    const started = performance.now();
    try {
      const result = await this.getAdapter(config).testConnection(config, signal);
      return result;
    } catch (error) {
      const elapsed = Math.round(performance.now() - started);
      if (error instanceof AppError) {
        return { ok: false, code: error.code, message: error.message, latencyMs: elapsed };
      }
      return {
        ok: false,
        code: 'CONNECTION_FAILED',
        message: `Falha ao testar a conexão: ${(error as Error).message}`,
        latencyMs: elapsed,
      };
    }
  }

  private toPublic(row: ProviderRow, activeId: string | null): PublicProvider {
    return {
      id: row.id,
      name: row.name,
      adapter: row.adapter,
      baseUrl: row.base_url,
      modelId: row.model_id,
      hasApiKey: Boolean(row.api_key_enc),
      stream: Boolean(row.stream),
      params: parseStoredParams(row.params),
      isActive: row.id === activeId,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private requireRow(id: string): ProviderRow {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as unknown as ProviderRow | undefined;
    if (!row) throw new AppError('PROVIDER_NOT_FOUND', 'Provedor não encontrado.');
    return row;
  }

  private setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  private deleteSetting(key: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}
