import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { HOOK_EVENTS } from '../hooks/types.js';
import type { PermissionDecision } from '../permissions/permissions.js';
import { AppError } from '../shared/errors.js';

const permissionDecisionSchema = z.enum(['allow', 'ask', 'deny']);

const hookActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('log'), message: z.string().min(1).max(1000) }).strict(),
  z.object({ type: z.literal('notify'), message: z.string().min(1).max(1000) }).strict(),
  z.object({
    type: z.literal('command'),
    command: z.string().min(1).max(2000),
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
  }).strict(),
  z.object({
    type: z.literal('block'),
    reason: z.string().max(1000).optional(),
    whenTool: z.string().min(1).max(120).optional(),
  }).strict(),
]);

const hooksSchema = z
  .record(z.string().min(1).max(60), z.array(hookActionSchema).max(20))
  .superRefine((record, ctx) => {
    const valid = new Set<string>(HOOK_EVENTS);
    for (const key of Object.keys(record)) {
      if (!valid.has(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Evento de hook desconhecido: "${key}". Válidos: ${[...valid].join(', ')}` });
      }
    }
  });

const mcpServerSchema = z
  .object({
    name: z.string().min(1).max(80),
    command: z.string().min(1).max(500),
    args: z.array(z.string().max(500)).max(50).optional(),
    env: z.record(z.string().min(1).max(100), z.string().max(1000)).optional(),
  })
  .strict();

const lspServerSchema = z
  .object({
    command: z.string().min(1).max(500),
    args: z.array(z.string().max(500)).max(50).optional(),
  })
  .strict();

export const projectConfigSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    instructions: z.union([z.string().max(20_000), z.array(z.string().max(20_000)).max(10)]).optional(),
    provider: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(200).optional(),
    mode: z.enum(['plan', 'build']).optional(),
    permissions: z.record(z.string().min(1).max(120), permissionDecisionSchema).optional(),
    agents: z.array(z.string().min(1).max(80)).max(50).optional(),
    skills: z.array(z.string().min(1).max(120)).max(100).optional(),
    limits: z
      .object({
        maxIterations: z.number().int().min(1).max(100).optional(),
        maxContextChars: z.number().int().min(4_000).max(2_000_000).optional(),
        providerTimeoutMs: z.number().int().min(5_000).max(1_800_000).optional(),
        commandTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
        contextWindowTokens: z.number().int().min(4_000).max(4_000_000).optional(),
        compactThresholdPercent: z.number().int().min(1).max(95).optional(),
        criticalThresholdPercent: z.number().int().min(1).max(99).optional(),
      })
      .strict()
      .optional(),
    tools: z
      .object({
        allowedCommands: z.array(z.string().min(1).max(40)).max(50).optional(),
      })
      .strict()
      .optional(),
    hooks: hooksSchema.optional(),
    mcpServers: z.array(mcpServerSchema).max(20).optional(),
    lsp: z.record(z.string().min(1).max(20), lspServerSchema).optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const compact = config.limits?.compactThresholdPercent;
    const critical = config.limits?.criticalThresholdPercent;
    if (compact !== undefined && critical !== undefined && critical < compact) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['limits', 'criticalThresholdPercent'], message: 'criticalThresholdPercent deve ser maior ou igual a compactThresholdPercent.' });
    }
  });

export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export interface LoadedProjectConfig {
  config: ProjectConfig;
  path: string;
}

function invalidConfig(message: string, details?: unknown): AppError {
  return new AppError('PROJECT_CONFIG_INVALID', message, details);
}

/** Arquivos de configuração aceitos, em ordem de precedência (novo primeiro). */
export const PROJECT_CONFIG_FILE_NAMES = ['ombud.json', 'diamind.json'] as const;

/**
 * Carrega e valida `ombud.json` (preferencial) ou o legado `diamind.json` da
 * raiz do workspace. Retorna null se nenhum existir.
 */
export async function loadProjectConfig(workspaceRoot: string): Promise<LoadedProjectConfig | null> {
  let file: string | null = null;
  let text = '';
  for (const name of PROJECT_CONFIG_FILE_NAMES) {
    const candidate = path.join(workspaceRoot, name);
    try {
      text = await fs.readFile(candidate, 'utf8');
      file = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new AppError('PROJECT_CONFIG_READ_FAILED', `Não foi possível ler ${name}: ${(error as Error).message}`);
    }
  }
  if (!file) return null;
  const fileName = path.basename(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw invalidConfig(`${fileName} não é um JSON válido: ${(error as Error).message}`);
  }
  const result = projectConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({ path: issue.path.join('.') || '(raiz)', message: issue.message }));
    throw invalidConfig(
      `${fileName} inválido: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`,
      { issues },
    );
  }
  return { config: result.data, path: file };
}

export function projectInstructionsText(config: ProjectConfig | null | undefined): string {
  if (!config?.instructions) return '';
  const parts = Array.isArray(config.instructions) ? config.instructions : [config.instructions];
  return parts.map((part) => part.trim()).filter(Boolean).join('\n\n');
}

export function projectPermissionRules(config: ProjectConfig | null | undefined): Record<string, PermissionDecision> {
  return config?.permissions ?? {};
}

/**
 * Comandos permitidos pelo projeto: apenas interseção com a allowlist global
 * (um projeto nunca amplia os executáveis além do configurado pelo usuário).
 */
export function intersectAllowedCommands(base: string[], projectCommands?: string[]): string[] {
  if (!projectCommands) return [...base];
  const allowed = new Set(base.map((command) => command.toLowerCase()));
  const result: string[] = [];
  for (const command of projectCommands) {
    const normalized = command.trim().toLowerCase();
    if (normalized && allowed.has(normalized) && !result.includes(normalized)) result.push(normalized);
  }
  return result;
}
