import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { createTempEnv, createTestApp, makeToolContext, type TempEnv } from './helpers.js';

describe('builtin tools', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    demoRoot = await app.workspacePolicy.authorize('demo');

    await fs.mkdir(path.join(demoRoot, 'src'), { recursive: true });
    await fs.mkdir(path.join(demoRoot, 'scripts'), { recursive: true });
    await fs.mkdir(path.join(demoRoot, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(
      path.join(demoRoot, 'package.json'),
      JSON.stringify(
        {
          name: 'demo',
          version: '1.0.0',
          type: 'module',
          scripts: { test: 'node scripts/hello.js', build: 'node scripts/hello.js' },
          dependencies: { express: '^4.19.0' },
          devDependencies: { typescript: '^5.9.0' },
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.writeFile(path.join(demoRoot, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, 'src', 'index.ts'), 'const greeting = "hello";\nconst repeated = "foo";\nconst again = "foo";\nconsole.log(greeting);\n', 'utf8');
    await fs.writeFile(path.join(demoRoot, 'scripts', 'hello.js'), "console.log('hello-diamind');\n", 'utf8');
    await fs.writeFile(path.join(demoRoot, 'scripts', 'slow.js'), "setTimeout(() => console.log('late'), 10000);\n", 'utf8');
    await fs.writeFile(path.join(demoRoot, 'node_modules', 'pkg', 'index.js'), "console.log('ignored');\n", 'utf8');
    await fs.writeFile(path.join(demoRoot, '.env'), 'SECRET_TOKEN=needle-secret\n', 'utf8');
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  function harness(signal?: AbortSignal) {
    return makeToolContext(app, demoRoot, { signal });
  }

  it('lists, reads ranges and ignores node_modules by default', async () => {
    const { ctx } = harness();
    const listed = await app.toolRegistry.execute('filesystem.list', JSON.stringify({ path: '.', depth: 3 }), ctx);
    assert.equal(listed.ok, true);
    const listedPaths = (listed.result.entries as Array<{ path: string }>).map((entry) => entry.path);
    assert.equal(listedPaths.includes('src/index.ts'), true);
    assert.equal(listedPaths.some((entry) => entry.startsWith('node_modules/')), false);

    const read = await app.toolRegistry.execute('filesystem.read', JSON.stringify({ path: 'src/index.ts', startLine: 2, endLine: 3 }), ctx);
    assert.equal(read.ok, true);
    assert.equal(read.result.content, 'const repeated = "foo";\nconst again = "foo";');
    assert.equal(read.result.totalLines, 5);

    const missing = await app.toolRegistry.execute('filesystem.read', JSON.stringify({ path: 'missing.txt' }), ctx);
    assert.equal(missing.ok, false);
    assert.equal((missing.result.error as { code?: string }).code, 'FILE_NOT_FOUND');
  });

  it('writes, edits precisely and refuses ambiguous edits', async () => {
    const { ctx } = harness();
    const written = await app.toolRegistry.execute(
      'filesystem.write',
      JSON.stringify({ path: 'src/created.ts', content: 'export const created = true;\n' }),
      ctx,
    );
    assert.equal(written.ok, true);
    assert.equal(written.result.verified, true);
    assert.equal(await fs.readFile(path.join(demoRoot, 'src/created.ts'), 'utf8'), 'export const created = true;\n');

    const ambiguous = await app.toolRegistry.execute(
      'filesystem.edit',
      JSON.stringify({ path: 'src/index.ts', oldText: '"foo"', newText: '"bar"' }),
      ctx,
    );
    assert.equal(ambiguous.ok, false);
    assert.equal((ambiguous.result.error as { code?: string }).code, 'AMBIGUOUS_MATCH');

    const replaced = await app.toolRegistry.execute(
      'filesystem.edit',
      JSON.stringify({ path: 'src/index.ts', oldText: '"foo"', newText: '"bar"', replaceAll: true }),
      ctx,
    );
    assert.equal(replaced.ok, true);
    assert.equal(replaced.result.replacements, 2);
    const afterEdit = await fs.readFile(path.join(demoRoot, 'src/index.ts'), 'utf8');
    assert.equal(afterEdit.includes('"bar"'), true);
    assert.equal(afterEdit.includes('"foo"'), false);
  });

  it('searches text and regex while skipping sensitive files', async () => {
    const { ctx } = harness();
    const literal = await app.toolRegistry.execute('filesystem.search', JSON.stringify({ query: 'GREETING', path: '.' }), ctx);
    assert.equal(literal.ok, true);
    assert.equal(literal.result.count, 2);
    const first = (literal.result.matches as Array<{ path: string; line: number; column: number }>)[0];
    assert.equal(first.path, 'src/index.ts');
    assert.equal(first.line, 1);

    const regex = await app.toolRegistry.execute(
      'filesystem.search',
      JSON.stringify({ query: 'const\\s+\\w+\\s*=', regex: true, path: 'src' }),
      ctx,
    );
    assert.equal(regex.ok, true);
    assert.ok(Number(regex.result.count) >= 2);

    const secret = await app.toolRegistry.execute('filesystem.search', JSON.stringify({ query: 'needle-secret', path: '.' }), ctx);
    assert.equal(secret.ok, true);
    assert.equal(secret.result.count, 0);
  });

  it('inspects project stack and scripts', async () => {
    const { ctx } = harness();
    const inspected = await app.toolRegistry.execute('project.inspect', '{}', ctx);
    assert.equal(inspected.ok, true);
    assert.equal(((inspected.result.indicators as Record<string, unknown>) || {}).hasPackageJson, true);
    const stack = inspected.result.stack as string[];
    assert.equal(stack.includes('TypeScript'), true);
    assert.equal(stack.includes('Express'), true);
    const commands = inspected.result.suggestedCommands as Array<{ command: string }>;
    assert.equal(commands.some((item) => item.command === 'npm test'), true);
  });

  it('executes authorized commands and exposes output via terminal.output', async () => {
    const { ctx } = harness();
    const executed = await app.toolRegistry.execute('terminal.execute', JSON.stringify({ command: 'node scripts/hello.js' }), ctx);
    assert.equal(executed.ok, true);
    assert.equal(executed.result.succeeded, true);
    assert.equal(String(executed.result.stdout).includes('hello-diamind'), true);
    const executionId = String(executed.result.executionId);

    const output = await app.toolRegistry.execute('terminal.output', JSON.stringify({ executionId }), ctx);
    assert.equal(output.ok, true);
    assert.equal(String(output.result.stdout).includes('hello-diamind'), true);
  });

  it('returns structured errors for blocked commands and timeouts', async () => {
    const { ctx } = harness();
    const blocked = await app.toolRegistry.execute('terminal.execute', JSON.stringify({ command: 'node -e "console.log(1)"' }), ctx);
    assert.equal(blocked.ok, false);
    assert.equal((blocked.result.error as { code?: string }).code, 'COMMAND_BLOCKED');

    const timedOut = await app.toolRegistry.execute(
      'terminal.execute',
      JSON.stringify({ command: 'node scripts/slow.js', timeoutMs: 1000 }),
      ctx,
    );
    assert.equal(timedOut.ok, false);
    assert.equal((timedOut.result.error as { code?: string }).code, 'COMMAND_TIMEOUT');
    const details = timedOut.result.error as { details?: { executionId?: string } };
    const executionId = details.details?.executionId;
    assert.ok(executionId);
    const output = await app.toolRegistry.execute('terminal.output', JSON.stringify({ executionId }), ctx);
    assert.equal(output.ok, true);
  });

  it('validates tool arguments with zod', async () => {
    const { ctx } = harness();
    const invalid = await app.toolRegistry.execute('filesystem.read', JSON.stringify({}), ctx);
    assert.equal(invalid.ok, false);
    assert.equal((invalid.result.error as { code?: string }).code, 'INVALID_ARGUMENTS');

    const unknown = await app.toolRegistry.execute('nope.tool', '{}', ctx);
    assert.equal(unknown.ok, false);
    assert.equal((unknown.result.error as { code?: string }).code, 'UNKNOWN_TOOL');
  });
});
