import fsp from 'node:fs/promises';
import readline from 'node:readline';
import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import { loadScopedInstructions } from '../../projects/instructions.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  path: z.string().min(1).max(1024).describe('Relative path of the file inside the workspace.'),
  startLine: z.number().int().min(1).optional().describe('First line to return (1-based, inclusive).'),
  endLine: z.number().int().min(1).optional().describe('Last line to return (1-based, inclusive).'),
});

const MAX_LINES_PER_READ = 5_000;

function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index++) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export const filesystemReadTool: ToolDefinition<typeof schema> = {
  name: 'filesystem.read',
  description:
    'Reads a UTF-8 text file inside the authorized workspace, optionally limited to a line range. Sensitive files (such as .env or private keys) and binary files are blocked. Large files are truncated; use startLine/endLine to page through them.',
  action: 'read',
  schema,
  timeoutMs: 15_000,
  summarize: (args) => `Lendo ${args.path}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const rel = ctx.fs.relative(abs);
    const scopedDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const scopedBundle = scopedDir ? await loadScopedInstructions(ctx.fs.root, scopedDir).catch(() => null) : null;
    const scopedField = scopedBundle?.text ? { scopedInstructions: scopedBundle.text } : {};
    const stat = await fsp.stat(abs);
    if (args.startLine !== undefined && args.endLine !== undefined && args.endLine < args.startLine) {
      throw new ToolError('INVALID_RANGE', 'endLine precisa ser maior ou igual a startLine.');
    }

    const maxBytes = ctx.config.maxReadBytes;

    // Verificação de binário antes de qualquer leitura completa.
    const handle = await fsp.open(abs, 'r');
    try {
      const probe = Buffer.alloc(Math.min(8192, stat.size));
      if (probe.length > 0) await handle.read(probe, 0, probe.length, 0);
      if (isBinaryBuffer(probe)) {
        throw new ToolError('BINARY_FILE', `O arquivo "${rel}" parece ser binário e não pode ser lido como texto.`);
      }
    } finally {
      await handle.close();
    }

    if (stat.size === 0) {
      return { path: rel, ...scopedField, content: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false, bytes: 0, size: 0 };
    }

    if (stat.size <= maxBytes) {
      const buffer = await fsp.readFile(abs);
      const original = stripBom(buffer.toString('utf8'));
      const lines = original.split(/\r\n|\r|\n/);
      const totalLines = lines.length;

      if (args.startLine === undefined && args.endLine === undefined) {
        return {
          path: rel, ...scopedField,
          content: original,
          startLine: 1,
          endLine: totalLines,
          totalLines,
          truncated: false,
          bytes: buffer.byteLength,
          size: stat.size,
        };
      }

      const start = args.startLine ?? 1;
      const end = Math.min(args.endLine ?? totalLines, totalLines);
      if (start > totalLines) {
        throw new ToolError('LINE_OUT_OF_RANGE', `startLine ${start} excede o total de ${totalLines} linhas do arquivo.`);
      }
      const content = lines.slice(start - 1, end).join('\n');
      return {
        path: rel, ...scopedField,
        content,
        startLine: start,
        endLine: end,
        totalLines,
        truncated: false,
        bytes: Buffer.byteLength(content, 'utf8'),
        size: stat.size,
      };
    }

    // Arquivo maior que o limite: lê em streaming apenas o intervalo pedido,
    // parando assim que o intervalo ou o limite de bytes for atingido.
    const wantStart = args.startLine ?? 1;
    const wantEnd = args.endLine ?? Number.MAX_SAFE_INTEGER;
    const collected: string[] = [];
    let bytes = 0;
    let lineNumber = 0;
    let stoppedEarly = false;
    let completedRequestedRange = false;

    const stream = (await import('node:fs')).createReadStream(abs, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const rawLine of rl) {
        ctx.signal.throwIfAborted();
        lineNumber += 1;
        if (lineNumber < wantStart) continue;
        if (lineNumber > wantEnd) {
          completedRequestedRange = true;
          break;
        }
        if (collected.length >= MAX_LINES_PER_READ) {
          stoppedEarly = true;
          break;
        }
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const addition = Buffer.byteLength(line, 'utf8') + (collected.length > 0 ? 1 : 0);
        if (bytes + addition > maxBytes) {
          stoppedEarly = true;
          break;
        }
        collected.push(line);
        bytes += addition;
        if (lineNumber >= wantEnd) {
          completedRequestedRange = true;
          break;
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    if (collected.length === 0 && wantStart > lineNumber && !stoppedEarly) {
      throw new ToolError(
        'LINE_OUT_OF_RANGE',
        lineNumber > 0
          ? `startLine ${wantStart} excede o total de ${lineNumber} linhas do arquivo.`
          : 'O arquivo não possui linhas para o intervalo informado.',
      );
    }

    const truncated = stoppedEarly && !completedRequestedRange;
    const content = collected.join('\n');
    const startLine = collected.length > 0 ? wantStart : 0;
    return {
      path: rel, ...scopedField,
      content,
      startLine,
      endLine: collected.length > 0 ? wantStart + collected.length - 1 : 0,
      totalLines: truncated || args.endLine !== undefined ? null : lineNumber,
      truncated,
      bytes: Buffer.byteLength(content, 'utf8'),
      size: stat.size,
      note:
        collected.length === 0
          ? 'Nenhuma linha retornada: o intervalo começa além do ponto em que a leitura foi interrompida pelo limite de bytes/linhas. Use um startLine menor ou aumente a paginação.'
          : 'Arquivo maior que o limite de leitura. O conteúdo retornado é um recorte; use startLine/endLine para ler outras partes.',
    };
  },
};
