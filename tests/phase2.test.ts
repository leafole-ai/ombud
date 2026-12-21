import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import type { ProviderMessage } from '../src/providers/types/index.js';
import { buildContextReport, compressContext, estimateMessagesTokens, level1Compact } from '../src/agent/context/compression.js';
import { extractSessionState, verifyStatePreservation } from '../src/agent/context/session-state.js';
import { estimateTokens } from '../src/agent/context/token-estimate.js';
import {
  clearMemory,
  listMemoryTopics,
  rememberInProject,
  searchMemory,
  slugifyTopic,
} from '../src/memory/memory-service.js';
import { discoverSkills, loadSkill } from '../src/skills/skill-service.js';
import {
  ScriptedAdapter,
  authError,
  createProviderViaService,
  createTempEnv,
  createTestApp,
  makeToolContext,
  textResponse,
  type TempEnv,
} from './helpers.js';

const OBJECTIVE = 'Implementar autenticação com sessões no servidor';
const CONSTRAINT = 'Não pode modificar arquivos fora do workspace';
const PENDING = 'TODO: adicionar testes de login';

function seedLongSession(app: DiamindApp, workspacePath: string, fillerCount = 6): string {
  const session = app.sessionService.create({ workspacePath });
  app.sessionService.addMessage({ sessionId: session.id, role: 'user', content: OBJECTIVE });
  app.sessionService.addMessage({ sessionId: session.id, role: 'user', content: CONSTRAINT });
  app.sessionService.addMessage({
    sessionId: session.id,
    role: 'assistant',
    content: `Decidimos usar sessões assinadas.\n${PENDING}`,
    toolCalls: [{ id: 'seed-call', name: 'filesystem.read', arguments: JSON.stringify({ path: 'notes.txt' }) }],
  });
  for (let index = 0; index < fillerCount; index++) {
    app.sessionService.addMessage({
      sessionId: session.id,
      role: 'tool',
      content: JSON.stringify({ ok: true, path: 'notes.txt', content: `conteúdo repetido ${index} ${'x'.repeat(600)}` }),
      toolCallId: `seed-call-${index}`,
      name: 'filesystem.read',
    });
  }
  return session.id;
}

function compactionJsonResponse(): string {
  return JSON.stringify({
    summary: `## Estado preservado (resumo-compactado-teste)\nObjetivo: ${OBJECTIVE}\nRestrição: ${CONSTRAINT}\nPendente: ${PENDING}`,
    state: {
      objective: OBJECTIVE,
      currentTask: 'continuar a implementação',
      decisions: ['Decidimos usar sessões assinadas.'],
      constraints: [CONSTRAINT],
      completedTasks: ['filesystem.read: notes.txt'],
      pendingTasks: [PENDING],
      knownIssues: [],
      filesTouched: ['notes.txt'],
      keyFacts: ['Decidimos usar sessões assinadas.'],
    },
  });
}

describe('phase 2: context, memory, skills', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    demoRoot = await app.workspacePolicy.authorize('demo');
    await fs.writeFile(path.join(demoRoot, 'notes.txt'), 'hello notes\n', 'utf8');
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('estimates tokens conservatively and reports usage percent', () => {
    assert.equal(estimateTokens(''), 0);
    assert.ok(estimateTokens('a'.repeat(320)) >= 100);
    const report = buildContextReport({
      messages: [{ role: 'user', content: 'x'.repeat(3200) }],
      systemTokens: 100,
      config: { ...app.config, contextWindowTokens: 1000, compactThresholdPercent: 75, criticalThresholdPercent: 90 },
    });
    assert.equal(report.windowTokens, 1000);
    assert.ok(report.percent > 100);
    assert.equal(report.breakdown.userTokens > 0, true);
  });

  it('level 1 compaction dedupes repeats and preserves tool-call pairing', () => {
    const long = JSON.stringify({ ok: true, path: 'a.txt', content: 'x'.repeat(4_000) });
    const messages: ProviderMessage[] = [
      { role: 'user', content: 'leia o arquivo' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'filesystem.read', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', toolCallId: 'c1', name: 'filesystem.read', content: long },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'filesystem.read', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', toolCallId: 'c2', name: 'filesystem.read', content: long },
      { role: 'user', content: 'continue' },
    ];
    const compacted = level1Compact(messages);
    const callIds = compacted.flatMap((message) => message.toolCalls?.map((call) => call.id) ?? []);
    const resultIds = compacted.filter((message) => message.role === 'tool').map((message) => message.toolCallId);
    assert.deepEqual(resultIds.sort(), callIds.sort());
    assert.match(compacted[2].content, /_compacted/);
    assert.ok(estimateMessagesTokens(compacted) < estimateMessagesTokens(messages));
  });

  it('extracts structured state and verifies preservation', () => {
    const sessionId = seedLongSession(app, demoRoot, 2);
    const messages = app.sessionService.getMessages(sessionId).map((message) => ({
      role: message.role,
      content: message.content,
      toolCalls: message.toolCalls ?? undefined,
      toolCallId: message.toolCallId ?? undefined,
      name: message.name ?? undefined,
    })) as ProviderMessage[];
    const state = extractSessionState(messages);
    assert.match(state.objective, /autenticação com sessões/);
    assert.equal(state.constraints.some((item) => item.includes('Não pode modificar')), true);
    assert.equal(state.pendingTasks.some((item) => item.includes('TODO')), true);
    assert.equal(state.filesTouched.includes('notes.txt'), true);

    assert.equal(verifyStatePreservation(state, state).ok, true);
    const tampered = { ...state, objective: 'Objetivo completamente diferente sobre outra coisa', constraints: [] };
    const verification = verifyStatePreservation(state, tampered);
    assert.equal(verification.ok, false);
    assert.ok(verification.issues.length >= 2);
  });

  it('memory remembers with dedupe, searches, clears and sanitizes topics', async () => {
    const first = await rememberInProject(demoRoot, { topic: 'Architecture', content: 'O servidor usa SQLite local.', source: 'teste' });
    assert.equal(first.added, true);
    assert.equal(first.topic, 'architecture');
    const dup = await rememberInProject(demoRoot, { topic: 'architecture', content: 'O servidor usa SQLite local.' });
    assert.equal(dup.added, false);

    const topics = await listMemoryTopics(demoRoot);
    assert.equal(topics.some((topic) => topic.topic === 'architecture'), true);
    const found = await searchMemory(demoRoot, 'sqlite');
    assert.equal(found.length >= 1, true);
    assert.match(found[0].preview, /SQLite/);

    assert.equal(slugifyTopic('../evil'), 'evil');
    await rememberInProject(demoRoot, { topic: '../evil', content: 'conteúdo seguro' });
    await fs.stat(path.join(demoRoot, '.diamind', 'memory', 'evil.md'));

    const removed = await clearMemory(demoRoot, 'architecture');
    assert.equal(removed.length, 1);
    assert.equal((await searchMemory(demoRoot, 'SQLite local')).length, 0);
  });

  it('discovers skills with project override and loads on demand', async () => {
    const home = path.join(env.base, 'home2');
    await fs.mkdir(path.join(home, '.diamind', 'skills', 'code-review'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.diamind', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Revisão global\n---\nVersão global.\n',
      'utf8',
    );
    await fs.mkdir(path.join(demoRoot, '.diamind', 'skills', 'code-review'), { recursive: true });
    await fs.writeFile(
      path.join(demoRoot, '.diamind', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Revisão do projeto\n---\n# Revisão\nMARCADOR-PROJETO: revise diffs com testes.\n',
      'utf8',
    );

    const skills = await discoverSkills(demoRoot, home);
    const codeReview = skills.find((skill) => skill.name === 'code-review');
    assert.equal(codeReview?.description, 'Revisão do projeto');
    assert.equal(codeReview?.scope, 'project');

    const loaded = await loadSkill(demoRoot, 'code-review', home);
    assert.match(loaded?.instructions ?? '', /MARCADOR-PROJETO/);

    const { ctx } = makeToolContext(app, demoRoot);
    const viaTool = await app.toolRegistry.execute('skill.load', JSON.stringify({ name: 'code-review' }), ctx);
    assert.equal(viaTool.ok, true);
    assert.match(String(viaTool.result.instructions), /MARCADOR-PROJETO/);

    const missing = await app.toolRegistry.execute('skill.load', JSON.stringify({ name: 'inexistente' }), ctx);
    assert.equal(missing.ok, false);
    assert.equal((missing.result.error as { code?: string }).code, 'SKILL_NOT_FOUND');
  });

  it('auto-compacts via model, preserves critical info and original history', async () => {
    const adapter = new ScriptedAdapter([
      async (request) => {
        if ((request.messages[0]?.content ?? '').includes('compactador de contexto')) {
          return { content: compactionJsonResponse(), toolCalls: [], finishReason: 'stop' };
        }
        return textResponse('Continuo a partir do objetivo preservado.');
      },
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const original = { window: app.config.contextWindowTokens, compact: app.config.compactThresholdPercent, critical: app.config.criticalThresholdPercent };
    app.config.contextWindowTokens = 1000;
    app.config.compactThresholdPercent = 50;
    app.config.criticalThresholdPercent = 90;
    try {
      const sessionId = seedLongSession(app, demoRoot, 8);
      const beforeCount = app.sessionService.getMessages(sessionId).length;
      const events: Array<{ type: string }> = [];
      await app.agentService.run({
        sessionId,
        userContent: 'continue o objetivo',
        emit: (event) => {
          events.push(event);
        },
      });

      const compactedEvent = events.find((event) => event.type === 'context_compacted') as { level: number; degraded: boolean } | undefined;
      assert.ok(compactedEvent);
      assert.ok(compactedEvent.level >= 2);
      assert.equal(compactedEvent.degraded, false);

      const mainCall = [...adapter.calls].reverse().find((call) => !(call.messages[0]?.content ?? '').includes('compactador de contexto'));
      assert.ok(mainCall);
      assert.match(JSON.stringify(mainCall.messages), /resumo-compactado-teste/);
      assert.match(JSON.stringify(mainCall.messages), /autenticação com sessões/);

      const after = app.sessionService.getMessages(sessionId);
      assert.ok(after.length >= beforeCount + 2);
      assert.equal(after[0].content, OBJECTIVE);
    } finally {
      app.config.contextWindowTokens = original.window;
      app.config.compactThresholdPercent = original.compact;
      app.config.criticalThresholdPercent = original.critical;
    }
  });

  it('falls back to local compaction when the summarizer call fails', async () => {
    const adapter = new ScriptedAdapter([
      async (request) => {
        if ((request.messages[0]?.content ?? '').includes('compactador de contexto')) throw authError();
        return textResponse('Segui com o resumo local.');
      },
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const original = { window: app.config.contextWindowTokens, compact: app.config.compactThresholdPercent };
    app.config.contextWindowTokens = 1000;
    app.config.compactThresholdPercent = 50;
    try {
      const sessionId = seedLongSession(app, demoRoot, 8);
      const events: Array<{ type: string; degraded?: boolean }> = [];
      await app.agentService.run({
        sessionId,
        userContent: 'continue',
        emit: (event) => {
          events.push(event as { type: string; degraded?: boolean });
        },
      });
      const compactedEvent = events.find((event) => event.type === 'context_compacted');
      assert.ok(compactedEvent);
      assert.equal(compactedEvent.degraded, true);
      const messages = app.sessionService.getMessages(sessionId);
      assert.equal(messages[messages.length - 1].content, 'Segui com o resumo local.');
      assert.equal(messages[0].content, OBJECTIVE);
    } finally {
      app.config.contextWindowTokens = original.window;
      app.config.compactThresholdPercent = original.compact;
    }
  });

  it('manual compactSession persists a stored compaction used by later runs', async () => {
    const adapter = new ScriptedAdapter([
      async (request) => {
        if ((request.messages[0]?.content ?? '').includes('compactador de contexto')) {
          return { content: compactionJsonResponse(), toolCalls: [], finishReason: 'stop' };
        }
        return textResponse('Resposta após compactação manual.');
      },
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const sessionId = seedLongSession(app, demoRoot, 4);
    const result = await app.agentService.compactSession(sessionId, { force: true });
    assert.ok(result.level >= 2);
    assert.equal(result.degraded, false);

    const report = await app.agentService.getContextReport(sessionId);
    assert.ok(report.storedCompaction);
    assert.match(report.storedCompaction?.summaryText ?? '', /resumo-compactado-teste/);
    assert.ok(report.state);

    await app.agentService.run({ sessionId, userContent: 'continue daí', emit: () => undefined });
    const mainCall = [...adapter.calls].reverse().find((call) => !(call.messages[0]?.content ?? '').includes('compactador de contexto'));
    assert.match(mainCall?.messages[0]?.content ?? '', /resumo-compactado-teste/);
  });

  it('compressContext level 1 short-circuits below threshold', async () => {
    const result = await compressContext({
      messages: [{ role: 'user', content: 'olá' }],
      config: { ...app.config, contextWindowTokens: 128000, compactThresholdPercent: 75 },
      systemExtrasTokens: 10,
    });
    assert.equal(result.level, 1);
    assert.equal(result.degraded, false);
  });
});
