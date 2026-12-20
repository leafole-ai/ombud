import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  path: z.string().min(1).max(1024).describe('Relative file path inside the workspace. Parent directories are created if needed.'),
  content: z.string().max(2_000_000).describe('Full UTF-8 content to write. Replaces the file if it already exists.'),
});

export const filesystemWriteTool: ToolDefinition<typeof schema> = {
  name: 'filesystem.write',
  description:
    'Creates or replaces a text file inside the authorized workspace. Writes are atomic and verified by reading back the SHA-256 hash. Sensitive files (.env, private keys, .git internals) are blocked.',
  action: 'write',
  schema,
  timeoutMs: 20_000,
  summarize: (args) => `Escrevendo ${args.path}`,
  async execute(args, ctx) {
    const byteLength = Buffer.byteLength(args.content, 'utf8');
    if (byteLength > ctx.config.maxWriteBytes) {
      throw new ToolError(
        'FILE_TOO_LARGE',
        `O conteúdo tem ${byteLength} bytes e excede o limite de ${ctx.config.maxWriteBytes} bytes por escrita.`,
      );
    }
    const result = await ctx.fs.writeVerified(args.path, args.content);
    return {
      path: result.path,
      bytes: result.bytes,
      sha256: result.sha256,
      created: result.created,
      verified: true,
      note: result.created ? 'Arquivo criado e verificado.' : 'Arquivo substituído e verificado.',
    };
  },
};
