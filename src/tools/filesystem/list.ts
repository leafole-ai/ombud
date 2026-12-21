import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isSensitiveRelativePath } from '../../security/sensitive.js';
import { loadScopedInstructions } from '../../projects/instructions.js';
import { IGNORED_DIRECTORY_NAMES } from '../../security/workspace.js';
import { truncateText } from '../../shared/types.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  path: z.string().min(1).max(1024).optional().default('.').describe('Relative directory path inside the workspace.'),
  depth: z.number().int().min(1).max(4).optional().default(2).describe('How many directory levels to list (1-4).'),
  includeIgnored: z
    .boolean()
    .optional()
    .default(false)
    .describe('When true, ignored directories such as node_modules and dist are shown as entries but not traversed.'),
  limit: z.number().int().min(1).max(500).optional().default(200).describe('Maximum number of entries to return.'),
});

interface ListedEntry {
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size?: number;
  ignored?: boolean;
  sensitive?: boolean;
}

export const filesystemListTool: ToolDefinition<typeof schema> = {
  name: 'filesystem.list',
  description:
    'Lists files and directories inside the authorized workspace. Use relative paths only. Noisy directories (node_modules, .git, dist, etc.) are skipped by default. Symlinks are reported but never followed.',
  action: 'list',
  schema,
  timeoutMs: 15_000,
  summarize: (args) => `Listar ${args.path === '.' ? 'raiz do workspace' : truncateText(args.path, 60)}`,
  async execute(args, ctx) {
    const startDir = await ctx.fs.resolveDirectory(args.path);
    const startRel = ctx.fs.relative(startDir);
    const entries: ListedEntry[] = [];
    let truncated = false;

    interface QueueItem {
      abs: string;
      rel: string;
      level: number;
    }
    const queue: QueueItem[] = [{ abs: startDir, rel: startRel === '.' ? '' : startRel, level: 1 }];

    outer: while (queue.length > 0) {
      ctx.signal.throwIfAborted();
      const current = queue.shift() as QueueItem;
      let dirents;
      try {
        dirents = await fsp.readdir(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      dirents.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });

      for (const entry of dirents) {
        if (entry.name === '.diamind' || entry.name === '.ombud') continue;
        const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        const abs = path.join(current.abs, entry.name);

        if (entry.isDirectory()) {
          const isIgnored = IGNORED_DIRECTORY_NAMES.has(entry.name);
          if (isIgnored && !args.includeIgnored) continue;
          if (entries.length >= args.limit) {
            truncated = true;
            break outer;
          }
          entries.push({ path: rel, type: 'directory', ...(isIgnored ? { ignored: true } : {}) });
          if (!isIgnored && current.level < args.depth) {
            queue.push({ abs, rel, level: current.level + 1 });
          }
          continue;
        }

        if (entries.length >= args.limit) {
          truncated = true;
          break outer;
        }
        if (entry.isSymbolicLink()) {
          entries.push({ path: rel, type: 'symlink' });
        } else if (entry.isFile()) {
          let size: number | undefined;
          try {
            size = (await fsp.stat(abs)).size;
          } catch {
            size = undefined;
          }
          entries.push({
            path: rel,
            type: 'file',
            ...(size !== undefined ? { size } : {}),
            ...(isSensitiveRelativePath(rel) ? { sensitive: true } : {}),
          });
        } else {
          entries.push({ path: rel, type: 'other' });
        }
      }
    }

    const scoped = startRel !== '.' ? await loadScopedInstructions(ctx.fs.root, startRel).catch(() => null) : null;
    return {
      path: startRel,
      entries,
      count: entries.length,
      truncated,
      ...(scoped?.text ? { scopedInstructions: scoped.text } : {}),
      ...(truncated ? { note: 'Limite de entradas ou profundidade atingido. Refine o caminho ou aumente o limite.' } : {}),
    };
  },
};
