import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { loadInstructionBundle, loadScopedInstructions } from '../src/projects/instructions.js';
import { intersectAllowedCommands, loadProjectConfig } from '../src/projects/project-config.js';
import { PermissionPolicy, defaultPermissions } from '../src/permissions/permissions.js';
import { SnapshotService } from '../src/snapshots/snapshot-service.js';
import {
  ScriptedAdapter,
  createProviderViaService,
  createTempEnv,
  createTestApp,
  errorCode,
  makeToolContext,
  textResponse,
  toolResponse,
  type TempEnv,
} from './helpers.js';

describe('phase 1: permissions, modes, project config, instructions, snapshots', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    demoRoot = await app.workspacePolicy.authorize('demo');
    await fs.writeFile(path.join(demoRoot, 'notes.txt'), 'hello\n', 'utf8');
    await fs.mkdir(path.join(demoRoot, 'sub', 'deeper'), { recursive: true });
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('plan mode blocks writes and terminal execution in the backend, allows reads', async () => {
    const { ctx } = makeToolContext(app, demoRoot, { mode: 'plan' });
    const read = await app.toolRegistry.execute('filesystem.read', JSON.stringify({ path: 'notes.txt' }), ctx);
    assert.equal(read.ok, true);

    const write = await app.toolRegistry.execute('filesystem.write', JSON.stringify({ path: 'plan-output.txt', content: 'x' }), ctx);
    assert.equal(write.ok, false);
    assert.equal((write.result.error as { code?: string }).code, 'PERMISSION_DENIED_MODE');
    await assert.rejects(fs.stat(path.join(demoRoot, 'plan-output.txt')));

    const exec = await app.toolRegistry.execute('terminal.execute', JSON.stringify({ command: 'node --version' }), ctx);
    assert.equal(exec.ok, false);
    assert.equal((exec.result.error as { code?: string }).code, 'PERMISSION_DENIED_MODE');
  });

  it('plan mode agent run cannot create files even when the model tries', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('filesystem.write', { path: 'should-not-exist.txt', content: 'nope' }),
      textResponse('Plano: criar should-not-exist.txt após aprovação.'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);
    const session = app.sessionService.create({ workspacePath: demoRoot });
    await app.agentService.run({
      sessionId: session.id,
      userContent: 'Planeje criar um arquivo',
      emit: () => undefined,
      mode: 'plan',
      requestPermission: async () => true,
    });
    assert.equal(adapter.calls.length, 2);
    assert.match(adapter.calls[0].messages[0]?.content ?? '', /PLAN MODE/);
    await assert.rejects(fs.stat(path.join(demoRoot, 'should-not-exist.txt')));
    const executions = app.runStore.listToolExecutions(session.id);
    assert.equal(executions[0].status, 'failed');
    assert.match(executions[0].result ?? '', /PERMISSION_DENIED_MODE/);
  });

  it('permissions deny and ask (unapproved) block tools before execution', async () => {
    const denyCtx = makeToolContext(app, demoRoot, {
      permissions: new PermissionPolicy({ 'filesystem.write': 'deny' }),
    }).ctx;
    const denied = await app.toolRegistry.execute('filesystem.write', JSON.stringify({ path: 'denied.txt', content: 'x' }), denyCtx);
    assert.equal(denied.ok, false);
    assert.equal((denied.result.error as { code?: string }).code, 'PERMISSION_DENIED');
    await assert.rejects(fs.stat(path.join(demoRoot, 'denied.txt')));

    const askCtx = makeToolContext(app, demoRoot, { requestPermission: async () => false }).ctx;
    const unapproved = await app.toolRegistry.execute('filesystem.write', JSON.stringify({ path: 'unapproved.txt', content: 'x' }), askCtx);
    assert.equal(unapproved.ok, false);
    assert.equal((unapproved.result.error as { code?: string }).code, 'PERMISSION_DENIED_BY_USER');
    await assert.rejects(fs.stat(path.join(demoRoot, 'unapproved.txt')));
  });

  it('permission allow never bypasses mandatory sensitive-file protection', async () => {
    const { ctx } = makeToolContext(app, demoRoot, {
      permissions: new PermissionPolicy({ 'filesystem.write': 'allow' }),
    });
    const result = await app.toolRegistry.execute('filesystem.write', JSON.stringify({ path: '.env', content: 'SECRET=1' }), ctx);
    assert.equal(result.ok, false);
    assert.equal((result.result.error as { code?: string }).code, 'SENSITIVE_FILE');
  });

  it('project permission rules can only tighten defaults', () => {
    const policy = defaultPermissions();
    const ignored = policy.applyProjectRules({ 'filesystem.write': 'allow', 'filesystem.read': 'deny' });
    assert.deepEqual(ignored, ['filesystem.write']);
    assert.equal(policy.get('filesystem.write'), 'ask');
    assert.equal(policy.get('filesystem.read'), 'deny');
  });

  it('loads and validates diamind.json', async () => {
    const dir = path.join(env.base, 'cfg-valid');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'diamind.json'),
      JSON.stringify({ name: 'Demo', mode: 'plan', permissions: { 'terminal.execute': 'deny' }, limits: { maxIterations: 5 } }),
      'utf8',
    );
    const loaded = await loadProjectConfig(dir);
    assert.equal(loaded?.config.name, 'Demo');
    assert.equal(loaded?.config.mode, 'plan');
    assert.equal(loaded?.config.limits?.maxIterations, 5);

    assert.equal(await loadProjectConfig(path.join(env.base, 'cfg-missing')), null);

    const badJson = path.join(env.base, 'cfg-bad');
    await fs.mkdir(badJson, { recursive: true });
    await fs.writeFile(path.join(badJson, 'diamind.json'), '{oops', 'utf8');
    await assert.rejects(loadProjectConfig(badJson), (error: unknown) => errorCode(error) === 'PROJECT_CONFIG_INVALID');

    const badSchema = path.join(env.base, 'cfg-schema');
    await fs.mkdir(badSchema, { recursive: true });
    await fs.writeFile(path.join(badSchema, 'diamind.json'), JSON.stringify({ campoDesconhecido: 1 }), 'utf8');
    await assert.rejects(loadProjectConfig(badSchema), (error: unknown) => errorCode(error) === 'PROJECT_CONFIG_INVALID');

    const badLimits = path.join(env.base, 'cfg-limits');
    await fs.mkdir(badLimits, { recursive: true });
    await fs.writeFile(
      path.join(badLimits, 'diamind.json'),
      JSON.stringify({ limits: { compactThresholdPercent: 90, criticalThresholdPercent: 80 } }),
      'utf8',
    );
    await assert.rejects(loadProjectConfig(badLimits), (error: unknown) => errorCode(error) === 'PROJECT_CONFIG_INVALID');
  });

  it('intersects project allowed commands with the global allowlist', () => {
    assert.deepEqual(intersectAllowedCommands(['node', 'npm', 'git'], ['npm', 'rm', 'git']), ['npm', 'git']);
    assert.deepEqual(intersectAllowedCommands(['node', 'npm']), ['node', 'npm']);
  });

  it('loads global/project instructions with precedence and scoped local instructions', async () => {
    const home = path.join(env.base, 'home');
    await fs.mkdir(path.join(home, '.diamind'), { recursive: true });
    await fs.writeFile(path.join(home, '.diamind', 'AGENTS.md'), 'GLOBALMARKER global instruction\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, 'AGENTS.md'), 'ROOTAGENTS root agents\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, 'DIAMIND.md'), 'ROOTDIAMIND root diamind\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, 'sub', 'DIAMIND.md'), 'SUBMARKER sub instruction\n', 'utf8');

    const bundle = await loadInstructionBundle(demoRoot, home);
    const globalIndex = bundle.text.indexOf('GLOBALMARKER');
    const agentsIndex = bundle.text.indexOf('ROOTAGENTS');
    const diamindIndex = bundle.text.indexOf('ROOTDIAMIND');
    assert.ok(globalIndex >= 0 && agentsIndex > globalIndex && diamindIndex > agentsIndex);
    assert.equal(bundle.text.includes('SUBMARKER'), false);

    const scoped = await loadScopedInstructions(demoRoot, 'sub');
    assert.match(scoped.text, /SUBMARKER/);
    assert.equal(scoped.text.includes('ROOTAGENTS'), false);

    const deeper = await loadScopedInstructions(demoRoot, 'sub/deeper');
    assert.match(deeper.text, /SUBMARKER/);
  });

  it('snapshots support undo/redo/rewind and detect external conflicts', async () => {
    const snapshots = new SnapshotService();
    const aPath = path.join(demoRoot, 'snap-a.txt');
    const bPath = path.join(demoRoot, 'snap-b.txt');
    const cPath = path.join(demoRoot, 'snap-c.txt');
    await fs.writeFile(aPath, 'v1\n', 'utf8');
    await fs.writeFile(bPath, 'b1\n', 'utf8');
    await fs.rm(cPath, { force: true });

    const sessionId = 'snap-session';
    const draft = await snapshots.begin({ workspaceRoot: demoRoot, sessionId, runId: 'run-snap-1' });
    await fs.writeFile(aPath, 'v2\n', 'utf8');
    await fs.writeFile(cPath, 'c1\n', 'utf8');
    await fs.rm(bPath);
    const cp1 = await snapshots.finalize(demoRoot, draft);
    assert.ok(cp1);

    const undo1 = await snapshots.undo(demoRoot, sessionId);
    assert.ok(undo1);
    assert.equal(await fs.readFile(aPath, 'utf8'), 'v1\n');
    assert.equal(await fs.readFile(bPath, 'utf8'), 'b1\n');
    await assert.rejects(fs.stat(cPath));

    const redo1 = await snapshots.redo(demoRoot, sessionId);
    assert.ok(redo1);
    assert.equal(await fs.readFile(aPath, 'utf8'), 'v2\n');
    await assert.rejects(fs.stat(bPath));

    // Mudança externa após o checkpoint: conflito, sem sobrescrever.
    await fs.writeFile(aPath, 'external\n', 'utf8');
    const conflictUndo = await snapshots.undo(demoRoot, sessionId);
    assert.ok(conflictUndo);
    assert.equal(conflictUndo.conflicts.includes('snap-a.txt'), true);
    assert.equal(await fs.readFile(aPath, 'utf8'), 'external\n');

    // Resolve o conflito manualmente e desfaz com sucesso.
    await fs.writeFile(aPath, 'v2\n', 'utf8');
    const undo2 = await snapshots.undo(demoRoot, sessionId);
    assert.ok(undo2);
    assert.deepEqual(undo2.conflicts, []);
    assert.equal(await fs.readFile(aPath, 'utf8'), 'v1\n');

    // Novo checkpoint + rewind para antes do primeiro.
    await snapshots.redo(demoRoot, sessionId);
    const draft2 = await snapshots.begin({ workspaceRoot: demoRoot, sessionId, runId: 'run-snap-2' });
    await fs.writeFile(aPath, 'v9\n', 'utf8');
    const cp2 = await snapshots.finalize(demoRoot, draft2);
    assert.ok(cp2);
    const rewound = await snapshots.rewindTo(demoRoot, sessionId, cp1!.id);
    assert.ok(rewound);
    assert.deepEqual(rewound.conflicts, []);
    assert.equal(await fs.readFile(aPath, 'utf8'), 'v1\n');
    assert.equal(await fs.readFile(bPath, 'utf8'), 'b1\n');
    await assert.rejects(fs.stat(cPath));
  });
});
