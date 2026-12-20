import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createDiamindApp } from '../src/app.js';
import type { DiamindApp } from '../src/app.js';
import { createTempEnv, testConfig, type TempEnv } from './helpers.js';

describe('sessions and persistence', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let config: ReturnType<typeof testConfig>;

  before(async () => {
    env = await createTempEnv();
    config = testConfig(env);
    app = await createDiamindApp({ config, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('creates, lists, updates and persists sessions in SQLite', async () => {
    const workspacePath = await app.workspacePolicy.authorize('demo');
    const session = app.sessionService.create({ workspacePath, title: 'Primeira conversa' });
    assert.ok(session.id);
    assert.equal(app.sessionService.list().length, 1);
    assert.equal(app.sessionService.list()[0].workspaceName, 'demo');

    app.sessionService.addMessage({ sessionId: session.id, role: 'user', content: 'Olá' });
    app.sessionService.addMessage({ sessionId: session.id, role: 'assistant', content: 'Olá! Como posso ajudar?' });
    app.sessionService.addMessage({
      sessionId: session.id,
      role: 'tool',
      content: '{"ok":true}',
      toolCallId: 'call_1',
      name: 'project.inspect',
    });

    const messages = app.sessionService.getMessages(session.id);
    assert.equal(messages.length, 3);
    assert.deepEqual(
      messages.map((message) => message.role),
      ['user', 'assistant', 'tool'],
    );

    const renamed = app.sessionService.update(session.id, { title: 'Renomeada' });
    assert.equal(renamed.title, 'Renomeada');

    const otherRoot = path.join(env.workspacesRoot, 'other');
    await fs.mkdir(otherRoot, { recursive: true });
    const otherWorkspacePath = await app.workspacePolicy.authorize('other');
    assert.throws(
      () => app.sessionService.update(session.id, { workspacePath: otherWorkspacePath }),
      (error: unknown) => (error as { code?: string }).code === 'SESSION_HAS_MESSAGES',
    );

    // Reabre o mesmo banco em uma nova instância da aplicação.
    await app.close();
    app = await createDiamindApp({ config, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    const reopened = app.sessionService.require(session.id);
    assert.equal(reopened.title, 'Renomeada');
    assert.equal(app.sessionService.getMessages(session.id).length, 3);
  });

  it('marks interrupted runs and deletes sessions with cascade', () => {
    const workspacePath = app.sessionService.list()[0].workspacePath;
    const session = app.sessionService.create({ workspacePath });
    app.runStore.createRun({ id: 'run-interrupted', sessionId: session.id, providerId: null, providerName: 'Fake', model: 'fake' });
    app.runStore.createToolExecution({ id: 'tool-1', runId: 'run-interrupted', sessionId: session.id, toolName: 'project.inspect', arguments: '{}' });

    assert.equal(app.runStore.markInterruptedRuns(), 1);
    assert.equal(app.runStore.listRuns(session.id)[0].status, 'cancelled');
    assert.equal(app.runStore.listToolExecutions(session.id)[0].status, 'failed');

    app.sessionService.addMessage({ sessionId: session.id, role: 'user', content: 'apagar' });
    assert.equal(app.sessionService.delete(session.id), true);
    assert.equal(app.sessionService.get(session.id), undefined);
    assert.equal(app.sessionService.messageCount(session.id), 0);
    assert.equal(app.runStore.listRuns(session.id).length, 0);
  });
});
