import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WorkspaceFS, WorkspacePolicy } from '../src/security/workspace.js';
import { createTempEnv, errorCode, type TempEnv } from './helpers.js';

describe('workspace security', () => {
  let env: TempEnv;
  let policy: WorkspacePolicy;
  let workspaceFs: WorkspaceFS;
  let demoRoot: string;

  before(async () => {
    env = await createTempEnv();
    policy = await WorkspacePolicy.create(env.workspacesRoot);
    demoRoot = await policy.authorize('demo');
    workspaceFs = new WorkspaceFS(demoRoot);
    await fs.writeFile(path.join(demoRoot, 'hello.txt'), 'hello world\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, '.env'), 'SECRET_TOKEN=abc123\n', 'utf8');
    await fs.writeFile(path.join(env.base, 'outside.txt'), 'outside\n', 'utf8');
    await fs.mkdir(path.join(env.base, 'outside-dir'), { recursive: true });
    await fs.writeFile(path.join(env.base, 'outside-dir', 'secret.txt'), 'secret\n', 'utf8');
  });

  after(async () => {
    await env.cleanup();
  });

  it('authorizes relative and absolute inside workspaces', async () => {
    assert.equal(await policy.authorize('demo'), demoRoot);
    assert.equal(await policy.authorize(demoRoot), demoRoot);
    assert.equal(await policy.authorize('.'), await fs.realpath(env.workspacesRoot));
  });

  it('rejects traversal and absolute outside workspaces', async () => {
    await assert.rejects(policy.authorize('../outside'), (error: unknown) => errorCode(error) === 'WORKSPACE_NOT_AUTHORIZED');
    await assert.rejects(policy.authorize(env.base), (error: unknown) => errorCode(error) === 'WORKSPACE_NOT_AUTHORIZED');
    await assert.rejects(policy.authorize(path.join(env.workspacesRoot, '..', 'outside')), (error: unknown) =>
      ['WORKSPACE_NOT_AUTHORIZED', 'WORKSPACE_NOT_FOUND'].includes(errorCode(error) ?? ''),
    );
  });

  it('blocks path traversal and absolute paths in file operations', async () => {
    await assert.rejects(workspaceFs.resolveFile('../outside.txt'), (error: unknown) =>
      ['PATH_TRAVERSAL_BLOCKED', 'PATH_OUTSIDE_WORKSPACE'].includes(errorCode(error) ?? ''),
    );
    await assert.rejects(workspaceFs.resolveFile('..\\outside.txt'), (error: unknown) =>
      ['PATH_TRAVERSAL_BLOCKED', 'PATH_OUTSIDE_WORKSPACE'].includes(errorCode(error) ?? ''),
    );
    await assert.rejects(workspaceFs.resolveFile('C:\\Windows\\win.ini'), (error: unknown) => errorCode(error) === 'ABSOLUTE_PATH_BLOCKED');
    await assert.rejects(workspaceFs.resolveFile(path.join(env.base, 'outside.txt')), (error: unknown) =>
      errorCode(error) === 'ABSOLUTE_PATH_BLOCKED',
    );
  });

  it('blocks sensitive files but allows .env.example', async () => {
    await assert.rejects(workspaceFs.resolveFile('.env'), (error: unknown) => errorCode(error) === 'SENSITIVE_FILE');
    await assert.rejects(workspaceFs.writeVerified('.env', 'X=1\n'), (error: unknown) => errorCode(error) === 'SENSITIVE_FILE');
    await assert.rejects(workspaceFs.writeVerified('config/credentials.json', '{}'), (error: unknown) => errorCode(error) === 'SENSITIVE_FILE');

    const result = await workspaceFs.writeVerified('.env.example', 'EXAMPLE=1\n');
    assert.equal(result.path, '.env.example');
    assert.equal(await fs.readFile(path.join(demoRoot, '.env.example'), 'utf8'), 'EXAMPLE=1\n');
  });

  it('writes atomically with verified sha256 and creates parents', async () => {
    const content = 'export const answer = 42;\n';
    const result = await workspaceFs.writeVerified('src/deep/answer.ts', content);
    assert.equal(result.created, true);
    assert.equal(result.path, 'src/deep/answer.ts');
    assert.equal(result.sha256, crypto.createHash('sha256').update(content, 'utf8').digest('hex'));
    assert.equal(await fs.readFile(path.join(demoRoot, 'src/deep/answer.ts'), 'utf8'), content);

    const replaced = await workspaceFs.writeVerified('src/deep/answer.ts', 'export const answer = 43;\n');
    assert.equal(replaced.created, false);
  });

  it('blocks symlink escapes for reading and writing', async (t) => {
    let linked = false;
    try {
      await fs.symlink(path.join(env.base, 'outside-dir'), path.join(demoRoot, 'link-out'), 'junction');
      linked = true;
    } catch {
      t.skip('symlinks indisponíveis neste ambiente');
      return;
    }
    assert.equal(linked, true);
    await assert.rejects(workspaceFs.resolveFile('link-out/secret.txt'), (error: unknown) => errorCode(error) === 'PATH_OUTSIDE_WORKSPACE');
    await assert.rejects(workspaceFs.writeVerified('link-out/new-file.txt', 'nope'), (error: unknown) =>
      ['PATH_OUTSIDE_WORKSPACE', 'INVALID_PATH'].includes(errorCode(error) ?? ''),
    );
    assert.equal(await fs.readFile(path.join(env.base, 'outside-dir', 'secret.txt'), 'utf8'), 'secret\n');
  });

  it('allows symlinks that stay inside the workspace', async (t) => {
    try {
      await fs.symlink(path.join(demoRoot, 'src/deep'), path.join(demoRoot, 'link-in'), 'junction');
    } catch {
      t.skip('symlinks indisponíveis neste ambiente');
      return;
    }
    const resolved = await workspaceFs.resolveFile('link-in/answer.ts');
    assert.equal(resolved, await fs.realpath(path.join(demoRoot, 'src/deep/answer.ts')));
  });

  it('supports explicitly authorized additional roots (e.g. the project root)', async () => {
    const extraRoot = path.join(env.base, 'explicit-project');
    await fs.mkdir(path.join(extraRoot, 'only-extra'), { recursive: true });
    await fs.writeFile(path.join(extraRoot, 'app.txt'), 'x', 'utf8');

    const policy2 = await WorkspacePolicy.create(env.workspacesRoot, [extraRoot]);
    assert.equal(policy2.getAdditionalRoots().length, 1);
    assert.equal(await policy2.authorize(extraRoot), await fs.realpath(extraRoot));
    assert.equal(await policy2.authorize('only-extra'), await fs.realpath(path.join(extraRoot, 'only-extra')));

    const listed = await policy2.listWorkspaces();
    const realExtra = await fs.realpath(extraRoot);
    assert.equal(listed.some((workspace) => workspace.canonicalPath === realExtra), true);

    await assert.rejects(policy2.authorize(path.join(extraRoot, '..', 'outside-dir')), (error: unknown) =>
      errorCode(error) === 'WORKSPACE_NOT_AUTHORIZED',
    );

    assert.equal(await policy2.removeAuthorizedRoot(extraRoot), true);
    await assert.rejects(policy2.authorize(extraRoot), (error: unknown) => errorCode(error) === 'WORKSPACE_NOT_AUTHORIZED');
  });
});
