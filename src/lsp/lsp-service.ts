import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadProjectConfig } from '../projects/project-config.js';
import { AppError } from '../shared/errors.js';

export interface LspServerConfig {
  command: string;
  args?: string[];
}

export interface LspLocationRef {
  path: string;
  line: number;
  character: number;
}

export interface LspDiagnostic {
  severity: 'error' | 'warning' | 'information' | 'hint';
  message: string;
  line: number;
  character: number;
  source?: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const REQUEST_TIMEOUT_MS = 20_000;
const DIAGNOSTICS_WAIT_MS = 3_000;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
};

const TYPESCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

function uriToRelativePath(workspaceRoot: string, uri: string): string {
  try {
    const absolute = new URL(uri).pathname;
    const decoded = decodeURIComponent(absolute).replace(/^\/([A-Za-z]:)/, '$1');
    const relative = path.relative(workspaceRoot, decoded);
    return relative.split(path.sep).join('/');
  } catch {
    return uri;
  }
}

function severityLabel(severity: unknown): LspDiagnostic['severity'] {
  switch (severity) {
    case 1:
      return 'error';
    case 2:
      return 'warning';
    case 3:
      return 'information';
    default:
      return 'hint';
  }
}

function normalizeLspDiagnostics(items: unknown): LspDiagnostic[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const range = record.range as { start?: { line?: number; character?: number } } | undefined;
    return {
      severity: severityLabel(record.severity),
      message: typeof record.message === 'string' ? record.message : 'diagnóstico sem mensagem',
      line: (range?.start?.line ?? 0) + 1,
      character: (range?.start?.character ?? 0) + 1,
      source: typeof record.source === 'string' ? record.source : undefined,
    };
  });
}

class LspStdioClient {
  private readonly proc: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationHandlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  private failed: Error | null = null;

  constructor(config: LspServerConfig, cwd: string) {
    this.proc = spawn(config.command, config.args ?? [], {
      cwd,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? process.env.Path ?? '',
        SystemRoot: process.env.SystemRoot,
        SYSTEMROOT: process.env.SYSTEMROOT,
        windir: process.env.windir,
        ComSpec: process.env.ComSpec,
        PATHEXT: process.env.PATHEXT,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
      },
      windowsHide: true,
    });
    this.proc.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
    this.proc.on('error', (error) => {
      this.failed = error;
      this.rejectAll(error);
    });
    this.proc.on('exit', (code) => {
      if (!this.failed) {
        this.failed = new Error(`Servidor LSP encerrou (código ${code}).`);
        this.rejectAll(this.failed);
      }
    });
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString('utf8');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number.parseInt(match[1], 10);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
      this.buffer = this.buffer.subarray(bodyStart + length);
      this.handleBody(body);
    }
  }

  private handleBody(body: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(body) as JsonRpcMessage;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? 'Erro LSP'));
      else pending.resolve(message.result);
      return;
    }
    if (typeof message.method === 'string') {
      const handlers = this.notificationHandlers.get(message.method) ?? [];
      for (const handler of handlers) {
        try {
          handler(message.params ?? {});
        } catch {
          // handlers não devem derrubar o cliente
        }
      }
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.failed) throw this.failed;
    const body = JSON.stringify(message);
    this.proc.stdin?.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.failed) throw this.failed;
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppError('LSP_TIMEOUT', `O servidor LSP não respondeu a ${method} em ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error('Falha ao enviar ao servidor LSP.'));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    try {
      this.send({ jsonrpc: '2.0', method, params });
    } catch {
      // encerrado
    }
  }

  onNotification(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    const list = this.notificationHandlers.get(method) ?? [];
    list.push(handler);
    this.notificationHandlers.set(method, list);
    return () => {
      const current = this.notificationHandlers.get(method) ?? [];
      this.notificationHandlers.set(method, current.filter((item) => item !== handler));
    };
  }

  close(): void {
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

interface ClientEntry {
  client: LspStdioClient;
  opened: Map<string, { version: number; text: string }>;
  diagnosticsByUri: Map<string, LspDiagnostic[]>;
}

async function findTypeScriptServer(workspaceRoot: string): Promise<LspServerConfig | null> {
  const candidates = [
    path.join(workspaceRoot, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs'),
    path.join(workspaceRoot, 'node_modules', 'typescript-language-server', 'lib', 'cli.js'),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return { command: process.execPath, args: [candidate, '--stdio'] };
    } catch {
      // próximo candidato
    }
  }
  return { command: 'typescript-language-server', args: ['--stdio'] };
}

/**
 * Cliente LSP mínimo e modular. Servidor por extensão vem de `diamind.json`
 * (`lsp`) ou, para TS/JS, do `typescript-language-server` local/PATH.
 * Nenhum servidor é exigido na instalação básica: sem servidor configurado,
 * as ferramentas retornam um erro estruturado claro.
 */
export class LspService {
  private readonly clients = new Map<string, ClientEntry>();

  status(): Array<{ id: string; running: boolean }> {
    return [...this.clients.keys()].map((id) => ({ id, running: true }));
  }

  async stopAll(): Promise<void> {
    for (const entry of this.clients.values()) entry.client.close();
    this.clients.clear();
  }

  private async resolveServerConfig(workspaceRoot: string, extension: string): Promise<LspServerConfig> {
    const loaded = await loadProjectConfig(workspaceRoot).catch(() => null);
    const configured = loaded?.config.lsp?.[extension] ?? loaded?.config.lsp?.[extension.replace(/^\./, '')];
    if (configured) return { command: configured.command, args: configured.args ?? [] };
    if (TYPESCRIPT_EXTENSIONS.has(extension)) {
      const builtin = await findTypeScriptServer(workspaceRoot);
      if (builtin) return builtin;
    }
    throw new AppError(
      'LSP_SERVER_NOT_CONFIGURED',
      `Nenhum servidor LSP configurado para arquivos "${extension}". Configure "lsp" no diamind.json ou instale typescript-language-server para TS/JS.`,
    );
  }

  private async ensureClient(workspaceRoot: string, extension: string): Promise<ClientEntry> {
    const config = await this.resolveServerConfig(workspaceRoot, extension);
    const key = `${workspaceRoot}|${extension}|${config.command}|${(config.args ?? []).join(' ')}`;
    const existing = this.clients.get(key);
    if (existing) return existing;

    const client = new LspStdioClient(config, workspaceRoot);
    const rootUri = pathToFileURL(workspaceRoot).href;
    try {
      await client.request('initialize', {
        processId: process.pid,
        rootUri,
        capabilities: {
          textDocument: {
            definition: { linkSupport: false },
            references: { dynamicRegistration: false },
            documentSymbol: { hierarchicalDocumentSymbolSupport: false },
            publishDiagnostics: { relatedInformation: false },
            hover: { contentFormat: ['plaintext', 'markdown'] },
          },
        },
        workspaceFolders: [{ uri: rootUri, name: path.basename(workspaceRoot) || workspaceRoot }],
      });
    } catch (error) {
      client.close();
      if (error instanceof AppError) throw error;
      throw new AppError(
        'LSP_SERVER_NOT_FOUND',
        `Falha ao iniciar o servidor LSP (${config.command}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    client.notify('initialized', {});
    const entry: ClientEntry = { client, opened: new Map(), diagnosticsByUri: new Map() };
    client.onNotification('textDocument/publishDiagnostics', (params) => {
      const uri = typeof params.uri === 'string' ? params.uri : '';
      if (uri) entry.diagnosticsByUri.set(uri, normalizeLspDiagnostics(params.diagnostics));
    });
    this.clients.set(key, entry);
    return entry;
  }

  private async openDocument(entry: ClientEntry, workspaceRoot: string, relativePath: string): Promise<string> {
    const absolute = path.join(workspaceRoot, relativePath);
    const uri = pathToFileURL(absolute).href;
    const text = await fs.readFile(absolute, 'utf8');
    const previous = entry.opened.get(uri);
    const languageId = LANGUAGE_BY_EXTENSION[path.extname(relativePath).toLowerCase()] ?? 'plaintext';
    if (!previous) {
      entry.client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text },
      });
      entry.opened.set(uri, { version: 1, text });
    } else if (previous.text !== text) {
      const version = previous.version + 1;
      entry.client.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
      entry.opened.set(uri, { version, text });
    }
    return uri;
  }

  private normalizeLocations(workspaceRoot: string, result: unknown): LspLocationRef[] {
    const items = Array.isArray(result) ? result : result && typeof result === 'object' ? [result] : [];
    const locations: LspLocationRef[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const uri = typeof record.uri === 'string' ? record.uri : undefined;
      const range = record.range as { start?: { line?: number; character?: number } } | undefined;
      if (!uri || !range?.start) continue;
      locations.push({
        path: uriToRelativePath(workspaceRoot, uri),
        line: (range.start.line ?? 0) + 1,
        character: (range.start.character ?? 0) + 1,
      });
    }
    return locations.slice(0, 100);
  }

  async definition(workspaceRoot: string, relativePath: string, line: number, character: number): Promise<LspLocationRef[]> {
    const entry = await this.ensureClient(workspaceRoot, path.extname(relativePath).toLowerCase());
    const uri = await this.openDocument(entry, workspaceRoot, relativePath);
    const result = await entry.client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
    });
    return this.normalizeLocations(workspaceRoot, result);
  }

  async references(workspaceRoot: string, relativePath: string, line: number, character: number): Promise<LspLocationRef[]> {
    const entry = await this.ensureClient(workspaceRoot, path.extname(relativePath).toLowerCase());
    const uri = await this.openDocument(entry, workspaceRoot, relativePath);
    const result = await entry.client.request('textDocument/references', {
      textDocument: { uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
      context: { includeDeclaration: true },
    });
    return this.normalizeLocations(workspaceRoot, result);
  }

  async symbols(workspaceRoot: string, relativePath: string): Promise<Array<{ name: string; kind: number; line: number }>> {
    const entry = await this.ensureClient(workspaceRoot, path.extname(relativePath).toLowerCase());
    const uri = await this.openDocument(entry, workspaceRoot, relativePath);
    const result = await entry.client.request('textDocument/documentSymbol', { textDocument: { uri } });
    const symbols: Array<{ name: string; kind: number; line: number }> = [];
    const visit = (items: unknown): void => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const range = record.range as { start?: { line?: number } } | undefined;
        if (typeof record.name === 'string') {
          symbols.push({ name: record.name, kind: typeof record.kind === 'number' ? record.kind : 0, line: (range?.start?.line ?? 0) + 1 });
        }
        if (Array.isArray(record.children)) visit(record.children);
        if (symbols.length >= 200) return;
      }
    };
    visit(result);
    return symbols;
  }

  async hover(workspaceRoot: string, relativePath: string, line: number, character: number): Promise<string | null> {
    const entry = await this.ensureClient(workspaceRoot, path.extname(relativePath).toLowerCase());
    const uri = await this.openDocument(entry, workspaceRoot, relativePath);
    const result = await entry.client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
    });
    if (!result || typeof result !== 'object') return null;
    const contents = (result as Record<string, unknown>).contents;
    if (typeof contents === 'string') return contents;
    if (contents && typeof contents === 'object') {
      const record = contents as Record<string, unknown>;
      if (typeof record.value === 'string') return record.value;
      if (Array.isArray(record.value)) return record.value.map(String).join('\n');
    }
    if (Array.isArray(contents)) {
      return contents
        .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).value === 'string' ? String((part as Record<string, unknown>).value) : ''))
        .filter(Boolean)
        .join('\n') || null;
    }
    return null;
  }

  async diagnostics(workspaceRoot: string, relativePath: string, waitMs = DIAGNOSTICS_WAIT_MS): Promise<LspDiagnostic[]> {
    const entry = await this.ensureClient(workspaceRoot, path.extname(relativePath).toLowerCase());
    const absolute = path.join(workspaceRoot, relativePath);
    const uri = pathToFileURL(absolute).href;
    const cached = entry.diagnosticsByUri.get(uri);
    if (cached) return cached;
    const collected = new Promise<LspDiagnostic[]>((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(entry.diagnosticsByUri.get(uri) ?? []);
      }, waitMs);
      timer.unref?.();
      const unsubscribe = entry.client.onNotification('textDocument/publishDiagnostics', (params) => {
        if (params.uri !== uri) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(normalizeLspDiagnostics(params.diagnostics));
      });
    });
    await this.openDocument(entry, workspaceRoot, relativePath);
    const fromCache = entry.diagnosticsByUri.get(uri);
    if (fromCache) return fromCache;
    return collected;
  }
}
