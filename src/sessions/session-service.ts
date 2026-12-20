import crypto from 'node:crypto';
import type { DiamindDatabase } from '../database/database.js';
import { AppError } from '../shared/errors.js';
import { nowIso, type ToolCall } from '../shared/types.js';
import type { MessageRecord, MessageRole, SessionRecord, SessionSummary } from './types.js';

interface SessionRow {
  id: string;
  title: string;
  workspace_path: string;
  created_at: string;
  updated_at: string;
  message_count?: number;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: MessageRole;
  content: string;
  tool_calls: string | null;
  tool_call_id: string | null;
  name: string | null;
  created_at: string;
}

const DEFAULT_TITLE = 'Nova conversa';
const MAX_TITLE_LENGTH = 120;

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    title: row.title,
    workspacePath: row.workspace_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): MessageRecord {
  let toolCalls: ToolCall[] | null = null;
  if (row.tool_calls) {
    try {
      const parsed = JSON.parse(row.tool_calls) as unknown;
      toolCalls = Array.isArray(parsed) ? (parsed as ToolCall[]) : null;
    } catch {
      toolCalls = null;
    }
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    toolCalls,
    toolCallId: row.tool_call_id,
    name: row.name,
    createdAt: row.created_at,
  };
}

function workspaceNameOf(workspacePath: string): string {
  const normalized = workspacePath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

function normalizeTitle(title: string): string {
  const cleaned = title.replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new AppError('INVALID_TITLE', 'O título não pode ficar vazio.');
  return cleaned.slice(0, MAX_TITLE_LENGTH);
}

export class SessionService {
  constructor(private readonly db: DiamindDatabase) {}

  create(input: { workspacePath: string; title?: string }): SessionRecord {
    const now = nowIso();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      title: input.title ? normalizeTitle(input.title) : DEFAULT_TITLE,
      workspacePath: input.workspacePath,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare('INSERT INTO sessions (id, title, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(session.id, session.title, session.workspacePath, session.createdAt, session.updatedAt);
    return session;
  }

  list(): SessionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s
         ORDER BY s.updated_at DESC, s.rowid DESC`,
      )
      .all() as unknown as SessionRow[];
    return rows.map((row) => ({
      ...mapSession(row),
      messageCount: Number(row.message_count ?? 0),
      workspaceName: workspaceNameOf(row.workspace_path),
    }));
  }

  get(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }

  require(id: string): SessionRecord {
    const session = this.get(id);
    if (!session) throw new AppError('SESSION_NOT_FOUND', 'Conversa não encontrada.');
    return session;
  }

  update(id: string, patch: { title?: string; workspacePath?: string }): SessionRecord {
    const current = this.require(id);
    const nextTitle = patch.title !== undefined ? normalizeTitle(patch.title) : current.title;
    let nextWorkspace = current.workspacePath;

    if (patch.workspacePath !== undefined && patch.workspacePath !== current.workspacePath) {
      const count = this.messageCount(id);
      if (count > 0) {
        throw new AppError(
          'SESSION_HAS_MESSAGES',
          'Não é possível trocar o workspace de uma conversa que já possui mensagens. Crie uma nova conversa.',
        );
      }
      nextWorkspace = patch.workspacePath;
    }

    const now = nowIso();
    this.db
      .prepare('UPDATE sessions SET title = ?, workspace_path = ?, updated_at = ? WHERE id = ?')
      .run(nextTitle, nextWorkspace, now, id);
    return { ...current, title: nextTitle, workspacePath: nextWorkspace, updatedAt: now };
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  messageCount(sessionId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?').get(sessionId) as
      | { count?: number }
      | undefined;
    return Number(row?.count ?? 0);
  }

  addMessage(input: {
    id?: string;
    sessionId: string;
    role: MessageRole;
    content: string;
    toolCalls?: ToolCall[] | null;
    toolCallId?: string | null;
    name?: string | null;
  }): MessageRecord {
    this.require(input.sessionId);
    const message: MessageRecord = {
      id: input.id ?? crypto.randomUUID(),
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      toolCalls: input.toolCalls && input.toolCalls.length > 0 ? input.toolCalls : null,
      toolCallId: input.toolCallId ?? null,
      name: input.name ?? null,
      createdAt: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, tool_calls, tool_call_id, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.sessionId,
        message.role,
        message.content,
        message.toolCalls ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId,
        message.name,
        message.createdAt,
      );
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(message.createdAt, input.sessionId);
    return message;
  }

  getMessages(sessionId: string): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as unknown as MessageRow[];
    return rows.map(mapMessage);
  }

  touch(sessionId: string): void {
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(nowIso(), sessionId);
  }
}
