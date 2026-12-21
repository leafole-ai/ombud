import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { loadAgentDefinitions } from '../src/agents/agent-definitions.js';
import { JsonRunCollector } from '../src/cli/render.js';
import { executeTurn } from '../src/cli/repl.js';
import { discoverSkills, loadSkill } from '../src/skills/skill-service.js';
import {
  ScriptedAdapter,
  createProviderViaService,
  createTempEnv,
  createTestApp,
  textResponse,
  toolResponse,
  type TempEnv,
} from './helpers.js';

describe('phase 5: project filters and structured non-interactive output', () => {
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

  it('diamind.json agents/skills lists filter available definitions', async () => {
    await fs.mkdir(path.join(demoRoot, '.diamind', 'skills', 'alpha'), { recursive: true });
    await fs.mkdir(path.join(demoRoot, '.diamind', 'skills', 'beta'), { recursive: true });
    await fs.writeFile(path.join(demoRoot, '.diamind', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha\n---\nAlpha.\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, '.diamind', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: Beta\n---\nBeta.\n', 'utf8');
    await fs.writeFile(
      path.join(demoRoot, 'diamind.json'),
      JSON.stringify({ agents: ['explore'], skills: ['alpha'] }),
      'utf8',
    );
    try {
      const { agents } = await loadAgentDefinitions(demoRoot, path.join(env.base, 'no-home'));
      assert.deepEqual(agents.map((agent) => agent.name), ['explore']);
      const skills = await discoverSkills(demoRoot, path.join(env.base, 'no-home'));
      assert.deepEqual(skills.map((skill) => skill.name), ['alpha']);
      assert.equal(await loadSkill(demoRoot, 'beta', path.join(env.base, 'no-home')), null);
      assert.ok(await loadSkill(demoRoot, 'alpha', path.join(env.base, 'no-home')));
    } finally {
      await fs.rm(path.join(demoRoot, 'diamind.json'), { force: true });
    }
  });

  it('executeTurn with JsonRunCollector produces structured result data', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('filesystem.read', { path: 'notes.txt' }),
      textResponse('resumo estruturado final'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const session = app.sessionService.create({ workspacePath: demoRoot });
    const collector = new JsonRunCollector();
    const outcome = await executeTurn({
      app,
      sessionId: session.id,
      content: 'Leia notes.txt',
      renderer: collector,
      requestPermission: async () => true,
    });
    assert.equal(outcome, 'completed');
    assert.ok(collector.runId);
    assert.equal(collector.sessionId, session.id);
    assert.equal(collector.finalText, 'resumo estruturado final');
    assert.equal(collector.tools.length, 1);
    assert.equal(collector.tools[0].name, 'filesystem.read');
    assert.equal(collector.tools[0].ok, true);
  });
});
