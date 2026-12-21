import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isSensitiveRelativePath } from '../../security/sensitive.js';
import { loadScopedInstructions } from '../../projects/instructions.js';
import { IGNORED_DIRECTORY_NAMES, isInside } from '../../security/workspace.js';
import { ToolError } from '../../shared/errors.js';
import { truncateText } from '../../shared/types.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  query: z.string().min(1).max(200).describe('Text or regular expression to search for.'),
  path: z.string().min(1).max(1024).optional().default('.').describe('Relative directory to search inside the workspace.'),
  regex: z.boolean().optional().default(false).describe('Treat query as a JavaScript regular expression.'),
  caseSensitive: z.boolean().optional().default(false).describe('Match case sensitively.'),
  maxResults: z.number().int().min(1).max(200).optional().default(50).describe('Maximum number of matches to return.'),
});

const MAX_FILE_BYTES = 2_000_000;
const MAX_FILES_SCANNED = 5_000;
const MAX_REGEX_LINE_CHARS = 4_000;

interface WalkItem {
  abs: string;
  rel: string;
}

async function* walkFiles(startAbs: string, startRel: string, signal: AbortSignal): AsyncGenerator<WalkItem> {
  const queue: WalkItem[] = [{ abs: startAbs, rel: startRel === '.' ? '' : startRel }];
  while (queue.length > 0) {
    signal.throwIfAborted();
    const current = queue.shift() as WalkItem;
    let dirents;
    try {
      dirents = await fsp.readdir(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirents) {
      if (entry.name === '.diamind' || entry.name === '.ombud') continue;
      const abs = path.join(current.abs, entry.name);
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue; // nunca segue symlinks
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
        queue.push({ abs, rel });
      } else if (entry.isFile()) {
        if (!isInside(startAbs, abs)) continue;
        yield { abs, rel };
      }
    }
  }
}

export const filesystemSearchTool: ToolDefinition<typeof schema> = {
  name: 'filesystem.search',
  description:
    'Searches for literal text or a regular expression inside text files of the authorized workspace. Skips ignored directories, binary files, symlinks, sensitive files and files larger than 2 MB. Returns file path, line, column and a short preview.',
  action: 'search',
  schema,
  timeoutMs: 20_000,
  summarize: (args) => `Pesquisando "${truncateText(args.query, 40)}"`,
  async execute(args, ctx) {
    const startDir = await ctx.fs.resolveDirectory(args.path);
    const startRel = ctx.fs.relative(startDir);

    let regex: RegExp | null = null;
    if (args.regex) {
      try {
        regex = new RegExp(args.query, args.caseSensitive ? 'g' : 'gi');
      } catch (error) {
        throw new ToolError('INVALID_REGEX', `Expressão regular inválida: ${(error as Error).message}`);
      }
    }
    const needle = args.caseSensitive ? args.query : args.query.toLowerCase();

    const matches: Array<{ path: string; line: number; column: number; preview: string }> = [];
    let truncated = false;
    let filesScanned = 0;
    let skippedLargeFiles = 0;

    outer: for await (const file of walkFiles(startDir, startRel, ctx.signal)) {
      if (filesScanned >= MAX_FILES_SCANNED) {
        truncated = true;
        break;
      }
      if (isSensitiveRelativePath(file.rel)) continue;
      let stat;
      try {
        stat = await fsp.lstat(file.abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > MAX_FILE_BYTES) {
        skippedLargeFiles += 1;
        continue;
      }
      filesScanned += 1;

      let buffer: Buffer;
      try {
        buffer = await fsp.readFile(file.abs);
      } catch {
        continue;
      }
      if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) continue;
      const lines = buffer.toString('utf8').split(/\r\n|\r|\n/);

      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const fullLine = lines[lineIndex];
        let positions: number[] = [];

        if (regex) {
          const lineForRegex = fullLine.length > MAX_REGEX_LINE_CHARS ? fullLine.slice(0, MAX_REGEX_LINE_CHARS) : fullLine;
          regex.lastIndex = 0;
          let match: RegExpExecArray | null;
          let guard = 0;
          while ((match = regex.exec(lineForRegex)) !== null && guard < 100) {
            positions.push(match.index);
            if (match[0].length === 0) regex.lastIndex += 1;
            guard += 1;
          }
        } else {
          const lowerLine = args.caseSensitive ? fullLine : fullLine.toLowerCase();
          let from = 0;
          while (positions.length < 100) {
            const found = lowerLine.indexOf(needle, from);
            if (found < 0) break;
            positions.push(found);
            from = found + Math.max(1, needle.length);
          }
        }

        for (const position of positions) {
          if (matches.length >= args.maxResults) {
            truncated = true;
            break outer;
          }
          matches.push({
            path: file.rel,
            line: lineIndex + 1,
            column: position + 1,
            preview: truncateText(fullLine.trim(), 240, '…'),
          });
        }
      }
    }

    const scoped = startRel !== '.' ? await loadScopedInstructions(ctx.fs.root, startRel).catch(() => null) : null;
    return {
      path: startRel,
      ...(scoped?.text ? { scopedInstructions: scoped.text } : {}),
      query: args.query,
      regex: args.regex,
      caseSensitive: args.caseSensitive,
      matches,
      count: matches.length,
      truncated,
      filesScanned,
      ...(skippedLargeFiles > 0 ? { skippedLargeFiles } : {}),
      ...(matches.length === 0 ? { note: 'Nenhuma ocorrência encontrada.' } : {}),
    };
  },
};
