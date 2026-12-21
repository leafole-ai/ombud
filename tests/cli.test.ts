import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { CancelledInputError, LinePrompt, TerminalPrompt } from '../src/cli/editor.js';
import { createProgram } from '../src/cli/main.js';
import { JsonRunCollector, TerminalRenderer } from '../src/cli/render.js';
import { executeTurn, getOrCreateSession } from '../src/cli/repl.js';
import type { MessageRecord } from '../src/sessions/types.js';
import {
  ScriptedAdapter,
  createProviderViaService,
  createTempEnv,
  createTestApp,
  textResponse,
  toolResponse,
  type TempEnv,
} from './helpers.js';

class CollectStream extends Writable {
  readonly chunks: string[] = [];

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    callback();
  }

  text(): string {
    return this.chunks.join('');
  }
}

function fakeMessage(content: string, id = 'm1'): MessageRecord {
  return {
    id,
    sessionId: 's1',
    role: 'assistant',
    content,
    toolCalls: null,
    toolCallId: null,
    name: null,
    createdAt: new Date().toISOString(),
  };
}

describe('terminal prompt', () => {
  it('reads a line with editing and history', async () => {
    const input = new PassThrough();
    const output = new CollectStream();
    const editor = new TerminalPrompt(input, output);
    editor.start();
    try {
      const first = editor.question('› ');
      input.write('ab\x7fc\r');
      assert.equal(await first, 'ac');

      const second = editor.question('› ');
      input.write('\x1b[A\r');
      assert.equal(await second, 'ac');
    } finally {
      editor.stop();
    }
  });

  it('keeps bracketed pastes as multiline text instead of submitting per line', async () => {
    const input = new PassThrough();
    const output = new CollectStream();
    const editor = new TerminalPrompt(input, output);
    editor.start();
    try {
      const promise = editor.question('› ');
      input.write('\x1b[200~primeira linha\nsegunda linha\r\nterceira\x1b[201~');
      input.write('\r');
      assert.equal(await promise, 'primeira linha\nsegunda linha\nterceira');
      assert.match(output.text(), /primeira linha/);
      assert.match(output.text(), /segunda linha/);
    } finally {
      editor.stop();
    }
  });

  it('detects pastes without bracketed mode and sanitizes escape sequences', async () => {
    const input = new PassThrough();
    const output = new CollectStream();
    const editor = new TerminalPrompt(input, output);
    editor.start();
    try {
      const promise = editor.question('› ');
      input.write('antes \x1b[31mvermelho\x1b[0m\ndepois');
      input.write('\r');
      assert.equal(await promise, 'antes vermelho\ndepois');
    } finally {
      editor.stop();
    }
  });

  it('Ctrl+J inserts a newline while Enter submits', async () => {
    const input = new PassThrough();
    const output = new CollectStream();
    const editor = new TerminalPrompt(input, output);
    editor.start();
    try {
      const promise = editor.question('› ');
      input.write('linha A');
      input.write('\n');
      input.write('linha B');
      input.write('\r');
      assert.equal(await promise, 'linha A\nlinha B');
      assert.match(output.text(), /linha B/);
    } finally {
      editor.stop();
    }
  });

  it('masks secrets and rejects on Ctrl+C', async () => {
    const input = new PassThrough();
    const output = new CollectStream();
    const editor = new TerminalPrompt(input, output);
    editor.start();
    try {
      const secretPromise = editor.secret('key: ');
      input.write('segredo\r');
      assert.equal(await secretPromise, 'segredo');
      assert.equal(output.text().includes('segredo'), false);
      assert.equal(output.text().includes('*******'), true);

      const cancelled = editor.question('› ');
      const assertion = assert.rejects(cancelled, CancelledInputError);
      input.write('\x03');
      await assertion;
    } finally {
      editor.stop();
    }
  });

  it('LinePrompt reads piped lines', async () => {
    const input = new PassThrough();
    const output = new CollectStream();
    const lines = new LinePrompt(input, output);
    const promise = lines.question('› ');
    input.write('via pipe\n');
    assert.equal(await promise, 'via pipe');
    lines.close();
    input.end();
  });
});

describe('terminal renderer', () => {
  it('streams assistant text once and reports tools on the status stream', () => {
    const out = new CollectStream();
    const err = new CollectStream();
    const renderer = new TerminalRenderer({ output: out, statusOutput: err, color: false });

    renderer.handle({ type: 'status', status: 'thinking', label: 'Pensando…' });
    renderer.handle({ type: 'assistant_started', messageId: 'm1', iteration: 1 });
    renderer.handle({ type: 'assistant_delta', messageId: 'm1', delta: 'Olá' });
    renderer.handle({ type: 'assistant_completed', message: fakeMessage('Olá') });
    renderer.handle({
      type: 'tool_started',
      toolCallId: 'c1',
      executionId: 'e1',
      name: 'filesystem.read',
      action: 'read',
      title: 'Lendo a.txt',
      argumentsPreview: '{}',
    });
    renderer.handle({
      type: 'tool_completed',
      toolCallId: 'c1',
      executionId: 'e1',
      name: 'filesystem.read',
      ok: true,
      result: { ok: true, bytes: 12 },
      durationMs: 5,
    });
    renderer.handle({ type: 'run_completed', runId: 'r1', messageId: 'm1', iterations: 2 });
    renderer.dispose();

    assert.equal(out.text(), 'Olá\n');
    assert.match(err.text(), /Lendo a\.txt/);
    assert.match(err.text(), /filesystem\.read — 12 B/);
    assert.match(err.text(), /Concluído/);
  });

  it('prints non-streamed final content', () => {
    const out = new CollectStream();
    const err = new CollectStream();
    const renderer = new TerminalRenderer({ output: out, statusOutput: err, color: false });
    renderer.handle({ type: 'assistant_completed', message: fakeMessage('resposta final', 'm2') });
    renderer.dispose();
    assert.equal(out.text(), 'resposta final\n');
    assert.equal(err.text(), '');
  });
});

describe('cli program', () => {
  it('exposes provider/model/session flags in help', () => {
    const program = createProgram('0.1.1', async () => 0);
    const help = program.helpInformation();
    assert.match(help, /--provider/);
    assert.match(help, /--model/);
    assert.match(help, /--session/);
    assert.match(help, /--version/);
    assert.match(help, /--print/);
    assert.match(help, /--output-format/);
    assert.match(help, /Usage: ombud/);
  });

  it('parses -p/--print with output format and --yes', async () => {
    let capturedPrompt: string | undefined;
    let capturedOptions: { outputFormat?: string; yes?: boolean } | undefined;
    const program = createProgram('0.1.1', async (prompt, opts) => {
      capturedPrompt = prompt;
      capturedOptions = opts;
      return 0;
    });
    await program.parseAsync(['-p', 'Explique o projeto', '--output-format', 'json', '--yes'], { from: 'user' });
    assert.equal(capturedPrompt, 'Explique o projeto');
    assert.equal(capturedOptions?.outputFormat, 'json');
    assert.equal(capturedOptions?.yes, true);
  });

  it('parses --workspace-root as an explicit per-invocation authorization', async () => {
    let captured: { workspaceRoot?: string } | undefined;
    const program = createProgram('0.1.1', async (_prompt, opts) => {
      captured = opts;
      return 0;
    });
    await program.parseAsync(['--workspace-root', 'C:/proj', '-p', 'oi'], { from: 'user' });
    assert.equal(captured?.workspaceRoot, 'C:/proj');
  });

  it('JsonRunCollector captures final text and tool outcomes', () => {
    const collector = new JsonRunCollector();
    collector.handle({ type: 'run_started', runId: 'r1', sessionId: 's1', provider: { id: null, name: 'Fake', modelId: 'm' }, workspace: { name: 'demo' }, title: 't' });
    collector.handle({ type: 'tool_started', toolCallId: 'c1', executionId: 'e1', name: 'filesystem.read', action: 'read', title: 'Lendo a.txt', argumentsPreview: '{}' });
    collector.handle({ type: 'tool_completed', toolCallId: 'c1', executionId: 'e1', name: 'filesystem.read', ok: true, result: { ok: true }, durationMs: 7 });
    collector.handle({ type: 'assistant_completed', message: fakeMessage('resposta final json', 'm9') });
    collector.handle({ type: 'run_completed', runId: 'r1', messageId: 'm9', iterations: 2 });
    collector.dispose();
    assert.equal(collector.runId, 'r1');
    assert.equal(collector.finalText, 'resposta final json');
    assert.deepEqual(collector.tools, [{ name: 'filesystem.read', title: 'Lendo a.txt', ok: true, durationMs: 7 }]);
  });
});

describe('cli turn', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    demoRoot = await app.workspacePolicy.authorize('demo');
    await fs.writeFile(path.join(demoRoot, 'notes.txt'), 'first line\nsecond line\n', 'utf8');
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('reuses the latest session for a workspace unless forced new', () => {
    const first = getOrCreateSession(app, demoRoot);
    const again = getOrCreateSession(app, demoRoot);
    assert.equal(again.id, first.id);
    const fresh = getOrCreateSession(app, demoRoot, undefined, true);
    assert.notEqual(fresh.id, first.id);
  });

  it('executeTurn drives the agent and renders to terminal streams', async () => {
    const adapter = new ScriptedAdapter([
      toolResponse('filesystem.read', { path: 'notes.txt' }),
      textResponse('Li o arquivo com sucesso.'),
    ]);
    adapter.registerOn(app);
    await createProviderViaService(app);

    const session = getOrCreateSession(app, demoRoot, undefined, true);
    const out = new CollectStream();
    const err = new CollectStream();
    const renderer = new TerminalRenderer({ output: out, statusOutput: err, color: false });

    const outcome = await executeTurn({
      app,
      sessionId: session.id,
      content: 'Leia notes.txt',
      renderer,
    });
    renderer.dispose();

    assert.equal(outcome, 'completed');
    assert.equal(out.text().includes('Li o arquivo com sucesso.'), true);
    assert.match(err.text(), /filesystem\.read/);
    const messages = app.sessionService.getMessages(session.id);
    assert.equal(messages[messages.length - 1].content, 'Li o arquivo com sucesso.');
  });
});
