import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DiamindApp } from '../src/app.js';
import { McpService } from '../src/mcp/mcp-service.js';
import { PermissionPolicy } from '../src/permissions/permissions.js';
import { createTempEnv, createTestApp, makeToolContext, type TempEnv } from './helpers.js';

const FAKE_MCP_SERVER = [
  "let buffer = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', function (chunk) {",
  '  buffer += chunk;',
  "  let idx = buffer.indexOf('\\n');",
  '  while (idx >= 0) {',
  '    const line = buffer.slice(0, idx).trim();',
  '    buffer = buffer.slice(idx + 1);',
  '    if (line) handle(line);',
  "    idx = buffer.indexOf('\\n');",
  '  }',
  '});',
  'function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }',
  'function handle(line) {',
  '  let msg;',
  '  try { msg = JSON.parse(line); } catch (e) { return; }',
  "  if (!msg.method) return;",
  "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '0' } } });",
  "  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Ecoa um texto', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });",
  "  else if (msg.method === 'tools/call') {",
  "    const text = (msg.params && msg.params.arguments && msg.params.arguments.text) || '';",
  "    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + text }] } });",
  '  } else if (msg.id !== undefined) send({ jsonrpc: \'2.0\', id: msg.id, result: {} });',
  '}',
  '',
].join('\n');

const FAKE_LSP_SERVER = [
  'let buffer = Buffer.alloc(0);',
  "process.stdin.on('data', function (chunk) {",
  '  buffer = Buffer.concat([buffer, chunk]);',
  '  while (true) {',
  "    const headerEnd = buffer.indexOf('\\r\\n\\r\\n');",
  '    if (headerEnd < 0) break;',
  '    const header = buffer.subarray(0, headerEnd).toString();',
  '    const match = /Content-Length:\\s*(\\d+)/i.exec(header);',
  '    if (!match) break;',
  '    const length = parseInt(match[1], 10);',
  '    if (buffer.length < headerEnd + 4 + length) break;',
  '    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString();',
  '    buffer = buffer.subarray(headerEnd + 4 + length);',
  '    handle(JSON.parse(body));',
  '  }',
  '});',
  'function send(obj) {',
  '  const body = JSON.stringify(obj);',
  "  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);",
  '}',
  'function handle(msg) {',
  "  if (msg.method === 'initialize') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { definitionProvider: true, referencesProvider: true, documentSymbolProvider: true, hoverProvider: true } } });",
  "  } else if (msg.method === 'textDocument/didOpen') {",
  "    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 1, message: 'erro fake de sintaxe' }] } });",
  "  } else if (msg.method === 'textDocument/definition' || msg.method === 'textDocument/references') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } }] });",
  "  } else if (msg.method === 'textDocument/documentSymbol') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'fakeFn', kind: 12, range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } }, selectionRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } } }] });",
  "  } else if (msg.method === 'textDocument/hover') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'plaintext', value: 'fakeFn(): void' } } });",
  '  } else if (msg.id !== undefined) {',
  "    send({ jsonrpc: '2.0', id: msg.id, result: null });",
  '  }',
  '}',
  '',
].join('\n');

describe('phase 4: MCP and LSP', () => {
  let env: TempEnv;
  let app: DiamindApp;
  let demoRoot: string;
  let mcpScript: string;
  let lspScript: string;

  before(async () => {
    env = await createTempEnv();
    app = await createTestApp(env);
    demoRoot = await app.workspacePolicy.authorize('demo');
    mcpScript = path.join(env.base, 'fake-mcp.mjs');
    lspScript = path.join(env.base, 'fake-lsp.mjs');
    await fs.writeFile(mcpScript, FAKE_MCP_SERVER, 'utf8');
    await fs.writeFile(lspScript, FAKE_LSP_SERVER, 'utf8');
    await fs.writeFile(path.join(demoRoot, 'a.ts'), 'export function fakeFn() {}\n', 'utf8');
    await fs.writeFile(
      path.join(demoRoot, 'diamind.json'),
      JSON.stringify({
        mcpServers: [{ name: 'proj-fake', command: process.execPath, args: [mcpScript] }],
        lsp: { '.ts': { command: process.execPath, args: [lspScript] } },
      }),
      'utf8',
    );
  });

  after(async () => {
    await app.close().catch(() => undefined);
    await env.cleanup();
  });

  it('does not auto-start project-declared MCP servers', () => {
    assert.equal(app.mcp.listServers().some((server) => server.config.name === 'proj-fake'), false);
  });

  it('starts an MCP server, discovers tools and calls them through the registry', async () => {
    app.mcp.addServer({ name: 'fake', command: process.execPath, args: [mcpScript] });
    const tools = await app.mcp.start('fake');
    assert.deepEqual(tools.map((tool) => tool.name), ['echo']);
    assert.equal(app.toolRegistry.has('mcp.fake.echo'), true);

    const { ctx } = makeToolContext(app, demoRoot);
    const called = await app.toolRegistry.execute('mcp.fake.echo', JSON.stringify({ text: 'hello' }), ctx);
    assert.equal(called.ok, true);
    assert.equal(called.result.content, 'echo:hello');

    const denyCtx = makeToolContext(app, demoRoot, {
      permissions: new PermissionPolicy({ 'mcp.fake.echo': 'deny' }),
    }).ctx;
    const denied = await app.toolRegistry.execute('mcp.fake.echo', JSON.stringify({ text: 'hello' }), denyCtx);
    assert.equal(denied.ok, false);
    assert.equal((denied.result.error as { code?: string }).code, 'PERMISSION_DENIED');

    assert.equal(await app.mcp.stop('fake'), true);
    assert.equal(app.toolRegistry.has('mcp.fake.echo'), false);
  });

  it('persists user MCP servers in settings', () => {
    const reloaded = new McpService(app.settings);
    assert.equal(reloaded.listServers().some((server) => server.config.name === 'fake'), true);
  });

  it('queries LSP definition, symbols, hover and diagnostics', async () => {
    const locations = await app.lsp.definition(demoRoot, 'a.ts', 1, 1);
    assert.equal(locations.length, 1);
    assert.equal(locations[0].path, 'a.ts');
    assert.equal(locations[0].line, 2);
    assert.equal(locations[0].character, 3);

    const symbols = await app.lsp.symbols(demoRoot, 'a.ts');
    assert.equal(symbols[0]?.name, 'fakeFn');

    const hover = await app.lsp.hover(demoRoot, 'a.ts', 1, 1);
    assert.equal(hover, 'fakeFn(): void');

    const diagnostics = await app.lsp.diagnostics(demoRoot, 'a.ts');
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].severity, 'error');
    assert.match(diagnostics[0].message, /erro fake/);

    const { ctx } = makeToolContext(app, demoRoot);
    const viaTool = await app.toolRegistry.execute('lsp.diagnostics', JSON.stringify({ path: 'a.ts' }), ctx);
    assert.equal(viaTool.ok, true);
    assert.equal(viaTool.result.count, 1);
  });
});
