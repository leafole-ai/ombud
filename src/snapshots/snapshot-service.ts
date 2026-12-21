import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { IGNORED_DIRECTORY_NAMES } from '../security/workspace.js';

export type Manifest = Record<string, string>;

export interface Checkpoint {
  id: string;
  sessionId: string;
  runId: string | null;
  label: string;
  createdAt: string;
  before: Manifest;
  after: Manifest;
  skippedPaths: string[];
  complete: boolean;
}

export interface DraftCheckpoint {
  id: string;
  sessionId: string;
  runId: string | null;
  label: string;
  createdAt: string;
  before: Manifest;
  skippedPaths: string[];
  complete: boolean;
}

export interface RestoreResult {
  checkpointId: string;
  restored: string[];
  deleted: string[];
  conflicts: string[];
}

interface SessionIndex {
  checkpoints: string[];
  pointer: number;
}

interface ScanResult {
  manifest: Manifest;
  skippedPaths: string[];
  complete: boolean;
}

const DEFAULT_MAX_FILE_BYTES = 2_000_000;
const DEFAULT_MAX_FILES = 5_000;
const DEFAULT_MAX_TOTAL_BYTES = 200_000_000;

function toPosix(relative: string): string {
  return relative.split(path.sep).join('/');
}

function changedPaths(before: Manifest, after: Manifest, skipped: Set<string>): string[] {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter((entry) => !skipped.has(entry) && before[entry] !== after[entry]).sort();
}

/**
 * Checkpoints locais de arquivos (sem depender de Git).
 *
 * Antes da primeira mutação de uma execução, captura um manifesto do
 * workspace (caminho → SHA-256, com blobs em `.diamind/snapshots/blobs/`).
 * Ao final, se algo mudou, persiste o checkpoint com before/after.
 * Undo/redo/rewind restauram somente arquivos cujo estado atual ainda é o
 * esperado; alterações externas posteriores viram conflito e nunca são
 * sobrescritas silenciosamente.
 */
export class SnapshotService {
  constructor(
    private readonly maxFileBytes: number = DEFAULT_MAX_FILE_BYTES,
    private readonly maxFiles: number = DEFAULT_MAX_FILES,
    private readonly maxTotalBytes: number = DEFAULT_MAX_TOTAL_BYTES,
  ) {}

  private snapshotsRoot(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.diamind', 'snapshots');
  }

  private blobsDir(workspaceRoot: string): string {
    return path.join(this.snapshotsRoot(workspaceRoot), 'blobs');
  }

  private checkpointsDir(workspaceRoot: string): string {
    return path.join(this.snapshotsRoot(workspaceRoot), 'checkpoints');
  }

  private indexPath(workspaceRoot: string): string {
    return path.join(this.snapshotsRoot(workspaceRoot), 'index.json');
  }

  private async storeBlob(workspaceRoot: string, content: Buffer): Promise<string> {
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const dir = this.blobsDir(workspaceRoot);
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, sha);
    try {
      await fs.access(target);
      return sha;
    } catch {
      const temp = `${target}.tmp-${crypto.randomBytes(4).toString('hex')}`;
      await fs.writeFile(temp, content, { flag: 'wx' });
      await fs.rename(temp, target).catch(async () => {
        await fs.rm(temp, { force: true }).catch(() => undefined);
      });
      return sha;
    }
  }

  private async readBlob(workspaceRoot: string, sha: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(path.join(this.blobsDir(workspaceRoot), sha));
    } catch {
      return null;
    }
  }

  async scan(workspaceRoot: string): Promise<ScanResult> {
    const manifest: Manifest = {};
    const skippedPaths: string[] = [];
    let complete = true;
    let totalBytes = 0;

    const queue: string[] = [workspaceRoot];
    while (queue.length > 0) {
      const dir = queue.shift() as string;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = toPosix(path.relative(workspaceRoot, abs));
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (entry.name === '.diamind' || IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
          queue.push(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        if (Object.keys(manifest).length >= this.maxFiles) {
          skippedPaths.push(rel);
          complete = false;
          continue;
        }
        let stat;
        try {
          stat = await fs.stat(abs);
        } catch {
          continue;
        }
        if (stat.size > this.maxFileBytes || totalBytes + stat.size > this.maxTotalBytes) {
          skippedPaths.push(rel);
          complete = false;
          continue;
        }
        let content: Buffer;
        try {
          content = await fs.readFile(abs);
        } catch {
          skippedPaths.push(rel);
          complete = false;
          continue;
        }
        totalBytes += content.length;
        manifest[rel] = await this.storeBlob(workspaceRoot, content);
      }
    }
    return { manifest, skippedPaths, complete };
  }

  async begin(input: { workspaceRoot: string; sessionId: string; runId?: string | null; label?: string }): Promise<DraftCheckpoint> {
    const scan = await this.scan(input.workspaceRoot);
    return {
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      label: input.label ?? 'checkpoint',
      createdAt: new Date().toISOString(),
      before: scan.manifest,
      skippedPaths: scan.skippedPaths,
      complete: scan.complete,
    };
  }

  /** Persiste o checkpoint se a execução alterou arquivos. Retorna null se nada mudou. */
  async finalize(workspaceRoot: string, draft: DraftCheckpoint): Promise<Checkpoint | null> {
    const afterScan = await this.scan(workspaceRoot);
    const skipped = new Set([...draft.skippedPaths, ...afterScan.skippedPaths]);
    if (changedPaths(draft.before, afterScan.manifest, skipped).length === 0) return null;

    const checkpoint: Checkpoint = {
      id: draft.id,
      sessionId: draft.sessionId,
      runId: draft.runId,
      label: draft.label,
      createdAt: draft.createdAt,
      before: draft.before,
      after: afterScan.manifest,
      skippedPaths: [...skipped].sort(),
      complete: draft.complete && afterScan.complete,
    };
    await fs.mkdir(this.checkpointsDir(workspaceRoot), { recursive: true });
    await fs.writeFile(path.join(this.checkpointsDir(workspaceRoot), `${checkpoint.id}.json`), JSON.stringify(checkpoint, null, 2), 'utf8');

    const index = await this.loadIndex(workspaceRoot);
    const sessionIndex = index[draft.sessionId] ?? { checkpoints: [], pointer: 0 };
    // Uma nova execução após undo descarta o ramo de redo.
    sessionIndex.checkpoints = sessionIndex.checkpoints.slice(0, sessionIndex.pointer);
    sessionIndex.checkpoints.push(checkpoint.id);
    sessionIndex.pointer = sessionIndex.checkpoints.length;
    index[draft.sessionId] = sessionIndex;
    await this.saveIndex(workspaceRoot, index);
    return checkpoint;
  }

  async list(workspaceRoot: string, sessionId: string): Promise<Array<{ checkpoint: Checkpoint; applied: boolean }>> {
    const index = await this.loadIndex(workspaceRoot);
    const sessionIndex = index[sessionId];
    if (!sessionIndex) return [];
    const result: Array<{ checkpoint: Checkpoint; applied: boolean }> = [];
    for (let position = 0; position < sessionIndex.checkpoints.length; position++) {
      const checkpoint = await this.loadCheckpoint(workspaceRoot, sessionIndex.checkpoints[position]);
      if (checkpoint) result.push({ checkpoint, applied: position < sessionIndex.pointer });
    }
    return result;
  }

  async undo(workspaceRoot: string, sessionId: string): Promise<RestoreResult | null> {
    const index = await this.loadIndex(workspaceRoot);
    const sessionIndex = index[sessionId];
    if (!sessionIndex || sessionIndex.pointer <= 0) return null;
    const checkpointId = sessionIndex.checkpoints[sessionIndex.pointer - 1];
    const checkpoint = await this.loadCheckpoint(workspaceRoot, checkpointId);
    if (!checkpoint) return null;
    const skipped = new Set(checkpoint.skippedPaths);
    const paths = changedPaths(checkpoint.before, checkpoint.after, skipped);
    const expected: Record<string, string | undefined> = {};
    const desired: Record<string, string | undefined> = {};
    for (const entry of paths) {
      expected[entry] = checkpoint.after[entry];
      desired[entry] = checkpoint.before[entry];
    }
    const applied = await this.applyTransition(workspaceRoot, expected, desired);
    if (applied.conflicts.length === 0) {
      sessionIndex.pointer -= 1;
      index[sessionId] = sessionIndex;
      await this.saveIndex(workspaceRoot, index);
    }
    return { checkpointId, ...applied };
  }

  async redo(workspaceRoot: string, sessionId: string): Promise<RestoreResult | null> {
    const index = await this.loadIndex(workspaceRoot);
    const sessionIndex = index[sessionId];
    if (!sessionIndex || sessionIndex.pointer >= sessionIndex.checkpoints.length) return null;
    const checkpointId = sessionIndex.checkpoints[sessionIndex.pointer];
    const checkpoint = await this.loadCheckpoint(workspaceRoot, checkpointId);
    if (!checkpoint) return null;
    const skipped = new Set(checkpoint.skippedPaths);
    const paths = changedPaths(checkpoint.before, checkpoint.after, skipped);
    const expected: Record<string, string | undefined> = {};
    const desired: Record<string, string | undefined> = {};
    for (const entry of paths) {
      expected[entry] = checkpoint.before[entry];
      desired[entry] = checkpoint.after[entry];
    }
    const applied = await this.applyTransition(workspaceRoot, expected, desired);
    if (applied.conflicts.length === 0) {
      sessionIndex.pointer += 1;
      index[sessionId] = sessionIndex;
      await this.saveIndex(workspaceRoot, index);
    }
    return { checkpointId, ...applied };
  }

  /** Volta ao estado anterior ao checkpoint informado (desfaz ele e os posteriores aplicados). */
  async rewindTo(workspaceRoot: string, sessionId: string, checkpointId: string): Promise<RestoreResult | null> {
    const index = await this.loadIndex(workspaceRoot);
    const sessionIndex = index[sessionId];
    if (!sessionIndex) return null;
    const targetIndex = sessionIndex.checkpoints.indexOf(checkpointId);
    if (targetIndex < 0 || targetIndex >= sessionIndex.pointer) return null;

    const expected: Record<string, string | undefined> = {};
    const desired: Record<string, string | undefined> = {};
    for (let position = targetIndex; position < sessionIndex.pointer; position++) {
      const checkpoint = await this.loadCheckpoint(workspaceRoot, sessionIndex.checkpoints[position]);
      if (!checkpoint) continue;
      const skipped = new Set(checkpoint.skippedPaths);
      for (const entry of changedPaths(checkpoint.before, checkpoint.after, skipped)) {
        if (!(entry in desired)) desired[entry] = checkpoint.before[entry];
        expected[entry] = checkpoint.after[entry];
      }
    }
    const applied = await this.applyTransition(workspaceRoot, expected, desired);
    if (applied.conflicts.length === 0) {
      sessionIndex.pointer = targetIndex;
      index[sessionId] = sessionIndex;
      await this.saveIndex(workspaceRoot, index);
    }
    return { checkpointId, ...applied };
  }

  private async currentSha(workspaceRoot: string, relativePath: string): Promise<string | undefined> {
    const abs = path.join(workspaceRoot, relativePath);
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile()) return '__not_a_file__';
      if (stat.size > this.maxFileBytes) return '__large__';
      const content = await fs.readFile(abs);
      return crypto.createHash('sha256').update(content).digest('hex');
    } catch {
      return undefined;
    }
  }

  private async applyTransition(
    workspaceRoot: string,
    expected: Record<string, string | undefined>,
    desired: Record<string, string | undefined>,
  ): Promise<{ restored: string[]; deleted: string[]; conflicts: string[] }> {
    // Transacional: primeiro verifica tudo; havendo qualquer conflito, nada é aplicado.
    const conflicts: string[] = [];
    const blobs = new Map<string, Buffer>();
    for (const relativePath of Object.keys(desired).sort()) {
      const current = await this.currentSha(workspaceRoot, relativePath);
      if (current !== expected[relativePath]) {
        conflicts.push(relativePath);
        continue;
      }
      const target = desired[relativePath];
      if (target !== undefined) {
        const content = await this.readBlob(workspaceRoot, target);
        if (!content) conflicts.push(relativePath);
        else blobs.set(relativePath, content);
      }
    }
    if (conflicts.length > 0) {
      return { restored: [], deleted: [], conflicts };
    }

    const restored: string[] = [];
    const deleted: string[] = [];
    for (const relativePath of Object.keys(desired).sort()) {
      const target = desired[relativePath];
      const abs = path.join(workspaceRoot, relativePath);
      if (target === undefined) {
        await fs.rm(abs, { force: true });
        deleted.push(relativePath);
        continue;
      }
      const content = blobs.get(relativePath) as Buffer;
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const temp = `${abs}.restore-${crypto.randomBytes(4).toString('hex')}`;
      await fs.writeFile(temp, content, { flag: 'wx' });
      await fs.rename(temp, abs);
      restored.push(relativePath);
    }
    return { restored, deleted, conflicts };
  }

  private async loadCheckpoint(workspaceRoot: string, id: string): Promise<Checkpoint | null> {
    try {
      const text = await fs.readFile(path.join(this.checkpointsDir(workspaceRoot), `${id}.json`), 'utf8');
      return JSON.parse(text) as Checkpoint;
    } catch {
      return null;
    }
  }

  private async loadIndex(workspaceRoot: string): Promise<Record<string, SessionIndex>> {
    try {
      const text = await fs.readFile(this.indexPath(workspaceRoot), 'utf8');
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, SessionIndex>) : {};
    } catch {
      return {};
    }
  }

  private async saveIndex(workspaceRoot: string, index: Record<string, SessionIndex>): Promise<void> {
    await fs.mkdir(this.snapshotsRoot(workspaceRoot), { recursive: true });
    await fs.writeFile(this.indexPath(workspaceRoot), JSON.stringify(index, null, 2), 'utf8');
  }
}
