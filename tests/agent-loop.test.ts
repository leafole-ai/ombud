import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import type { AgentEvent } from '../src/agent/core/events.js';
import type { ChatRequest } from '../src/providers/types/index.js';
import {
  ScriptedAdapter,
  authError,
  createProviderViaService,
  createTempEnv,
  createTestApp,
  textResponse,
  toolResponse,
  type TempEnv,
} from './helpers.js';

async function setupEnvWithApp(): Promise<{ env: TempEnv; app: DiamindApp; demoRoot: string }> {
  const env = await createTempEnv();
  const app = await createTestApp(env);
  const demoRoot = await app.workspacePolicy.authorize('demo');
  await fs.mkdir(path.join(demoRoot, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(demoRoot, 'scripts', 'hello.js'), "console.log('hello-diamind');\n", 'utf8');
  await fs.writeFile(path.join(demoRoot, 'notes.txt'), 'first line\nsecond line\n', 'utf8');
  return { env, app, demoRoot };
}

function collectEvents(): { events: AgentEvent[]; emit: (event: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return {
    events,
    emit: (event) => {
      events.push(event);
    },
  };
}

describe('agent loop', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;

  before(async () => {
    const setup = await setupEnvWithApp();
    env = setup.env;
    app = setup.app;
    demoRoot = setup.demoRoot;
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('runs tool calling until a final answer and persists everything', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('project.inspect', {}),
      toolResponse('filesystem.list', { path: '.' }),
      textResponse('Inspecionei o projeto e listo os arquivos principais.'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath });
    const { events, emit } = collectEvents();

    await app.agentService.run({ sessionId: session.id, userContent: 'Inspecione o projeto', emit });

    assert.equal(adapter.calls.length, 3);
    assert.equal(events.some((event) => event.type === 'run_completed'), true);
    assert.equal(events.filter((event) => event.type === 'tool_started').length, 2);

    const secondMessages = adapter.calls[1].messages;
    assert.equal(secondMessages.some((message) => message.role === 'tool' && message.content.includes('"ok":true')), true);
    const thirdMessages = adapter.calls[2].messages;
    assert.equal(thirdMessages.filter((message) => message.role === 'tool').length, 2);

    const messages = app.sessionService.getMessages(session.id);
    assert.deepEqual(
      messages.map((message) => message.role),
      ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant'],
    );
    assert.equal(messages[messages.length - 1].content.includes('Inspecionei'), true);
    assert.equal(session.title, 'Nova conversa');
    assert.equal(app.sessionService.require(session.id).title.startsWith('Inspecione'), true);

    const runs = app.runStore.listRuns(session.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'completed');
    const executions = app.runStore.listToolExecutions(session.id);
    assert.deepEqual(
      executions.map((execution) => execution.toolName),
      ['project.inspect', 'filesystem.list'],
    );
    assert.equal(executions.every((execution) => execution.status === 'completed'), true);
  });

  it('creates files and executes commands through tools', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('filesystem.write', { path: 'src/created.ts', content: 'export const created = true;\n' }),
      toolResponse('terminal.execute', { command: 'node scripts/hello.js' }),
      textResponse('Arquivo criado e comando executado com sucesso.'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath });
    const { events, emit } = collectEvents();
    await app.agentService.run({ sessionId: session.id, userContent: 'Crie um arquivo e rode o script', emit, requestPermission: async () => true });

    assert.equal(events.some((event) => event.type === 'run_completed'), true);
    assert.equal(await fs.readFile(path.join(demoRoot, 'src/created.ts'), 'utf8'), 'export const created = true;\n');
    const executions = app.runStore.listToolExecutions(session.id);
    assert.equal(executions.length, 2);
    assert.equal(JSON.parse(executions[1].result ?? '{}').stdout.includes('hello-diamind'), true);
  });

  it('continues after a failed tool call', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('filesystem.read', { path: 'missing.txt' }),
      textResponse('O arquivo não existe neste workspace.'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath });
    const { events, emit } = collectEvents();
    await app.agentService.run({ sessionId: session.id, userContent: 'Leia missing.txt', emit });

    assert.equal(events.some((event) => event.type === 'run_completed'), true);
    const executions = app.runStore.listToolExecutions(session.id);
    assert.equal(executions[0].status, 'failed');
    assert.equal(JSON.parse(executions[0].result ?? '{}').error.code, 'FILE_NOT_FOUND');
    assert.equal(app.runStore.listRuns(session.id)[0].status, 'completed');
  });

  it('reports provider failures clearly', async () => {
    const adapter = new ScriptedAdapter([authError()]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath });
    const { events, emit } = collectEvents();
    await app.agentService.run({ sessionId: session.id, userContent: 'Olá', emit });

    const failed = events.find((event) => event.type === 'run_failed');
    assert.ok(failed && failed.type === 'run_failed');
    assert.equal(failed.code, 'PROVIDER_AUTH_ERROR');
    const messages = app.sessionService.getMessages(session.id);
    assert.equal(messages[messages.length - 1].content.includes('Não consegui concluir'), true);
    assert.equal(app.runStore.listRuns(session.id)[0].status, 'failed');
  });

  it('respects the iteration limit', async () => {
    const original = app.config.maxIterations;
    app.config.maxIterations = 2;
    try {
      const adapter = new ScriptedAdapter([toolResponse('filesystem.list', { path: '.' })]);
      adapter.registerOn(app);
      await createProviderViaService(app);

      const workspacePath = await app.workspacePolicy.authorize('demo');
      const session = app.sessionService.create({ workspacePath });
      const { events, emit } = collectEvents();
      await app.agentService.run({ sessionId: session.id, userContent: 'Liste repetidamente', emit });

      assert.equal(adapter.calls.length, 2);
      const failed = events.find((event) => event.type === 'run_failed');
      assert.ok(failed && failed.type === 'run_failed');
      assert.equal(failed.code, 'ITERATION_LIMIT');
      assert.equal(app.runStore.listRuns(session.id)[0].status, 'failed');
    } finally {
      app.config.maxIterations = original;
    }
  });

  it('cancels a running provider request', async () => {
    const adapter = new ScriptedAdapter([
      async (request: ChatRequest) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath });
    const { events, emit: collect } = collectEvents();
    const emit = (event: AgentEvent): void => {
      collect(event);
      if (event.type === 'run_started') app.agentService.cancel(event.runId);
    };

    await app.agentService.run({ sessionId: session.id, userContent: 'Tarefa longa', emit });

    assert.equal(events.some((event) => event.type === 'run_cancelled'), true);
    const messages = app.sessionService.getMessages(session.id);
    assert.equal(messages[messages.length - 1].content, 'Execução cancelada pelo usuário.');
    assert.equal(app.runStore.listRuns(session.id)[0].status, 'cancelled');
  });

  it('applies model overrides without changing the stored provider', async () => {
    const adapter = new ScriptedAdapter([textResponse('ok com override')]);
    adapter.registerOn(app);
    await createProviderViaService(app);
    app.agentService.setProviderOverrides({ modelId: 'override-model' });
    try {
      const workspacePath = await app.workspacePolicy.authorize('demo');
      const session = app.sessionService.create({ workspacePath });
      await app.agentService.run({ sessionId: session.id, userContent: 'Olá', emit: () => undefined });
      assert.equal(adapter.configs[0]?.modelId, 'override-model');
      assert.equal(app.providerService.getResolved().modelId, 'fake-model');
    } finally {
      app.agentService.setProviderOverrides({ modelId: null });
    }
  });

  it('rejects running twice in the same session', async () => {
    const adapter = new ScriptedAdapter([
      async (request: ChatRequest) =>
        new Promise((resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath });
    let startedRunId = '';
    const first = app.agentService.run({
      sessionId: session.id,
      userContent: 'Primeira',
      emit: (event) => {
        if (event.type === 'run_started') startedRunId = event.runId;
      },
    });
    // Aguarda a primeira execução registrar-se.
    for (let attempt = 0; attempt < 50 && !startedRunId; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(startedRunId);
    await assert.rejects(
      app.agentService.run({ sessionId: session.id, userContent: 'Segunda', emit: () => undefined }),
      (error: unknown) => (error as { code?: string }).code === 'SESSION_BUSY',
    );
    app.agentService.cancel(startedRunId);
    await first;
  });
});
