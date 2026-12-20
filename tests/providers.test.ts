import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { OpenAICompatibleAdapter, buildEndpoint } from '../src/providers/openai-compatible/adapter.js';
import { parseSseStream } from '../src/providers/openai-compatible/sse.js';
import type { ResolvedProviderConfig } from '../src/providers/types/index.js';
import { CommandPolicy } from '../src/security/command-policy.js';
import { findProvider } from '../src/providers/service.js';
import { createTempEnv, createTestApp, errorCode, type TempEnv } from './helpers.js';

const config: ResolvedProviderConfig = {
  name: 'Example',
  adapter: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'test-key-123',
  modelId: 'example-model',
  stream: false,
  params: {},
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function withFetch<T>(stub: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

describe('provider configuration', () => {
  let env: TempEnv;
  let app: DiamindApp;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('creates providers, encrypts keys at rest and never exposes them publicly', async () => {
    const provider = app.providerService.create({
      name: 'Example',
      adapter: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1/',
      modelId: 'example-model',
      apiKey: 'sk-secret-123',
      stream: true,
      params: { temperature: 0.2, extra: { reasoning_effort: 'medium' } },
    });
    assert.equal(provider.baseUrl, 'https://api.example.com/v1');
    assert.equal(provider.hasApiKey, true);
    assert.equal(provider.isActive, true);
    assert.equal('apiKey' in provider, false);
    assert.equal(JSON.stringify(provider).includes('sk-secret-123'), false);

    const row = app.db.prepare('SELECT api_key_enc FROM providers WHERE id = ?').get(provider.id) as { api_key_enc?: string };
    assert.ok(row.api_key_enc?.startsWith('v1:'));
    assert.equal(row.api_key_enc?.includes('sk-secret-123'), false);

    assert.equal(app.providerService.getResolved(provider.id).apiKey, 'sk-secret-123');

    const kept = app.providerService.update(provider.id, {
      name: 'Example',
      adapter: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'example-model',
      apiKey: '',
      stream: true,
      params: {},
    });
    assert.equal(kept.hasApiKey, true);
    assert.equal(app.providerService.getResolved(provider.id).apiKey, 'sk-secret-123');

    const cleared = app.providerService.update(provider.id, {
      name: 'Example',
      adapter: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'example-model',
      clearApiKey: true,
      stream: true,
      params: {},
    });
    assert.equal(cleared.hasApiKey, false);
    assert.equal(app.providerService.getResolved(provider.id).apiKey, undefined);
  });

  it('activates the newest provider and falls back after removal', () => {
    const first = app.providerService.create({
      name: 'One',
      adapter: 'openai-compatible',
      baseUrl: 'https://one.example/v1',
      modelId: 'one-model',
    });
    const second = app.providerService.create({
      name: 'Two',
      adapter: 'openai-compatible',
      baseUrl: 'https://two.example/v1',
      modelId: 'two-model',
    });
    assert.equal(app.providerService.getActiveProviderId(), second.id);

    app.providerService.activate(first.id);
    assert.equal(app.providerService.getActiveProviderId(), first.id);

    app.providerService.remove(first.id);
    const fallbackId = app.providerService.getActiveProviderId();
    assert.notEqual(fallbackId, first.id);
    assert.equal(app.providerService.listPublic().providers.some((provider) => provider.id === fallbackId), true);
  });

  it('finds providers by name, id and unique prefix', () => {
    const gamma = app.providerService.create({
      name: 'Gamma Provider',
      adapter: 'openai-compatible',
      baseUrl: 'https://gamma.example/v1',
      modelId: 'gamma-model',
    });
    const list = app.providerService.listPublic().providers;
    assert.equal(findProvider(list, 'gamma provider')?.id, gamma.id);
    assert.equal(findProvider(list, gamma.id)?.id, gamma.id);
    assert.equal(findProvider(list, gamma.id.slice(0, 8))?.id, gamma.id);
    assert.equal(findProvider(list, 'provedor-inexistente'), undefined);
  });

  it('rejects invalid provider configuration', () => {
    assert.throws(
      () => app.providerService.create({ name: 'Bad', baseUrl: 'ftp://example.com/v1', modelId: 'm' }),
      (error: unknown) => errorCode(error) === 'INVALID_PROVIDER_CONFIG',
    );
    assert.throws(
      () =>
        app.providerService.create({
          name: 'Bad extra',
          baseUrl: 'https://api.example.com/v1',
          modelId: 'm',
          params: { extra: { model: 'overwrite' } },
        }),
      (error: unknown) => errorCode(error) === 'INVALID_PROVIDER_CONFIG',
    );
  });

  it('tests connection via /models without network', async () => {
    const stub = (async () =>
      jsonResponse({ data: [{ id: 'example-model' }, { id: 'other' }] })) as typeof fetch;
    await withFetch(stub, async () => {
      const result = await app.providerService.test({
        baseUrl: 'https://api.example.com/v1',
        modelId: 'example-model',
        apiKey: 'test-key',
      });
      assert.equal(result.ok, true);
      assert.equal(result.method, 'models');
      assert.equal(result.modelAvailable, true);
      assert.equal(result.modelCount, 2);
    });
  });

  it('maps auth errors and redacts secrets in test results', async () => {
    const stub = (async () =>
      jsonResponse({ error: { message: 'invalid key sk-secret-999' } }, 401)) as typeof fetch;
    await withFetch(stub, async () => {
      const result = await app.providerService.test({
        baseUrl: 'https://api.example.com/v1',
        modelId: 'example-model',
        apiKey: 'sk-secret-999',
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'PROVIDER_AUTH_ERROR');
      assert.equal(result.message.includes('sk-secret-999'), false);
    });
  });
});

describe('openai-compatible adapter', () => {
  it('builds chat and models endpoints from base urls', () => {
    assert.equal(buildEndpoint('https://api.example.com/v1', 'chat/completions'), 'https://api.example.com/v1/chat/completions');
    assert.equal(buildEndpoint('https://api.example.com/v1/', 'models'), 'https://api.example.com/v1/models');
    assert.equal(buildEndpoint('http://127.0.0.1:11434', 'chat/completions'), 'http://127.0.0.1:11434/chat/completions');
    assert.equal(buildEndpoint('https://api.example.com/v1/chat/completions', 'chat/completions'), 'https://api.example.com/v1/chat/completions');
  });

  it('parses non-streaming tool calls and sends tools', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedUrl = '';
    const stub = (async (url: unknown, init?: unknown) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String((init as RequestInit).body ?? '{}')) as Record<string, unknown>;
      return jsonResponse({
        model: 'example-model',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'filesystem.read', arguments: '{"path":"a.txt"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      });
    }) as typeof fetch;

    const adapter = new OpenAICompatibleAdapter();
    await withFetch(stub, async () => {
      const response = await adapter.chat(config, {
        messages: [{ role: 'user', content: 'read a' }],
        tools: [{ name: 'filesystem.read', description: 'read', parameters: { type: 'object', properties: {} } }],
        stream: false,
      });
      assert.equal(response.toolCalls.length, 1);
      assert.equal(response.toolCalls[0].name, 'filesystem.read');
      assert.equal(response.toolCalls[0].arguments, '{"path":"a.txt"}');
      assert.equal(response.usage?.totalTokens, 7);
    });
    assert.equal(capturedUrl, 'https://api.example.com/v1/chat/completions');
    assert.equal(Array.isArray(capturedBody?.tools), true);
    assert.equal(capturedBody?.tool_choice, 'auto');
  });

  it('accumulates streaming text and tool-call fragments', async () => {
    const payloads = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"filesystem.read","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const payload of payloads) controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    });
    const stub = (async () =>
      new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;

    const deltas: string[] = [];
    const adapter = new OpenAICompatibleAdapter();
    await withFetch(stub, async () => {
      const response = await adapter.chat(
        { ...config, stream: true },
        {
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ name: 'filesystem.read', description: 'read', parameters: { type: 'object' } }],
          stream: true,
          onTextDelta: (delta) => deltas.push(delta),
        },
      );
      assert.equal(response.content, 'Hello');
      assert.deepEqual(deltas, ['Hel', 'lo']);
      assert.equal(response.toolCalls.length, 1);
      assert.equal(response.toolCalls[0].id, 'call_9');
      assert.equal(response.toolCalls[0].arguments, '{"path":"a.txt"}');
    });
  });

  it('rejects legacy function_call responses', async () => {
    const stub = (async () =>
      jsonResponse({
        choices: [
          {
            finish_reason: 'function_call',
            message: { role: 'assistant', content: null, function_call: { name: 'filesystem.read', arguments: '{}' } },
          },
        ],
      })) as typeof fetch;
    const adapter = new OpenAICompatibleAdapter();
    await withFetch(stub, async () => {
      await assert.rejects(
        adapter.chat(config, { messages: [{ role: 'user', content: 'hi' }], stream: false }),
        (error: unknown) => errorCode(error) === 'PROVIDER_TOOL_CALLING_UNSUPPORTED',
      );
    });
  });

  it('parses SSE payloads split across chunks', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(': comment\ndata: {"a":1}\n'));
        controller.enqueue(encoder.encode('\ndata: [DONE]'));
        controller.close();
      },
    });
    const payloads: string[] = [];
    for await (const payload of parseSseStream(stream)) payloads.push(payload);
    assert.deepEqual(payloads, ['{"a":1}', '[DONE]']);
  });
});

describe('command policy', () => {
  const policy = new CommandPolicy(['node', 'npm', 'npx', 'git', 'tsc']);

  it('allows safe development commands', () => {
    assert.equal(policy.evaluate('npm test').executable, 'npm');
    assert.equal(policy.evaluate('node scripts/run.js --flag value').executable, 'node');
    assert.equal(policy.evaluate('git status').executable, 'git');
    assert.equal(policy.evaluate('npx tsc --noEmit').executable, 'npx');
  });

  it('blocks shell operators, substitution and traversal', () => {
    for (const command of [
      'npm test && echo hi',
      'npm test; echo hi',
      'npm test | tee out.txt',
      'node $(whoami)',
      'node ../outside.js',
      'node /absolute/path.js',
      'npm run build > out.txt',
    ]) {
      assert.throws(() => policy.evaluate(command), undefined, command);
    }
  });

  it('blocks destructive and escaping options', () => {
    const blocked = [
      'node -e "console.log(1)"',
      'node --eval process.exit()',
      'npm install -g malicious',
      'npm install --prefix ../elsewhere pkg',
      'git push origin main',
      'git -C ../other status',
      'rm -rf node_modules',
      'powershell -Command Get-ChildItem',
    ];
    for (const command of blocked) {
      assert.throws(() => policy.evaluate(command), undefined, command);
    }
  });
});
