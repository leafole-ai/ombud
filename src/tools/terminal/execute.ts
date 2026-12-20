import crypto from 'node:crypto';
import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import { truncateText } from '../../shared/types.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  command: z.string().min(1).max(2000).describe('A single command line, e.g. "npm test" or "node scripts/build.js". No shell operators (pipes, &&, ;, redirection).'),
  cwd: z.string().min(1).max(1024).optional().default('.').describe('Relative working directory inside the workspace. Defaults to the workspace root.'),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional().describe('Timeout in milliseconds (1000-300000). Defaults to the server command timeout.'),
});

export const terminalExecuteTool: ToolDefinition<typeof schema> = {
  name: 'terminal.execute',
  description:
    'Runs one authorized development command inside the workspace (allowlist configured by the server: node, npm, npx, pnpm, yarn, tsc, vitest, jest, eslint, prettier, git read-only). No shell: pipes, chaining, redirection, command substitution, absolute paths, "..", and destructive commands are blocked. Environment variables are sanitized. Returns executionId, exit code, stdout and stderr; a non-zero exit code is a valid result, not a tool failure.',
  action: 'execute',
  schema,
  timeoutMs: 310_000,
  summarize: (args) => `Executando: ${truncateText(args.command, 80)}`,
  async execute(args, ctx) {
    const cwdAbs = args.cwd === '.' ? ctx.fs.root : await ctx.fs.resolveDirectory(args.cwd);
    const executionId = `cmd_${crypto.randomUUID()}`;
    const timeoutMs = args.timeoutMs ?? ctx.config.commandTimeoutMs;

    const output = await ctx.terminal.run({
      executionId,
      command: args.command,
      cwdAbs,
      workspaceRoot: ctx.fs.root,
      timeoutMs,
      signal: ctx.signal,
      onSpawn: () => ctx.reportStatus('awaiting_result', 'Aguardando resultado do comando…'),
    });
    ctx.registerCommandOutput(output);

    if (output.cancelled) {
      throw new ToolError('COMMAND_CANCELLED', 'O comando foi cancelado e encerrado.', {
        executionId,
        exitCode: output.exitCode,
        stdout: truncateText(output.stdout, 8_000),
        stderr: truncateText(output.stderr, 4_000),
      });
    }
    if (output.timedOut) {
      throw new ToolError('COMMAND_TIMEOUT', `O comando excedeu o tempo limite de ${Math.round(timeoutMs / 1000)}s e foi encerrado.`, {
        executionId,
        exitCode: output.exitCode,
        stdout: truncateText(output.stdout, 8_000),
        stderr: truncateText(output.stderr, 4_000),
      });
    }

    return {
      executionId,
      command: args.command,
      cwd: output.cwd,
      exitCode: output.exitCode,
      succeeded: output.succeeded,
      stdout: output.stdout,
      stderr: output.stderr,
      truncated: output.truncated,
      durationMs: output.durationMs,
      sandbox: output.sandbox,
      ...(output.succeeded ? {} : { note: 'O comando terminou com código diferente de zero. Leia stdout/stderr para diagnosticar.' }),
    };
  },
};
