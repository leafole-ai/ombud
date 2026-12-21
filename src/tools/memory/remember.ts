import { z } from 'zod';
import { rememberInProject } from '../../memory/memory-service.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  topic: z
    .string()
    .min(1)
    .max(80)
    .describe('Memory topic, e.g. "architecture", "decisions", "conventions", "known-issues".'),
  content: z.string().min(1).max(5_000).describe('Durable fact to remember for future sessions (not a transcript dump).'),
  source: z.string().max(120).optional().describe('Optional origin note, e.g. "session 2026-01-01" or a file path.'),
});

export const memoryRememberTool: ToolDefinition<typeof schema> = {
  name: 'memory.remember',
  description:
    'Persists a durable fact in the project memory (.diamind/memory/<topic>.md) for future sessions. Use only for stable decisions, conventions, architecture notes or known problems — never dump whole conversations. Duplicates are detected. Subject to the memory.remember permission.',
  action: 'write',
  schema,
  summarize: (args) => `Memorizando em "${args.topic}"`,
  async execute(args, ctx) {
    const result = await rememberInProject(ctx.fs.root, { topic: args.topic, content: args.content, source: args.source });
    return {
      topic: result.topic,
      path: `.diamind/memory/${result.topic}.md`,
      added: result.added,
      ...(result.added ? {} : { note: 'Esta informação já estava na memória deste tópico.' }),
    };
  },
};
