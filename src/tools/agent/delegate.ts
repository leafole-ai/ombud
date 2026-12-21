import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  agent: z.string().min(1).max(80).describe('Specialized agent name: explore, reviewer, builder, or a custom agent from .diamind/agents.'),
  task: z.string().min(1).max(10_000).describe('Self-contained task for the subagent (it does not see this conversation).'),
});

export const MAX_DELEGATION_DEPTH = 1;

export const agentDelegateTool: ToolDefinition<typeof schema> = {
  name: 'agent.delegate',
  description:
    'Delegates a self-contained task to a specialized subagent (explore, reviewer, builder or custom .diamind/agents/*.md). The subagent runs in an isolated child session with its own mode, tools, limits and optional model, and returns a summary. Depth is limited to 1: subagents cannot delegate further.',
  action: 'execute',
  schema,
  timeoutMs: 240_000,
  summarize: (args) => `Delegando para ${args.agent}`,
  async execute(args, ctx) {
    if (!ctx.delegate) {
      throw new ToolError('DELEGATE_UNAVAILABLE', 'A delegação de agentes não está configurada nesta execução.');
    }
    if (ctx.delegationDepth >= MAX_DELEGATION_DEPTH) {
      throw new ToolError(
        'DELEGATION_DEPTH_EXCEEDED',
        `Limite de profundidade de delegação atingido (${MAX_DELEGATION_DEPTH}). Subagentes não podem delegar novas tarefas.`,
      );
    }
    const result = await ctx.delegate.delegate(
      { agent: args.agent, task: args.task },
      {
        depth: ctx.delegationDepth,
        workspaceRoot: ctx.workspaceRoot,
        sessionId: ctx.sessionId,
        signal: ctx.signal,
        requestPermission: ctx.requestPermission,
        onProgress: (label) => ctx.reportStatus('executing_tool', label),
      },
    );
    return result;
  },
};
