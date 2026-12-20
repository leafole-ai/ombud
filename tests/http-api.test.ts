import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { ScriptedAdapter, createTempEnv, createTestApp, textResponse, type TempEnv } from './helpers.js';

const CLIENT_HEADERS = { 'Content-Type': 'application/json', 'X-Diamind-Client': 'web' };

async function jsonRequest<T>(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as T) : (undefined as T);
  return { status: res.status, body };
}

describe('http api', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let baseUrl = '';

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    const adapter = new ScriptedAdapter([textResponse('Olá pelo HTTP!')]);
    adapter.registerOn(app);
    const address = await app.listen(0, '127.0.0.1');
    baseUrl = address.url;
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('serves health and status without secrets', async () => {
    const health = await jsonRequest<{ ok: boolean; name: string }>(baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const status = await jsonRequest<{ terminal: { mode: string }; allowedCommands: string[] }>(baseUrl, '/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.terminal.mode, 'host-policy');
    assert.equal(status.body.allowedCommands.includes('npm'), true);
  });

  it('requires the client header for mutating requests', async () => {
    const res = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Missing header' }),
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'CLIENT_HEADER_REQUIRED');
  });

  it('blocks cross-origin mutating requests', async () => {
    const res = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: { ...CLIENT_HEADERS, Origin: 'https://evil.example' },
      body: JSON.stringify({ name: 'Evil' }),
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'ORIGIN_NOT_ALLOWED');
  });

  it('creates providers without exposing keys and streams chat over SSE', async () => {
    const created = await jsonRequest<{ provider: { id: string; hasApiKey: boolean } }>(baseUrl, '/api/providers', {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        name: 'Fake HTTP',
        adapter: 'fake',
        baseUrl: 'https://fake.example/v1',
        modelId: 'fake-model',
        apiKey: 'http-secret-key',
        stream: false,
      }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.provider.hasApiKey, true);
    assert.equal(JSON.stringify(created.body).includes('http-secret-key'), false);

    const sessionRes = await jsonRequest<{ session: { id: string } }>(baseUrl, '/api/sessions', {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({ workspace: 'demo' }),
    });
    assert.equal(sessionRes.status, 201);
    const sessionId = sessionRes.body.session.id;

    const sseRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { ...CLIENT_HEADERS, Accept: 'text/event-stream' },
      body: JSON.stringify({ content: 'Diga olá' }),
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.equal(sseText.includes('run_started'), true);
    assert.equal(sseText.includes('Olá pelo HTTP!'), true);
    assert.equal(sseText.includes('run_completed'), true);
    assert.equal(sseText.includes('http-secret-key'), false);

    const detail = await jsonRequest<{ messages: Array<{ role: string; content: string }>; runs: Array<{ status: string }> }>(
      baseUrl,
      `/api/sessions/${sessionId}`,
    );
    assert.equal(detail.status, 200);
    assert.deepEqual(
      detail.body.messages.map((message) => message.role),
      ['user', 'assistant'],
    );
    assert.equal(detail.body.runs[0].status, 'completed');
  });

  it('reports unknown run cancellation as false', async () => {
    const res = await jsonRequest<{ cancelled: boolean }>(baseUrl, '/api/runs/run-does-not-exist/cancel', {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.cancelled, false);
  });

  it('serves the SPA fallback for client routes', async () => {
    const res = await fetch(`${baseUrl}/alguma-rota-do-frontend`);
    const text = await res.text();
    assert.equal([200, 503].includes(res.status), true);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(text.includes('Diamind') || text.includes('Frontend ainda não compilado'), true);
  });
});
