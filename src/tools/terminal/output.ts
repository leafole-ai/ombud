import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  executionId: z.string().min(1).max(120).optional().describe('Execution ID returned by terminal.execute. Defaults to the most recent command.'),
  stream: z.enum(['both', 'stdout', 'stderr']).optional().default('both').describe('Which stream(s) to return.'),
  tailLines: z.number().int().min(1).max(500).optional().default(80).describe('Return only the last N lines of each requested stream.'),
});

function tailLines(text: string, count: number): string {
  if (!text) return '';
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length <= count) return text;
  return `[... ${lines.length - count} linha(s) anteriores omitidas ...]\n${lines.slice(-count).join('\n')}`;
}

export const terminalOutputTool: ToolDefinition<typeof schema> = {
  name: 'terminal.output',
  description:
    'Returns the stdout/stderr of a command executed earlier in this task (by executionId, or the most recent one). Use it to inspect output that was truncated in the terminal.execute result.',
  action: 'output',
  schema,
  timeoutMs: 5_000,
  summarize: (args) => (args.executionId ? `Consultando saída de ${args.executionId}` : 'Consultando última saída de comando'),
  async execute(args, ctx) {
    const output = ctx.getCommandOutput(args.executionId);
    if (!output) {
      throw new ToolError(
        'NO_OUTPUT',
        args.executionId
          ? `Nenhuma execução de comando encontrada com executionId "${args.executionId}" nesta tarefa.`
          : 'Nenhum comando foi executado nesta tarefa até agora.',
      );
    }
    return {
      executionId: output.executionId,
      command: output.command,
      cwd: output.cwd,
      exitCode: output.exitCode,
      succeeded: output.succeeded,
      sandbox: output.sandbox,
      durationMs: output.durationMs,
      truncated: output.truncated,
      ...(args.stream !== 'stderr' ? { stdout: tailLines(output.stdout, args.tailLines) } : {}),
      ...(args.stream !== 'stdout' ? { stderr: tailLines(output.stderr, args.tailLines) } : {}),
    };
  },
};
