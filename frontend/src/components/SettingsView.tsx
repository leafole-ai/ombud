import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Cpu,
  KeyRound,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '../api';
import type { GenerationOptions, ProviderInput, ProviderPreset, ProviderTestResult, PublicProvider, StatusInfo } from '../types';
import { formatDuration, truncateMiddle } from '../utils';

interface SettingsViewProps {
  providers: PublicProvider[];
  activeProviderId: string | null;
  presets: ProviderPreset[];
  status: StatusInfo | null;
  onProvidersChanged: () => Promise<void>;
  onBackToChat: () => void;
}

interface FormState {
  name: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  clearApiKey: boolean;
  stream: boolean;
  temperature: string;
  topP: string;
  maxTokens: string;
  extraJson: string;
}

const EMPTY_FORM: FormState = {
  name: '',
  baseUrl: '',
  modelId: '',
  apiKey: '',
  clearApiKey: false,
  stream: true,
  temperature: '',
  topP: '',
  maxTokens: '',
  extraJson: '',
};

function formFromProvider(provider: PublicProvider): FormState {
  return {
    name: provider.name,
    baseUrl: provider.baseUrl,
    modelId: provider.modelId,
    apiKey: '',
    clearApiKey: false,
    stream: provider.stream,
    temperature: provider.params.temperature !== undefined ? String(provider.params.temperature) : '',
    topP: provider.params.topP !== undefined ? String(provider.params.topP) : '',
    maxTokens: provider.params.maxTokens !== undefined ? String(provider.params.maxTokens) : '',
    extraJson: provider.params.extra && Object.keys(provider.params.extra).length > 0 ? JSON.stringify(provider.params.extra, null, 2) : '',
  };
}

function parseOptionalNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function SettingsView({ providers, activeProviderId, presets, status, onProvidersChanged, onBackToChat }: SettingsViewProps) {
  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const editingProvider = useMemo(
    () => (editingId && editingId !== 'new' ? providers.find((provider) => provider.id === editingId) ?? null : null),
    [editingId, providers],
  );
  const isNew = editingId === 'new';
  const hasStoredKey = Boolean(editingProvider?.hasApiKey);

  useEffect(() => {
    if (editingId !== null) return;
    const initial = providers.find((provider) => provider.id === activeProviderId) ?? providers[0] ?? null;
    setEditingId(initial ? initial.id : 'new');
  }, [activeProviderId, editingId, providers]);

  useEffect(() => {
    if (editingId === 'new') {
      setForm((current) =>
        current.baseUrl || current.modelId || current.name
          ? current
          : { ...EMPTY_FORM, name: 'Meu provedor', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4.1-mini' },
      );
      return;
    }
    if (editingProvider) {
      setForm(formFromProvider(editingProvider));
      setError(null);
      setNotice(null);
      setTestResult(null);
      setConfirmDelete(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId, editingProvider?.id, editingProvider?.updatedAt, editingProvider?.hasApiKey]);

  const updateForm = (patch: Partial<FormState>): void => {
    setForm((current) => ({ ...current, ...patch }));
    setError(null);
    setNotice(null);
    setTestResult(null);
  };

  const applyPreset = (preset: ProviderPreset): void => {
    setForm({
      ...EMPTY_FORM,
      name: preset.name === 'API própria' ? 'API própria' : preset.name,
      baseUrl: preset.baseUrl,
      modelId: preset.modelId,
    });
    setError(null);
    setNotice(null);
    setTestResult(null);
  };

  const parseExtra = (): Record<string, unknown> | undefined => {
    const trimmed = form.extraJson.trim();
    if (!trimmed) return undefined;
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('O JSON extra precisa ser um objeto.');
    }
    return parsed as Record<string, unknown>;
  };

  const buildInput = (): ProviderInput => {
    const params: GenerationOptions = {};
    const temperature = parseOptionalNumber(form.temperature);
    const topP = parseOptionalNumber(form.topP);
    const maxTokens = parseOptionalNumber(form.maxTokens);
    if (temperature !== undefined) {
      if (Number.isNaN(temperature)) throw new Error('Temperatura inválida.');
      params.temperature = temperature;
    }
    if (topP !== undefined) {
      if (Number.isNaN(topP)) throw new Error('Top P inválido.');
      params.topP = topP;
    }
    if (maxTokens !== undefined) {
      if (Number.isNaN(maxTokens) || !Number.isInteger(maxTokens)) throw new Error('Max tokens deve ser um número inteiro.');
      params.maxTokens = maxTokens;
    }
    const extra = parseExtra();
    if (extra && Object.keys(extra).length > 0) params.extra = extra;

    return {
      id: editingProvider?.id,
      name: form.name.trim(),
      adapter: 'openai-compatible',
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey.trim() || undefined,
      clearApiKey: form.clearApiKey,
      modelId: form.modelId.trim(),
      stream: form.stream,
      params,
    };
  };

  const validateForSave = (input: ProviderInput): string | null => {
    if (!input.name) return 'Informe um nome para o provedor.';
    if (!input.baseUrl) return 'Informe a Base URL.';
    if (!input.modelId) return 'Informe o Model ID.';
    return null;
  };

  const handleTest = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    setTesting(true);
    try {
      const input = buildInput();
      if (!input.baseUrl || !input.modelId) {
        setError('Informe Base URL e Model ID antes de testar.');
        return;
      }
      const { result } = await api.testProvider(input);
      setTestResult(result);
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : 'Falha ao testar a conexão.';
      setTestResult({ ok: false, code: caught instanceof ApiError ? caught.code : 'TEST_FAILED', message, latencyMs: 0 });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const input = buildInput();
      const validation = validateForSave(input);
      if (validation) {
        setError(validation);
        return;
      }
      const saved = isNew ? (await api.createProvider(input)).provider : (await api.updateProvider(editingProvider!.id, input)).provider;
      await onProvidersChanged();
      setEditingId(saved.id);
      setNotice(`Provedor "${saved.name}" salvo e ativado.`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : 'Não foi possível salvar o provedor.');
    } finally {
      setSaving(false);
    }
  };

  const handleActivate = async (provider: PublicProvider): Promise<void> => {
    setError(null);
    setNotice(null);
    setActivatingId(provider.id);
    try {
      await api.activateProvider(provider.id);
      await onProvidersChanged();
      setNotice(`"${provider.name}" agora é o provedor ativo.`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Não foi possível ativar o provedor.');
    } finally {
      setActivatingId(null);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!editingProvider) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteProvider(editingProvider.id);
      await onProvidersChanged();
      setEditingId('new');
      setForm({ ...EMPTY_FORM, name: 'Meu provedor', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4.1-mini' });
      setNotice('Provedor removido.');
      setConfirmDelete(false);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Não foi possível remover o provedor.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="settings-page">
      <header className="settings-header">
        <div>
          <p className="eyebrow">Leafole AI · Configurações locais</p>
          <h1>Provedores de IA</h1>
          <p className="settings-subtitle">
            Use a OpenAI, o OpenRouter ou qualquer API compatível com OpenAI. As chaves são salvas cifradas somente neste computador.
          </p>
        </div>
        <button type="button" className="button button-ghost" onClick={onBackToChat}>
          Voltar para a conversa
        </button>
      </header>

      <div className="settings-grid">
        <aside className="card provider-list-card" aria-label="Provedores cadastrados">
          <div className="card-head">
            <h2>Provedores</h2>
            <button
              type="button"
              className="button button-primary button-sm"
              onClick={() => {
                setEditingId('new');
                setError(null);
                setNotice(null);
                setTestResult(null);
              }}
            >
              <Plus size={14} /> Novo
            </button>
          </div>
          {providers.length === 0 ? (
            <div className="empty-inline">
              <Server size={20} />
              <p>Nenhum provedor cadastrado.</p>
              <span>Crie um provedor ao lado para começar a conversar.</span>
            </div>
          ) : (
            <ul className="provider-list">
              {providers.map((provider) => {
                const selected = editingId === provider.id;
                const active = provider.id === activeProviderId;
                return (
                  <li key={provider.id}>
                    <button
                      type="button"
                      className={`provider-item${selected ? ' provider-item--selected' : ''}`}
                      onClick={() => setEditingId(provider.id)}
                      aria-pressed={selected}
                    >
                      <span className="provider-item-icon">
                        <Cpu size={16} />
                      </span>
                      <span className="provider-item-main">
                        <span className="provider-item-title">
                          {provider.name}
                          {active ? <span className="badge badge-active">Ativo</span> : null}
                        </span>
                        <span className="provider-item-sub">{provider.modelId}</span>
                        <span className="provider-item-url">{truncateMiddle(provider.baseUrl, 42)}</span>
                      </span>
                      <span className={`provider-key-dot${provider.hasApiKey ? ' has-key' : ''}`} title={provider.hasApiKey ? 'Chave salva' : 'Sem chave salva'}>
                        <KeyRound size={13} />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="security-note">
            <ShieldCheck size={16} />
            <p>
              A API key é cifrada no backend local e nunca é enviada de volta ao navegador. Ainda assim, proteja este computador: quem tiver acesso
              ao usuário local também pode acessar os dados do Diamind.
            </p>
          </div>
        </aside>

        <section className="card provider-form-card" aria-label="Editar provedor">
          <div className="card-head">
            <h2>{isNew ? 'Novo provedor' : `Editar: ${editingProvider?.name ?? ''}`}</h2>
            {editingProvider && editingProvider.id !== activeProviderId ? (
              <button
                type="button"
                className="button button-secondary button-sm"
                onClick={() => void handleActivate(editingProvider)}
                disabled={activatingId === editingProvider.id}
              >
                {activatingId === editingProvider.id ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                Usar este provedor
              </button>
            ) : editingProvider ? (
              <span className="badge badge-active">Provedor ativo</span>
            ) : null}
          </div>

          {isNew ? (
            <div className="preset-row" role="group" aria-label="Modelos rápidos de configuração">
              {presets.map((preset) => (
                <button key={preset.id} type="button" className="preset-chip" onClick={() => applyPreset(preset)} title={preset.description}>
                  {preset.name}
                </button>
              ))}
            </div>
          ) : null}

          <form
            className="provider-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="field-grid">
              <label className="field">
                <span>Nome do provedor</span>
                <input value={form.name} onChange={(event) => updateForm({ name: event.target.value })} placeholder="Ex.: OpenAI principal" autoComplete="off" />
              </label>
              <label className="field">
                <span>Model ID</span>
                <input value={form.modelId} onChange={(event) => updateForm({ modelId: event.target.value })} placeholder="Ex.: gpt-4.1-mini ou openai/gpt-4.1-mini" autoComplete="off" />
              </label>
            </div>

            <label className="field">
              <span>Base URL</span>
              <input
                value={form.baseUrl}
                onChange={(event) => updateForm({ baseUrl: event.target.value })}
                placeholder="https://api.openai.com/v1"
                inputMode="url"
                autoComplete="off"
              />
              <small>Compatível com OpenAI: a URL da API, por exemplo https://openrouter.ai/api/v1.</small>
            </label>

            <label className="field">
              <span>API key</span>
              <input
                type="password"
                value={form.apiKey}
                onChange={(event) => updateForm({ apiKey: event.target.value, clearApiKey: false })}
                placeholder={hasStoredKey ? 'Deixe vazio para manter a chave salva' : 'sk-… (opcional, conforme o provedor)'}
                autoComplete="new-password"
              />
              <small>
                {hasStoredKey
                  ? 'Uma chave já está salva e cifrada. Preencha apenas para substituí-la.'
                  : 'A chave fica somente no backend local, cifrada. Provedores locais sem autenticação podem deixar este campo vazio.'}
              </small>
            </label>

            {hasStoredKey ? (
              <label className="check-row">
                <input type="checkbox" checked={form.clearApiKey} onChange={(event) => updateForm({ clearApiKey: event.target.checked })} />
                <span>Remover a chave salva ao salvar</span>
              </label>
            ) : null}

            <label className="check-row">
              <input type="checkbox" checked={form.stream} onChange={(event) => updateForm({ stream: event.target.checked })} />
              <span>Streaming de respostas (SSE) quando suportado</span>
            </label>

            <details className="advanced-params">
              <summary>Parâmetros de geração (opcional)</summary>
              <div className="field-grid field-grid--3">
                <label className="field">
                  <span>Temperatura</span>
                  <input value={form.temperature} onChange={(event) => updateForm({ temperature: event.target.value })} placeholder="0 – 2" inputMode="decimal" />
                </label>
                <label className="field">
                  <span>Top P</span>
                  <input value={form.topP} onChange={(event) => updateForm({ topP: event.target.value })} placeholder="0 – 1" inputMode="decimal" />
                </label>
                <label className="field">
                  <span>Max tokens</span>
                  <input value={form.maxTokens} onChange={(event) => updateForm({ maxTokens: event.target.value })} placeholder="Ex.: 4096" inputMode="numeric" />
                </label>
              </div>
              <label className="field">
                <span>JSON extra</span>
                <textarea
                  value={form.extraJson}
                  onChange={(event) => updateForm({ extraJson: event.target.value })}
                  placeholder='{"reasoning_effort": "medium"}'
                  rows={3}
                  spellCheck={false}
                />
                <small>Campos adicionais enviados ao provedor. Campos reservados (model, messages, stream, tools) são bloqueados no servidor.</small>
              </label>
            </details>

            {error ? (
              <div className="callout callout--error" role="alert">
                <XCircle size={16} /> <span>{error}</span>
              </div>
            ) : null}
            {notice ? (
              <div className="callout callout--ok" role="status">
                <Check size={16} /> <span>{notice}</span>
              </div>
            ) : null}
            {testResult ? (
              <div className={`callout ${testResult.ok ? 'callout--ok' : 'callout--error'}`} role="status">
                {testResult.ok ? <PlugZap size={16} /> : <XCircle size={16} />}
                <span>
                  {testResult.message}
                  {testResult.latencyMs > 0 ? ` (${formatDuration(testResult.latencyMs)})` : ''}
                  {testResult.modelCount !== undefined ? ` · ${testResult.modelCount} modelos listados` : ''}
                  {testResult.modelAvailable === false ? ' · Model ID não apareceu na lista do provedor.' : ''}
                </span>
              </div>
            ) : null}

            <div className="form-actions">
              <button type="button" className="button button-secondary" onClick={() => void handleTest()} disabled={testing || saving}>
                {testing ? <Loader2 size={15} className="spin" /> : <PlugZap size={15} />} Testar conexão
              </button>
              <button type="submit" className="button button-primary" disabled={saving || testing}>
                {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />} Salvar provedor
              </button>
              {editingProvider ? (
                confirmDelete ? (
                  <span className="delete-confirm">
                    <span>Remover este provedor?</span>
                    <button type="button" className="button button-danger button-sm" onClick={() => void handleDelete()} disabled={deleting}>
                      {deleting ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />} Confirmar
                    </button>
                    <button type="button" className="button button-ghost button-sm" onClick={() => setConfirmDelete(false)}>
                      Cancelar
                    </button>
                  </span>
                ) : (
                  <button type="button" className="button button-danger-ghost" onClick={() => setConfirmDelete(true)}>
                    <Trash2 size={15} /> Remover
                  </button>
                )
              ) : null}
            </div>
            <p className="form-hint">
              <RefreshCw size={12} /> O teste usa GET /models quando disponível; caso contrário, faz um chat mínimo de validação.
            </p>
          </form>
        </section>
      </div>

      {status ? (
        <section className="card terminal-status-card" aria-label="Terminal">
          <div className="card-head">
            <h2>
              <SquareTerminal size={17} /> Terminal do agente
            </h2>
            <span className={`badge ${status.terminal.isolated ? 'badge-active' : 'badge-warning'}`}>{status.terminal.label}</span>
          </div>
          <p>{status.terminal.description}</p>
          {status.terminal.warning ? <p className="terminal-warning">{status.terminal.warning}</p> : null}
          <div className="command-chips" aria-label="Comandos permitidos">
            {status.allowedCommands.map((command) => (
              <code key={command}>{command}</code>
            ))}
          </div>
        </section>
      ) : null}
    </section>
  );
}
