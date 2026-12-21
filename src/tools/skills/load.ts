import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import { discoverSkills, loadSkill } from '../../skills/skill-service.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({
  name: z.string().min(1).max(120).describe('Skill name, exactly as listed in the available skills summary.'),
});

export const skillLoadTool: ToolDefinition<typeof schema> = {
  name: 'skill.load',
  description:
    'Loads the full instructions of a discovered skill (.diamind/skills/<name>/SKILL.md) on demand. Call this when a listed skill is relevant to the task, before following its workflow. Skills never grant extra permissions.',
  action: 'read',
  schema,
  timeoutMs: 10_000,
  summarize: (args) => `Carregando skill "${args.name}"`,
  async execute(args, ctx) {
    const skill = await loadSkill(ctx.fs.root, args.name);
    if (!skill) {
      const available = (await discoverSkills(ctx.fs.root)).map((item) => item.name);
      throw new ToolError(
        'SKILL_NOT_FOUND',
        `Skill não encontrada: "${args.name}". Skills disponíveis: ${available.length > 0 ? available.join(', ') : 'nenhuma'}.`,
      );
    }
    return {
      name: skill.name,
      description: skill.description,
      scope: skill.scope,
      instructions: skill.instructions.slice(0, 20_000),
    };
  },
};
