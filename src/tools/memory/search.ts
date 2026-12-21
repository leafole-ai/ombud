import { z } from 'zod';
import { searchMemory } from '../../memory/memory-service.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  query: z.string().min(1).max(200).describe('Text to find in the persistent project memory (.diamind/memory).'),
  maxResults: z.number().int().min(1).max(100).optional().default(30).describe('Maximum matches to return.'),
});

export const memorySearchTool: ToolDefinition<typeof schema> = {
  name: 'memory.search',
  description:
    'Searches the persistent project memory (.diamind/memory) for a text. Use it to recall architecture notes, decisions, conventions and known issues saved from previous sessions. Does not write anything.',
  action: 'read',
  schema,
  summarize: (args) => `Consultando memória: "${args.query.slice(0, 40)}"`,
  async execute(args, ctx) {
    const matches = await searchMemory(ctx.fs.root, args.query, args.maxResults);
    return {
      query: args.query,
      matches,
      count: matches.length,
      ...(matches.length === 0 ? { note: 'Nenhuma memória encontrada para este termo.' } : {}),
    };
  },
};
