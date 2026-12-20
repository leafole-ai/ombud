import fsp from 'node:fs/promises';
import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  path: z.string().min(1).max(1024).describe('Relative path of an existing text file inside the workspace.'),
  oldText: z.string().min(1).max(500_000).describe('Exact text to find. Must match literally, including whitespace and indentation.'),
  newText: z.string().max(2_000_000).describe('Replacement text.'),
  replaceAll: z
    .boolean()
    .optional()
    .default(false)
    .describe('Replace every occurrence. When false (default), oldText must occur exactly once.'),
});

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let position = 0;
  while (true) {
    const found = haystack.indexOf(needle, position);
    if (found < 0) break;
    count += 1;
    position = found + needle.length;
    if (count > 10_000) break;
  }
  return count;
}

export const filesystemEditTool: ToolDefinition<typeof schema> = {
  name: 'filesystem.edit',
  description:
    'Edits an existing text file by replacing an exact literal snippet. By default oldText must occur exactly once, guaranteeing a precise change. The result is written atomically and verified by reading back the file.',
  action: 'edit',
  schema,
  timeoutMs: 20_000,
  summarize: (args) => `Editando ${args.path}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const stat = await fsp.stat(abs);
    if (stat.size > ctx.config.maxWriteBytes) {
      throw new ToolError('FILE_TOO_LARGE', `O arquivo tem ${stat.size} bytes e excede o limite de edição de ${ctx.config.maxWriteBytes} bytes.`);
    }
    const buffer = await fsp.readFile(abs);
    if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
      throw new ToolError('BINARY_FILE', 'O arquivo parece ser binário e não pode ser editado como texto.');
    }
    const content = buffer.toString('utf8');
    const occurrences = countOccurrences(content, args.oldText);

    if (occurrences === 0) {
      throw new ToolError(
        'TEXT_NOT_FOUND',
        'O trecho "oldText" não foi encontrado no arquivo. Leia o arquivo novamente e copie o trecho exatamente como ele aparece (incluindo espaços e quebras de linha).',
      );
    }
    if (occurrences > 1 && !args.replaceAll) {
      throw new ToolError(
        'AMBIGUOUS_MATCH',
        `O trecho "oldText" aparece ${occurrences} vezes no arquivo. Inclua mais contexto para que a correspondência seja única ou use replaceAll: true.`,
      );
    }

    const updated = args.replaceAll
      ? content.split(args.oldText).join(args.newText)
      : content.replace(args.oldText, () => args.newText);

    const byteLength = Buffer.byteLength(updated, 'utf8');
    if (byteLength > ctx.config.maxWriteBytes) {
      throw new ToolError('FILE_TOO_LARGE', `O resultado da edição excede o limite de ${ctx.config.maxWriteBytes} bytes.`);
    }

    const result = await ctx.fs.writeVerified(args.path, updated);
    return {
      path: result.path,
      replacements: args.replaceAll ? occurrences : 1,
      bytes: result.bytes,
      sha256: result.sha256,
      verified: true,
    };
  },
};
