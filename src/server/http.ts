import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { AgentEvent } from '../agent/core/events.js';
import type { AgentLogger, AgentService } from '../agent/core/agent-service.js';
import type { AppConfig } from '../config.js';
import { PROVIDER_PRESETS } from '../providers/presets.js';
import type { ProviderService } from '../providers/service.js';
import type { WorkspacePolicy } from '../security/workspace.js';
import { isInside } from '../security/workspace.js';
import { redactSecrets } from '../security/redact.js';
import type { RunStore } from '../sessions/run-store.js';
import type { SessionService } from '../sessions/session-service.js';
import type { SessionRecord } from '../sessions/types.js';
import { AppError } from '../shared/errors.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TerminalExecutor } from '../tools/terminal/sandbox.js';
import { openSseChannel } from './sse.js';

export interface HttpContext {
  config: AppConfig;
  logger: AgentLogger;
  workspacePolicy: WorkspacePolicy;
  providerService: ProviderService;
  sessionService: SessionService;
  runStore: RunStore;
  toolRegistry: ToolRegistry;
  terminal: TerminalExecutor;
  agentService: AgentService;
}

const CLIENT_HEADER = 'x-diamind-client';
const CLIENT_HEADER_VALUE = 'web';
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function securityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, details?: unknown): void {
  sendJson(res, status, { error: { code, message, ...(details !== undefined ? { details } : {}) } });
}

function statusForError(error: AppError): number {
  if (
    error.code === 'SESSION_BUSY' ||
    error.code === 'SESSION_HAS_MESSAGES' ||
    error.code === 'NO_ACTIVE_PROVIDER' ||
    error.code === 'PROVIDER_SECRET_UNREADABLE'
  ) {
    return 409;
  }
  if (error.code === 'WORKSPACE_NOT_AUTHORIZED') return 403;
  if (error.code.endsWith('NOT_FOUND')) return 404;
  if (
    error.code.startsWith('INVALID_') ||
    error.code === 'EMPTY_MESSAGE' ||
    error.code === 'MESSAGE_TOO_LONG' ||
    error.code === 'BAD_REQUEST' ||
    error.code === 'WORKSPACE_INVALID'
  ) {
    return 400;
  }
  return 500;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

function requestHost(req: IncomingMessage): string {
  return String(req.headers.host ?? '').trim();
}

function hostHeaderIsLoopback(hostHeader: string): boolean {
  if (!hostHeader) return false;
  try {
    return isLoopbackHost(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
}

/**
 * Guardas para a API local:
 *  - se o servidor escuta em loopback, exige Host de loopback (mitiga DNS rebinding);
 *  - se há Origin, ele precisa ser da mesma origem do Host (sem CORS);
 *  - métodos mutantes exigem o header customizado X-Diamind-Client (mitiga CSRF
 *    simples, pois requisições cross-origin com header customizado passam por preflight).
 */
function apiRequestAllowed(req: IncomingMessage): { ok: boolean; status?: number; code?: string; message?: string } {
  const hostHeader = requestHost(req);
  if (!hostHeader) return { ok: false, status: 400, code: 'HOST_REQUIRED', message: 'Header Host ausente.' };

  const bindHost = (req.socket.localAddress ?? '').replace(/^::ffff:/, '');
  if (isLoopbackHost(bindHost) && !hostHeaderIsLoopback(hostHeader)) {
    return { ok: false, status: 403, code: 'HOST_NOT_ALLOWED', message: 'Host não permitido para a API local.' };
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host.toLowerCase() !== hostHeader.toLowerCase()) {
        return { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', message: 'Origem não permitida para a API local.' };
      }
    } catch {
      return { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', message: 'Origem inválida.' };
    }
  }
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
    return { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', message: 'Requisição cross-site bloqueada.' };
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    if (String(req.headers[CLIENT_HEADER] ?? '').toLowerCase() !== CLIENT_HEADER_VALUE) {
      return {
        ok: false,
        status: 403,
        code: 'CLIENT_HEADER_REQUIRED',
        message: `Envie o header ${CLIENT_HEADER}: ${CLIENT_HEADER_VALUE} nas requisições que alteram estado.`,
      };
    }
  }
  return { ok: true };
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLength = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AppError('PAYLOAD_TOO_LARGE', 'Corpo da requisição grande demais.');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new AppError('PAYLOAD_TOO_LARGE', 'Corpo da requisição grande demais.');
    chunks.push(buffer);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks, total).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppError('INVALID_JSON', 'Corpo da requisição não é um JSON válido.');
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AppError('BAD_REQUEST', 'Corpo da requisição deve ser um objeto JSON.');
  }
  return value as Record<string, unknown>;
}

function workspaceNameOf(workspacePath: string): string {
  const normalized = workspacePath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

function serializeSession(session: SessionRecord): SessionRecord & { workspaceName: string } {
  return { ...session, workspaceName: workspaceNameOf(session.workspacePath) };
}

interface RouteMatch {
  params: Record<string, string>;
}

function matchRoute(pattern: RegExp, pathname: string): RouteMatch | null {
  const match = pattern.exec(pathname);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(match.groups ?? {})) {
    try {
      params[key] = decodeURIComponent(value ?? '');
    } catch {
      params[key] = value ?? '';
    }
  }
  return { params };
}

const ROUTES = {
  providerTest: /^\/api\/providers\/test$/,
  providerActivate: /^\/api\/providers\/(?<id>[^/]+)\/activate$/,
  provider: /^\/api\/providers\/(?<id>[^/]+)$/,
  providers: /^\/api\/providers$/,
  workspaces: /^\/api\/workspaces$/,
  sessionMessages: /^\/api\/sessions\/(?<id>[^/]+)\/messages$/,
  session: /^\/api\/sessions\/(?<id>[^/]+)$/,
  sessions: /^\/api\/sessions$/,
  runCancel: /^\/api\/runs\/(?<runId>[^/]+)\/cancel$/,
  status: /^\/api\/status$/,
  health: /^\/api\/health$/,
  presets: /^\/api\/provider-presets$/,
};

async function handleSessionMessageSse(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HttpContext,
  sessionId: string,
): Promise<void> {
  const raw = asRecord(await readJsonBody(req, ctx.config.maxBodyBytes));
  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!content) throw new AppError('EMPTY_MESSAGE', 'A mensagem não pode ficar vazia.');
  if (content.length > 50_000) throw new AppError('MESSAGE_TOO_LONG', 'A mensagem excede o limite de 50.000 caracteres.');

  // Pré-validação antes de abrir o stream: erros aqui ainda retornam JSON com status HTTP adequado.
  await ctx.agentService.assertRunnable(sessionId);
  if (ctx.agentService.isSessionRunning(sessionId)) {
    throw new AppError('SESSION_BUSY', 'Já existe uma execução em andamento nesta conversa. Aguarde ou cancele antes de enviar outra mensagem.');
  }

  const channel = openSseChannel(res);
  let runId: string | null = null;
  let terminalSent = false;

  res.on('close', () => {
    if (!res.writableEnded && runId) ctx.agentService.cancel(runId);
  });

  const emit = (event: AgentEvent): void => {
    if (event.type === 'run_started') runId = event.runId;
    channel.send(event as unknown as { type: string } & Record<string, unknown>);
    if (event.type === 'run_completed' || event.type === 'run_failed' || event.type === 'run_cancelled') {
      terminalSent = true;
      channel.end();
    }
  };

  try {
    await ctx.agentService.run({ sessionId, userContent: content, emit });
  } catch (error) {
    if (!terminalSent) {
      const appError = error instanceof AppError ? error : null;
      const code = appError?.code ?? 'INTERNAL_ERROR';
      const message = appError?.message ?? 'Erro interno ao iniciar a execução.';
      if (!appError) ctx.logger.error(`[http] erro ao iniciar run: ${redactSecrets((error as Error).message)}`);
      channel.send({ type: 'run_failed', runId: runId ?? '', code, message });
    }
  } finally {
    channel.end();
  }
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpContext): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  if (method === 'OPTIONS') {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Método não permitido.');
    return;
  }

  // ── Health / status / presets ──────────────────────────────────────────────
  if (method === 'GET' && ROUTES.health.test(pathname)) {
    sendJson(res, 200, { ok: true, name: 'Diamind', version: ctx.config.version });
    return;
  }
  if (method === 'GET' && ROUTES.status.test(pathname)) {
    sendJson(res, 200, {
      name: 'Diamind',
      version: ctx.config.version,
      workspaceRoot: { path: ctx.workspacePolicy.allowedRoot, name: workspaceNameOf(ctx.workspacePolicy.allowedRoot) },
      terminal: ctx.terminal.getStatus(),
      limits: {
        maxIterations: ctx.config.maxIterations,
        maxContextChars: ctx.config.maxContextChars,
        providerTimeoutMs: ctx.config.providerTimeoutMs,
        commandTimeoutMs: ctx.config.commandTimeoutMs,
        maxReadBytes: ctx.config.maxReadBytes,
      },
      allowedCommands: ctx.config.allowedCommands,
    });
    return;
  }
  if (method === 'GET' && ROUTES.presets.test(pathname)) {
    sendJson(res, 200, { presets: PROVIDER_PRESETS });
    return;
  }

  // ── Providers ──────────────────────────────────────────────────────────────
  if (method === 'GET' && ROUTES.providers.test(pathname)) {
    sendJson(res, 200, ctx.providerService.listPublic());
    return;
  }
  if (method === 'POST' && ROUTES.providers.test(pathname)) {
    const body = asRecord(await readJsonBody(req, ctx.config.maxBodyBytes));
    const provider = ctx.providerService.create(body);
    sendJson(res, 201, { provider });
    return;
  }
  if (method === 'POST' && ROUTES.providerTest.test(pathname)) {
    const body = asRecord(await readJsonBody(req, ctx.config.maxBodyBytes));
    const result = await ctx.providerService.test(body);
    sendJson(res, 200, { result });
    return;
  }
  {
    const activate = method === 'POST' ? matchRoute(ROUTES.providerActivate, pathname) : null;
    if (activate) {
      const provider = ctx.providerService.activate(activate.params.id);
      sendJson(res, 200, { provider, activeProviderId: provider.id });
      return;
    }
  }
  {
    const match = matchRoute(ROUTES.provider, pathname);
    if (match) {
      if (method === 'PUT') {
        const body = asRecord(await readJsonBody(req, ctx.config.maxBodyBytes));
        const provider = ctx.providerService.update(match.params.id, body);
        sendJson(res, 200, { provider });
        return;
      }
      if (method === 'DELETE') {
        ctx.providerService.remove(match.params.id);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    }
  }

  // ── Workspaces ─────────────────────────────────────────────────────────────
  if (method === 'GET' && ROUTES.workspaces.test(pathname)) {
    const workspaces = await ctx.workspacePolicy.listWorkspaces();
    sendJson(res, 200, { allowedRoot: ctx.workspacePolicy.allowedRoot, workspaces });
    return;
  }

  // ── Sessions ───────────────────────────────────────────────────────────────
  if (method === 'GET' && ROUTES.sessions.test(pathname)) {
    sendJson(res, 200, { sessions: ctx.sessionService.list() });
    return;
  }
  if (method === 'POST' && ROUTES.sessions.test(pathname)) {
    const body = asRecord(await readJsonBody(req, ctx.config.maxBodyBytes));
    const workspaceInput = body.workspace === undefined ? '.' : body.workspace;
    if (typeof workspaceInput !== 'string') throw new AppError('INVALID_WORKSPACE', 'Workspace inválido.');
    const workspacePath = await ctx.workspacePolicy.authorize(workspaceInput);
    const title = body.title === undefined ? undefined : String(body.title);
    const session = ctx.sessionService.create({ workspacePath, title });
    sendJson(res, 201, { session: serializeSession(session) });
    return;
  }
  {
    const match = matchRoute(ROUTES.session, pathname);
    if (match) {
      const sessionId = match.params.id;
      if (method === 'GET') {
        const session = ctx.sessionService.require(sessionId);
        sendJson(res, 200, {
          session: serializeSession(session),
          messages: ctx.sessionService.getMessages(sessionId),
          toolExecutions: ctx.runStore.listToolExecutions(sessionId),
          runs: ctx.runStore.listRuns(sessionId),
        });
        return;
      }
      if (method === 'PATCH') {
        const body = asRecord(await readJsonBody(req, ctx.config.maxBodyBytes));
        const patch: { title?: string; workspacePath?: string } = {};
        if (body.title !== undefined) {
          if (typeof body.title !== 'string') throw new AppError('INVALID_TITLE', 'Título inválido.');
          patch.title = body.title;
        }
        if (body.workspace !== undefined) {
          if (typeof body.workspace !== 'string') throw new AppError('INVALID_WORKSPACE', 'Workspace inválido.');
          patch.workspacePath = await ctx.workspacePolicy.authorize(body.workspace);
        }
        if (ctx.agentService.isSessionRunning(sessionId)) {
          throw new AppError('SESSION_BUSY', 'Não é possível alterar a conversa enquanto uma execução está em andamento.');
        }
        const session = ctx.sessionService.update(sessionId, patch);
        sendJson(res, 200, { session: serializeSession(session) });
        return;
      }
      if (method === 'DELETE') {
        ctx.sessionService.require(sessionId);
        if (ctx.agentService.isSessionRunning(sessionId)) {
          throw new AppError('SESSION_BUSY', 'Cancele a execução em andamento antes de excluir a conversa.');
        }
        ctx.sessionService.delete(sessionId);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    }
  }
  {
    const match = method === 'POST' ? matchRoute(ROUTES.sessionMessages, pathname) : null;
    if (match) {
      await handleSessionMessageSse(req, res, ctx, match.params.id);
      return;
    }
  }
  {
    const match = method === 'POST' ? matchRoute(ROUTES.runCancel, pathname) : null;
    if (match) {
      const cancelled = ctx.agentService.cancel(match.params.runId);
      sendJson(res, 200, { cancelled });
      return;
    }
  }

  sendError(res, 404, 'NOT_FOUND', 'Rota não encontrada.');
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL, config: AppConfig): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Método não permitido.');
    return;
  }
  const dist = config.frontendDist;
  const indexFile = path.join(dist, 'index.html');

  const sendIndex = async (): Promise<void> => {
    let html: Buffer;
    try {
      html = await fsp.readFile(indexFile);
    } catch {
      const fallback = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Diamind</title><body style="font-family:system-ui;background:#0a0f0d;color:#e6efe9;padding:40px"><h1>Diamind</h1><p>Frontend ainda não compilado. Execute <code>npm run build</code> ou use <code>npm run dev</code> (Vite em http://localhost:5173).</p></body></html>`;
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fallback);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': html.length });
    res.end(method === 'HEAD' ? undefined : html);
  };

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendError(res, 400, 'BAD_REQUEST', 'Caminho inválido.');
    return;
  }
  if (pathname.includes('\0')) {
    sendError(res, 400, 'BAD_REQUEST', 'Caminho inválido.');
    return;
  }
  if (pathname === '/' || pathname === '/index.html') {
    await sendIndex();
    return;
  }

  const resolvedDist = path.resolve(dist);
  const candidate = path.resolve(resolvedDist, `.${pathname}`);
  if (!isInside(resolvedDist, candidate)) {
    sendError(res, 403, 'FORBIDDEN', 'Acesso negado.');
    return;
  }

  let real: string;
  try {
    real = await fsp.realpath(candidate);
  } catch {
    if (!path.extname(pathname)) {
      await sendIndex();
      return;
    }
    sendError(res, 404, 'NOT_FOUND', 'Arquivo não encontrado.');
    return;
  }
  let realDist: string;
  try {
    realDist = await fsp.realpath(resolvedDist);
  } catch {
    await sendIndex();
    return;
  }
  if (!isInside(realDist, real)) {
    sendError(res, 403, 'FORBIDDEN', 'Acesso negado.');
    return;
  }
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(real);
  } catch {
    sendError(res, 404, 'NOT_FOUND', 'Arquivo não encontrado.');
    return;
  }
  if (!stat.isFile()) {
    await sendIndex();
    return;
  }

  const ext = path.extname(real).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const immutable = pathname.startsWith('/assets/');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(real)
    .on('error', () => {
      if (!res.headersSent) sendError(res, 500, 'INTERNAL_ERROR', 'Falha ao ler o arquivo.');
      else res.destroy();
    })
    .pipe(res);
}

/** Cria o servidor HTTP (API + frontend estático). Não inicia o listen. */
export function createHttpServer(ctx: HttpContext): http.Server {
  const server = http.createServer((req, res) => {
    void (async () => {
      securityHeaders(res);
      const method = (req.method ?? 'GET').toUpperCase();
      const hostHeader = requestHost(req);
      const base = hostHeader ? `http://${hostHeader}` : 'http://localhost';
      let url: URL;
      try {
        url = new URL(req.url ?? '/', base);
      } catch {
        sendError(res, 400, 'BAD_REQUEST', 'URL inválida.');
        return;
      }

      if (!url.pathname.startsWith('/api/')) {
        try {
          await serveStatic(req, res, url, ctx.config);
        } catch (error) {
          ctx.logger.error(`[http] erro ao servir estático: ${(error as Error).message}`);
          if (!res.headersSent) sendError(res, 500, 'INTERNAL_ERROR', 'Erro interno.');
          else res.destroy();
        }
        return;
      }

      const guard = apiRequestAllowed(req);
      if (!guard.ok) {
        sendError(res, guard.status ?? 403, guard.code ?? 'FORBIDDEN', guard.message ?? 'Requisição bloqueada.');
        req.resume();
        return;
      }

      try {
        await handleApi(req, res, url, ctx);
      } catch (error) {
        if (res.headersSent) {
          // SSE já iniciado: encerra com um evento de erro se possível.
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof AppError) {
          const status = statusForError(error);
          if (status >= 500) ctx.logger.error(`[http] ${method} ${url.pathname}: ${error.code}: ${redactSecrets(error.message)}`);
          sendError(res, status, error.code, error.message, error.details);
        } else {
          ctx.logger.error(`[http] ${method} ${url.pathname}: erro interno: ${redactSecrets((error as Error).message ?? String(error))}`);
          sendError(res, 500, 'INTERNAL_ERROR', 'Erro interno do servidor.');
        }
      }
    })();
  });

  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  return server;
}
