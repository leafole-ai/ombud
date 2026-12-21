import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { listMemoryTopics, rememberInProject } from '../src/memory/memory-service.js';
import { loadInstructionBundle, loadScopedInstructions } from '../src/projects/instructions.js';
import { loadProjectConfig } from '../src/projects/project-config.js';
import { SnapshotService } from '../src/snapshots/snapshot-service.js';
import { createTempEnv, createTestApp, type TempEnv } from './helpers.js';
import { AUTHORIZED_ROOTS_SETTING_KEY } from '../src/security/workspace.js';

describe('rebranding compatibility (Ombud/Diamind legacy)', () => {
  let env: TempEnv;

  before(async () => {
    env = await createTempEnv();
  });

  after(async () => {
    await env.cleanup();
  });

  it('OMBUD_* env vars win over DIAMIND_* legacy fallbacks', () => {
    const both = loadConfig(
      {
        OMBUD_DATA_DIR: 'ombud-data',
        DIAMIND_DATA_DIR: 'legacy-data',
        DIAMIND_MAX_ITERATIONS: '7',
        OMBUD_TERMINAL_MODE: 'host',
        DIAMIND_TERMINAL_MODE: 'docker',
      },
      env.base,
    );
    assert.equal(both.dataDir, path.join(env.base, 'ombud-data'));
    assert.equal(both.maxIterations, 7);
    assert.equal(both.terminalMode, 'host');

    const legacyOnly = loadConfig({ DIAMIND_DATA_DIR: 'legacy-data', DIAMIND_TERMINAL_MODE: 'docker' }, env.base);
    assert.equal(legacyOnly.dataDir, path.join(env.base, 'legacy-data'));
    assert.equal(legacyOnly.terminalMode, 'docker');
    // Banco/cofre preservam nomes antigos para não perder sessões/chaves.
    assert.equal(path.basename(legacyOnly.dbPath), 'diamind.db');
    assert.equal(path.basename(legacyOnly.secretKeyPath), '.diamind.key');
  });

  it('ombud.json wins over legacy diamind.json; legacy still loads alone', async () => {
    const dir = path.join(env.base, 'cfg-rebrand');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'diamind.json'), JSON.stringify({ name: 'legado' }), 'utf8');
    await fs.writeFile(path.join(dir, 'ombud.json'), JSON.stringify({ name: 'novo' }), 'utf8');
    const both = await loadProjectConfig(dir);
    assert.equal(both?.config.name, 'novo');
    assert.match(both?.path ?? '', /ombud\.json$/);

    await fs.rm(path.join(dir, 'ombud.json'));
    const legacy = await loadProjectConfig(dir);
    assert.equal(legacy?.config.name, 'legado');
    assert.match(legacy?.path ?? '', /diamind\.json$/);
  });

  it('global instructions prefer ~/.ombud and fall back to ~/.diamind', async () => {
    const home = path.join(env.base, 'home-rebrand');
    await fs.mkdir(path.join(home, '.diamind'), { recursive: true });
    await fs.writeFile(path.join(home, '.diamind', 'AGENTS.md'), 'GLOBAL-LEGADO\n', 'utf8');

    const legacyBundle = await loadInstructionBundle(env.workspace, home);
    assert.match(legacyBundle.text, /GLOBAL-LEGADO/);

    await fs.mkdir(path.join(home, '.ombud'), { recursive: true });
    await fs.writeFile(path.join(home, '.ombud', 'OMBUD.md'), 'GLOBAL-NOVO\n', 'utf8');
    const newBundle = await loadInstructionBundle(env.workspace, home);
    assert.match(newBundle.text, /GLOBAL-NOVO/);
    assert.equal(newBundle.text.includes('GLOBAL-LEGADO'), false);
  });

  it('OMBUD.md scoped instructions load after legacy DIAMIND.md', async () => {
    const sub = path.join(env.workspace, 'sub-rebrand');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, 'DIAMIND.md'), 'SUB-LEGADO\n', 'utf8');
    await fs.writeFile(path.join(sub, 'OMBUD.md'), 'SUB-NOVO\n', 'utf8');
    const scoped = await loadScopedInstructions(env.workspace, 'sub-rebrand');
    assert.ok(scoped.text.indexOf('SUB-LEGADO') >= 0);
    assert.ok(scoped.text.indexOf('SUB-NOVO') > scoped.text.indexOf('SUB-LEGADO'));
  });

  it('legacy project memory is read and copied forward on write (non-destructive)', async () => {
    await fs.mkdir(path.join(env.workspace, '.diamind', 'memory'), { recursive: true });
    await fs.writeFile(path.join(env.workspace, '.diamind', 'memory', 'old.md'), '# Memória: old\n\nfato legado\n', 'utf8');

    const topics = await listMemoryTopics(env.workspace);
    assert.equal(topics.some((topic) => topic.topic === 'old'), true);

    const remembered = await rememberInProject(env.workspace, { topic: 'old', content: 'fato novo' });
    assert.equal(remembered.added, true);
    const migrated = await fs.readFile(path.join(env.workspace, '.ombud', 'memory', 'old.md'), 'utf8');
    assert.match(migrated, /fato legado/);
    assert.match(migrated, /fato novo/);
    const legacyUnchanged = await fs.readFile(path.join(env.workspace, '.diamind', 'memory', 'old.md'), 'utf8');
    assert.equal(legacyUnchanged.includes('fato novo'), false);
  });

  it('legacy checkpoints in .diamind/snapshots remain listable and undoable', async () => {
    const file = path.join(env.workspace, 'rebrand-a.txt');
    await fs.writeFile(file, 'v1\n', 'utf8');
    const service = new SnapshotService();
    const draft = await service.begin({ workspaceRoot: env.workspace, sessionId: 'rebrand-session', runId: 'run-1' });
    await fs.writeFile(file, 'v2\n', 'utf8');
    const checkpoint = await service.finalize(env.workspace, draft);
    assert.ok(checkpoint);
    await fs.stat(path.join(env.workspace, '.ombud', 'snapshots', 'index.json'));

    // Simula uma instalação antiga: move o armazenamento para o diretório legado.
    await fs.mkdir(path.join(env.workspace, '.diamind'), { recursive: true });
    await fs.rename(path.join(env.workspace, '.ombud', 'snapshots'), path.join(env.workspace, '.diamind', 'snapshots'));

    const listed = await service.list(env.workspace, 'rebrand-session');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].checkpoint.id, checkpoint.id);

    const undone = await service.undo(env.workspace, 'rebrand-session');
    assert.ok(undone);
    assert.deepEqual(undone.conflicts, []);
    assert.equal(await fs.readFile(file, 'utf8'), 'v1\n');
  });

  it('explicitly authorized roots persist across app restarts', async () => {
    const env2 = await createTempEnv();
    const extra = path.join(env2.base, 'proj-root');
    await fs.mkdir(extra, { recursive: true });

    const app1 = await createTestApp(env2);
    try {
      const canonical = await app1.workspacePolicy.addAuthorizedRoot(extra);
      app1.settings.setJson(AUTHORIZED_ROOTS_SETTING_KEY, app1.workspacePolicy.getAdditionalRoots());
      assert.equal(await app1.workspacePolicy.authorize(canonical), await fs.realpath(extra));
    } finally {
      await app1.close();
    }

    const app2 = await createTestApp(env2);
    try {
      assert.equal(app2.workspacePolicy.getAdditionalRoots().length, 1);
      assert.equal(await app2.workspacePolicy.authorize(extra), await fs.realpath(extra));
    } finally {
      await app2.close();
      await env2.cleanup();
    }
  });
});
