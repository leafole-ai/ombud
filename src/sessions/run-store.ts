import type { DiamindDatabase } from '../database/database.js';
import { nowIso } from '../shared/types.js';
import type { RunRecord, ToolExecutionRecord } from './types.js';

interface RunRow {
  id: string;
  session_id: string;
  provider_id: string | null;
  provider_name: string;
  model: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  error: string | null;
  iterations: number;
  started_at: string;
  finished_at: string | null;
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    model: row.model,
    status: row.status,
    error: row.error,
    iterations: Number(row.iterations ?? 0),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

interface ToolExecutionRow {
  id: string;
  run_id: string;
  session_id: string;
  tool_name: string;
  arguments: string;
  status: 'running' | 'completed' | 'failed';
  result: string | null;
  error: string | null;
  duration_ms: number | null;
  started_at: string;
  finished_at: string | null;
}

function mapExecution(row: ToolExecutionRow): ToolExecutionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    arguments: row.arguments,
    status: row.status,
    result: row.result,
    error: row.error,
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/** Persistência de execuções (runs) e do histórico de ferramentas. */
export class RunStore {
  constructor(private readonly db: DiamindDatabase) {}

  createRun(input: {
    id: string;
    sessionId: string;
    providerId: string | null;
    providerName: string;
    model: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, session_id, provider_id, provider_name, model, status, iterations, started_at)
         VALUES (?, ?, ?, ?, ?, 'running', 0, ?)`,
      )
      .run(input.id, input.sessionId, input.providerId, input.providerName, input.model, nowIso());
  }

  finishRun(
    id: string,
    input: { status: 'completed' | 'failed' | 'cancelled'; error?: string | null; iterations: number },
  ): void {
    this.db
      .prepare('UPDATE runs SET status = ?, error = ?, iterations = ?, finished_at = ? WHERE id = ?')
      .run(input.status, input.error ?? null, input.iterations, nowIso(), id);
  }

  /** Marca execuções que ficaram "running" após um encerramento abrupto do servidor. */
  markInterruptedRuns(): number {
    const result = this.db
      .prepare(
        `UPDATE runs SET status = 'cancelled', error = ?, finished_at = ? WHERE status = 'running'`,
      )
      .run('Execução interrompida pelo encerramento do servidor.', nowIso());
    this.db
      .prepare(`UPDATE tool_executions SET status = 'failed', error = COALESCE(error, ?), finished_at = ? WHERE status = 'running'`)
      .run('Execução interrompida pelo encerramento do servidor.', nowIso());
    return Number(result.changes);
  }

  createToolExecution(input: {
    id: string;
    runId: string;
    sessionId: string;
    toolName: string;
    arguments: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO tool_executions (id, run_id, session_id, tool_name, arguments, status, started_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(input.id, input.runId, input.sessionId, input.toolName, input.arguments, nowIso());
  }

  finishToolExecution(
    id: string,
    input: { status: 'completed' | 'failed'; result?: string | null; error?: string | null; durationMs: number },
  ): void {
    this.db
      .prepare(
        `UPDATE tool_executions SET status = ?, result = ?, error = ?, duration_ms = ?, finished_at = ? WHERE id = ?`,
      )
      .run(input.status, input.result ?? null, input.error ?? null, Math.max(0, Math.round(input.durationMs)), nowIso(), id);
  }

  listRuns(sessionId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(sessionId) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  listToolExecutions(sessionId: string): ToolExecutionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tool_executions WHERE session_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(sessionId) as unknown as ToolExecutionRow[];
    return rows.map(mapExecution);
  }
}
