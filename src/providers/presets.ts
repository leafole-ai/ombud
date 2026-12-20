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

/**
 * Presets apenas preenchem o formulário; nenhum provedor é configurado ou
 * contatado sem ação do usuário. Qualquer API compatível com OpenAI pode ser
 * cadastrada manualmente, sem depender desta lista.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    adapter: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4.1-mini',
    requiresApiKey: true,
    description: 'API oficial da OpenAI (Chat Completions).',
    docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    adapter: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'openai/gpt-4.1-mini',
    requiresApiKey: true,
    description: 'Gateway com modelos de vários fornecedores. Use o ID completo, ex.: openai/gpt-4.1-mini.',
    docsUrl: 'https://openrouter.ai/docs/api-reference/overview',
  },
  {
    id: 'custom',
    name: 'API própria',
    adapter: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelId: 'seu-modelo',
    requiresApiKey: false,
    description: 'Qualquer endpoint compatível com OpenAI (servidor local, gateway ou proxy).',
    docsUrl: '',
  },
];
