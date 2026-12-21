import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { expandAllowedTools, findAgent, loadAgentDefinitions } from '../src/agents/agent-definitions.js';
import { HookService } from '../src/hooks/hook-service.js';
import { PermissionPolicy, defaultPermissions } from '../src/permissions/permissions.js';
import {
  ScriptedAdapter,
  createProviderViaService,
  createTempEnv,
  createTestApp,
  makeToolContext,
  textResponse,
  toolResponse,
  type TempEnv,
} from './helpers.js';

describe('phase 3: specialized agents, delegation, hooks', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    demoRoot = await app.workspacePolicy.authorize('demo');
    await fs.writeFile(path.join(demoRoot, 'notes.txt'), 'hello\n', 'utf8');
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('exposes builtin agents and expands tool patterns', async () => {
    const { agents } = await loadAgentDefinitions(demoRoot, path.join(env.base, 'no-home'));
    const names = agents.map((agent) => agent.name);
    assert.equal(names.includes('explore'), true);
    assert.equal(names.includes('reviewer'), true);
    assert.equal(names.includes('builder'), true);
    assert.equal(findAgent(agents, 'explore')?.mode, 'plan');
    assert.equal(findAgent(agents, 'builder')?.mode, 'build');

    const expanded = expandAllowedTools(['filesystem.*', 'project.inspect'], app.toolRegistry.names());
    assert.equal(expanded.has('filesystem.read'), true);
    assert.equal(expanded.has('terminal.execute'), false);
  });

  it('loads custom project agents and overrides builtins by name', async () => {
    await fs.mkdir(path.join(demoRoot, '.diamind', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(demoRoot, '.diamind', 'agents', 'reviewer.md'),
      ['---', 'name: reviewer', 'description: Revisor customizado', 'tools:', '  - filesystem.read', '  - filesystem.search', 'mode: plan', 'maxIterations: 4', '---', 'MARCADOR-REVIEWER-CUSTOM: revise com severidade.', ''].join('\n'),
      'utf8',
    );
    await fs.writeFile(path.join(demoRoot, '.diamind', 'agents', 'broken.md'), '---\nname: broken\n---\n', 'utf8');

    const { agents, warnings } = await loadAgentDefinitions(demoRoot, path.join(env.base, 'no-home'));
    const reviewer = findAgent(agents, 'reviewer');
    assert.match(reviewer?.instructions ?? '', /MARCADOR-REVIEWER-CUSTOM/);
    assert.deepEqual(reviewer?.allowedTools, ['filesystem.read', 'filesystem.search']);
    assert.equal(reviewer?.maxIterations, 4);
    assert.equal(warnings.some((warning) => warning.includes('broken.md')), true);
  });

  it('delegates to explore in an isolated child session and blocks its writes', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('agent.delegate', { agent: 'explore', task: 'investigue o projeto' }),
      toolResponse('filesystem.write', { path: 'explore-wrote.txt', content: 'bad' }),
      textResponse('Investiguei: apenas leitura, escrita bloqueada.'),
      textResponse('Delegação concluída.'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const session = app.sessionService.create({ workspacePath: demoRoot });
    await app.agentService.run({
      sessionId: session.id,
      userContent: 'Delegue a investigação',
      emit: () => undefined,
      requestPermission: async () => true,
    });

    await assert.rejects(fs.stat(path.join(demoRoot, 'explore-wrote.txt')));
    const child = app.sessionService.list().find((item) => item.title.startsWith('Agente explore'));
    assert.ok(child);
    const childExecutions = app.runStore.listToolExecutions(child.id);
    assert.equal(childExecutions.length, 1);
    assert.equal(childExecutions[0].status, 'failed');
    assert.match(childExecutions[0].result ?? '', /TOOL_NOT_ALLOWED_FOR_AGENT/);

    const parentTool = app.sessionService.getMessages(session.id).find((message) => message.role === 'tool');
    assert.ok(parentTool);
    assert.match(parentTool.content, /Investiguei: apenas leitura/);
    assert.match(parentTool.content, /"agent":"explore"/);
  });

  it('enforces delegation depth in the delegate tool', async () => {
    let calls = 0;
    const { ctx } = makeToolContext(app, demoRoot, { delegationDepth: 1 });
    const withHost: typeof ctx = {
      ...ctx,
      delegate: {
        delegate: async () => {
          calls += 1;
          return { ok: true };
        },
      },
    };
    const result = await app.toolRegistry.execute('agent.delegate', JSON.stringify({ agent: 'explore', task: 'x' }), withHost);
    assert.equal(result.ok, false);
    assert.equal((result.result.error as { code?: string }).code, 'DELEGATION_DEPTH_EXCEEDED');
    assert.equal(calls, 0);
  });

  it('hooks: block action vetoes before.tool via the registry', async () => {
    const hooksDir = path.join(env.base, 'hooks-ws');
    await fs.mkdir(hooksDir, { recursive: true });
    const hooks = new HookService(app.terminal);
    const ctx = {
      workspaceRoot: hooksDir,
      sessionId: 's-hooks',
      runId: 'r-hooks',
      signal: new AbortController().signal,
      permissions: defaultPermissions(),
    };
    await fs.writeFile(
      path.join(hooksDir, 'diamind.json'),
      JSON.stringify({
        hooks: {
          'before.tool': [{ type: 'block', reason: 'bloqueado pelo hook de teste', whenTool: 'filesystem.write' }],
          'session.start': [{ type: 'notify', message: 'sessão iniciada ({{tool}})' }],
        },
      }),
      'utf8',
    );

    const blocked = await hooks.beforeTool(ctx, { toolName: 'filesystem.write', title: 'Escrevendo x', args: { path: 'x.txt' } });
    assert.match(blocked.blockedReason ?? '', /bloqueado pelo hook/);
    const allowed = await hooks.beforeTool(ctx, { toolName: 'filesystem.read', title: 'Lendo x', args: { path: 'x.txt' } });
    assert.equal(allowed.blockedReason, undefined);
    const started = await hooks.executeEvent('session.start', ctx, {});
    assert.equal(started.notifications.some((message) => message.includes('sessão iniciada')), true);
  });

  it('hooks: command actions run through the terminal allowlist with permissions', async () => {
    const hooksDir = path.join(env.base, 'hooks-cmd');
    await fs.mkdir(path.join(hooksDir, 'scripts'), { recursive: true });
    await fs.writeFile(path.join(hooksDir, 'scripts', 'fmt.js'), "require('fs').appendFileSync('hooked.txt', 'fmt\\n');\n", 'utf8');
    await fs.writeFile(
      path.join(hooksDir, 'diamind.json'),
      JSON.stringify({ hooks: { 'after.write': [{ type: 'command', command: 'node scripts/fmt.js' }] } }),
      'utf8',
    );
    const hooks = new HookService(app.terminal);
    const allowCtx = {
      workspaceRoot: hooksDir,
      sessionId: 's-hooks',
      runId: 'r-hooks',
      signal: new AbortController().signal,
      permissions: new PermissionPolicy({ 'terminal.execute': 'allow' }),
    };
    const outcome = await hooks.executeEvent('after.write', allowCtx, { toolName: 'filesystem.write' });
    assert.equal(await fs.readFile(path.join(hooksDir, 'hooked.txt'), 'utf8'), 'fmt\n');
    assert.equal(outcome.notifications.some((message) => message.includes('exit 0')), true);

    const denyCtx = { ...allowCtx, permissions: new PermissionPolicy({ 'terminal.execute': 'deny' }) };
    await fs.rm(path.join(hooksDir, 'hooked.txt'));
    const denied = await hooks.executeEvent('after.write', denyCtx, { toolName: 'filesystem.write' });
    await assert.rejects(fs.stat(path.join(hooksDir, 'hooked.txt')));
    assert.equal(denied.notifications.some((message) => message.includes('deny')), true);
  });
});
