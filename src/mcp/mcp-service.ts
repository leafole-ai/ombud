import { spawn, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import type { SettingsStore } from '../database/settings.js';
import { AppError, ToolError } from '../shared/errors.js';
import type { ToolDefinition } from '../tools/types.js';

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpServerStatus {
  config: McpServerConfig;
  running: boolean;
  tools: string[];
}

const SETTINGS_KEY = 'mcpServers';
const REQUEST_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 60_000;

export function sanitizeSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  return cleaned || 'server';
}

export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp.${sanitizeSegment(serverName)}.${sanitizeSegment(toolName)}`;
}

function sanitizedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? process.env.Path ?? '' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'PATHEXT', 'SystemDrive', 'SYSTEMDRIVE', 'HOME', 'USERPROFILE']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = value;
    }
  }
  return env;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class McpStdioClient {
  private readonly proc: ChildProcess;
  private buffer = '';
  private stderrBuffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private failed: Error | null = null;

  constructor(config: McpServerConfig) {
    this.proc = spawn(config.command, config.args ?? [], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizedEnv(config.env),
      windowsHide: true,
    });
    this.proc.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrBuffer = (this.stderrBuffer + chunk.toString('utf8')).slice(-4_000);
    });
    this.proc.on('error', (error) => {
      this.failed = error;
      this.rejectAll(error);
    });
    this.proc.on('exit', (code) => {
      if (!this.failed) {
        this.failed = new Error(`Servidor MCP "${config.name}" encerrou (código ${code}).`);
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

  private onStdout(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let message: { id?: number | string; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message ?? 'Erro MCP'));
    else pending.resolve(message.result);
  }

  private send(payload: Record<string, unknown>): void {
    if (this.failed) throw this.failed;
    this.proc.stdin?.write(`${JSON.stringify(payload)}\n`);
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.failed) throw this.failed;
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppError('MCP_TIMEOUT', `O servidor MCP não respondeu a ${method} em ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new AppError('MCP_CANCELLED', 'Chamada MCP cancelada.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
        timer,
      });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error('Falha ao enviar ao servidor MCP.'));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    try {
      this.send({ jsonrpc: '2.0', method, params });
    } catch {
      // servidor já encerrado
    }
  }

  async initialize(): Promise<void> {
    await this.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'Ombud', version: '0.1.0' },
      },
      REQUEST_TIMEOUT_MS,
    );
    this.notify('notifications/initialized', {});
  }

  async listTools(): Promise<McpToolDef[]> {
    const result = await this.request('tools/list', {}, REQUEST_TIMEOUT_MS);
    const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
    const tools = Array.isArray(record.tools) ? record.tools : [];
    return tools
      .filter((tool): tool is Record<string, unknown> => Boolean(tool) && typeof tool === 'object')
      .filter((tool) => typeof tool.name === 'string')
      .map((tool) => ({
        name: tool.name as string,
        description: typeof tool.description === 'string' ? tool.description : undefined,
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? (tool.inputSchema as Record<string, unknown>) : undefined,
      }));
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.request('tools/call', { name, arguments: args }, CALL_TIMEOUT_MS, signal);
  }

  close(): void {
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
  }

  stderrTail(): string {
    return this.stderrBuffer;
  }
}

export type McpToolsChanged = (serverName: string, tools: McpToolDef[], registered: boolean) => void;

export function normalizeMcpCallResult(result: unknown): Record<string, unknown> {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    const content = Array.isArray(record.content) ? record.content : [];
    const texts = content
      .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean);
    const output: Record<string, unknown> = {
      content: texts.join('\n'),
      ...(record.structuredContent !== undefined ? { structured: record.structuredContent } : {}),
    };
    if (record.isError === true) output.errorMessage = texts.join('\n') || 'Erro retornado pela ferramenta MCP.';
    return output;
  }
  return { content: typeof result === 'string' ? result : JSON.stringify(result ?? null) };
}

export function createMcpToolDefinition(service: McpService, serverName: string, tool: McpToolDef): ToolDefinition {
  return {
    name: mcpToolName(serverName, tool.name),
    description: `Ferramenta MCP do servidor "${serverName}": ${tool.description ?? tool.name} (sujeita às permissões do Ombud).`,
    action: 'execute',
    schema: z.object({}).catchall(z.unknown()),
    timeoutMs: 70_000,
    summarize: (args) => `MCP ${serverName}/${tool.name}${Object.keys(args).length > 0 ? ` (${Object.keys(args).join(', ')})` : ''}`,
    async execute(args, ctx) {
      const raw = await service.callTool(serverName, tool.name, args as Record<string, unknown>, ctx.signal);
      const normalized = normalizeMcpCallResult(raw);
      if (typeof normalized.errorMessage === 'string') {
        throw new ToolError('MCP_TOOL_ERROR', normalized.errorMessage);
      }
      return { server: serverName, tool: tool.name, ...normalized };
    },
  } as ToolDefinition;
}

/**
 * Servidores MCP cadastrados pelo usuário (persistidos cifrados? não — apenas
 * comandos/args em settings local; nenhum segredo de provedor é envolvido).
 * Servidores declarados em `ombud.json` de projeto (legado: `diamind.json`) NÃO são iniciados
 * automaticamente: a CLI exige confirmação explícita do usuário.
 */
export class McpService {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly clients = new Map<string, { client: McpStdioClient; tools: McpToolDef[] }>();

  constructor(
    private readonly settings?: SettingsStore,
    private readonly onToolsChanged?: McpToolsChanged,
  ) {
    if (settings) {
      const saved = settings.getJson<McpServerConfig[]>(SETTINGS_KEY);
      if (Array.isArray(saved)) {
        for (const config of saved) {
          if (config && typeof config.name === 'string' && typeof config.command === 'string') {
            this.configs.set(config.name, config);
          }
        }
      }
    }
  }

  private persist(): void {
    this.settings?.setJson(SETTINGS_KEY, [...this.configs.values()]);
  }

  addServer(config: McpServerConfig, persist = true): McpServerConfig {
    if (!config.name?.trim() || !config.command?.trim()) {
      throw new AppError('MCP_CONFIG_INVALID', 'Servidor MCP precisa de nome e comando.');
    }
    const normalized: McpServerConfig = {
      name: config.name.trim(),
      command: config.command.trim(),
      args: config.args ?? [],
      env: config.env,
    };
    this.configs.set(normalized.name, normalized);
    if (persist) this.persist();
    return normalized;
  }

  getConfig(name: string): McpServerConfig | undefined {
    return this.configs.get(name) ?? [...this.configs.values()].find((config) => config.name.toLowerCase() === name.trim().toLowerCase());
  }

  listServers(): McpServerStatus[] {
    return [...this.configs.values()].map((config) => {
      const running = this.clients.get(config.name);
      return { config, running: Boolean(running), tools: running ? running.tools.map((tool) => tool.name) : [] };
    });
  }

  async start(name: string): Promise<McpToolDef[]> {
    const config = this.getConfig(name);
    if (!config) throw new AppError('MCP_SERVER_NOT_FOUND', `Servidor MCP não cadastrado: "${name}". Use /mcp add.`);
    const existing = this.clients.get(config.name);
    if (existing) return existing.tools;

    const client = new McpStdioClient(config);
    try {
      await client.initialize();
      const tools = await client.listTools();
      this.clients.set(config.name, { client, tools });
      this.onToolsChanged?.(config.name, tools, true);
      return tools;
    } catch (error) {
      client.close();
      const detail = client.stderrTail() ? ` Stderr: ${client.stderrTail().trim().slice(0, 300)}` : '';
      throw new AppError(
        'MCP_START_FAILED',
        `Falha ao iniciar o servidor MCP "${config.name}": ${error instanceof Error ? error.message : String(error)}${detail}`,
      );
    }
  }

  async stop(name: string): Promise<boolean> {
    const config = this.getConfig(name);
    const key = config?.name ?? name;
    const running = this.clients.get(key);
    if (!running) return false;
    this.clients.delete(key);
    running.client.close();
    this.onToolsChanged?.(key, running.tools, false);
    return true;
  }

  async stopAll(): Promise<void> {
    for (const name of [...this.clients.keys()]) await this.stop(name);
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const config = this.getConfig(serverName);
    if (!config) throw new AppError('MCP_SERVER_NOT_FOUND', `Servidor MCP não cadastrado: "${serverName}".`);
    if (!this.clients.has(config.name)) await this.start(config.name);
    const running = this.clients.get(config.name) as { client: McpStdioClient; tools: McpToolDef[] };
    if (!running.tools.some((tool) => tool.name === toolName)) {
      throw new AppError('MCP_TOOL_NOT_FOUND', `Ferramenta MCP não encontrada em "${config.name}": "${toolName}".`);
    }
    return running.client.callTool(toolName, args, signal);
  }
}
