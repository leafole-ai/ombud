import path from 'node:path';

export type TerminalMode = 'auto' | 'docker' | 'host' | 'disabled';

export interface AppConfig {
  version: string;
  dataDir: string;
  dbPath: string;
  secretKeyPath: string;
  workspacesRoot: string;
  maxIterations: number;
  maxContextChars: number;
  contextWindowTokens: number;
  compactThresholdPercent: number;
  criticalThresholdPercent: number;
  providerTimeoutMs: number;
  toolTimeoutMs: number;
  commandTimeoutMs: number;
  commandMaxOutputBytes: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxToolResultChars: number;
  terminalMode: TerminalMode;
  allowedCommands: string[];
  dockerImage: string;
  dockerNetwork: 'none' | 'bridge';
}

export const DEFAULT_ALLOWED_COMMANDS = [
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'tsc',
  'vitest',
  'jest',
  'eslint',
  'prettier',
  'git',
];

function intFromEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function terminalModeFromEnv(value: string | undefined): TerminalMode {
  const normalized = (value ?? 'auto').trim().toLowerCase();
  if (normalized === 'auto' || normalized === 'docker' || normalized === 'host' || normalized === 'disabled') {
    return normalized;
  }
  return 'auto';
}

function envValue(env: NodeJS.ProcessEnv, primary: string, legacy: string): string | undefined {
  const value = env[primary]?.trim();
  if (value) return value;
  const fallback = env[legacy]?.trim();
  return fallback || undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AppConfig {
  const dataDir = path.resolve(cwd, envValue(env, 'OMBUD_DATA_DIR', 'DIAMIND_DATA_DIR') || 'data');
  const workspacesRoot = path.resolve(cwd, envValue(env, 'OMBUD_WORKSPACES_ROOT', 'DIAMIND_WORKSPACES_ROOT') || 'workspace');
  const allowedCommands = (envValue(env, 'OMBUD_ALLOWED_COMMANDS', 'DIAMIND_ALLOWED_COMMANDS') || DEFAULT_ALLOWED_COMMANDS.join(','))
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  return {
    // Compatibilidade: nomes de arquivo do banco/cofre permanecem estáveis
    // para não perder sessões nem chaves de API de instalações Diamind.
    version: '0.1.1',
    dataDir,
    dbPath: path.join(dataDir, 'diamind.db'),
    secretKeyPath: path.join(dataDir, '.diamind.key'),
    workspacesRoot,
    maxIterations: intFromEnv(envValue(env, 'OMBUD_MAX_ITERATIONS', 'DIAMIND_MAX_ITERATIONS'), 12, 1, 50),
    maxContextChars: intFromEnv(envValue(env, 'OMBUD_MAX_CONTEXT_CHARS', 'DIAMIND_MAX_CONTEXT_CHARS'), 180_000, 4_000, 2_000_000),
    contextWindowTokens: intFromEnv(envValue(env, 'OMBUD_CONTEXT_WINDOW_TOKENS', 'DIAMIND_CONTEXT_WINDOW_TOKENS'), 128_000, 4_000, 4_000_000),
    compactThresholdPercent: intFromEnv(envValue(env, 'OMBUD_COMPACT_THRESHOLD_PERCENT', 'DIAMIND_COMPACT_THRESHOLD_PERCENT'), 75, 1, 95),
    criticalThresholdPercent: Math.max(
      intFromEnv(envValue(env, 'OMBUD_COMPACT_THRESHOLD_PERCENT', 'DIAMIND_COMPACT_THRESHOLD_PERCENT'), 75, 1, 95),
      intFromEnv(envValue(env, 'OMBUD_CRITICAL_THRESHOLD_PERCENT', 'DIAMIND_CRITICAL_THRESHOLD_PERCENT'), 90, 1, 99),
    ),
    providerTimeoutMs: intFromEnv(envValue(env, 'OMBUD_PROVIDER_TIMEOUT_MS', 'DIAMIND_PROVIDER_TIMEOUT_MS'), 180_000, 5_000, 1_800_000),
    toolTimeoutMs: intFromEnv(envValue(env, 'OMBUD_TOOL_TIMEOUT_MS', 'DIAMIND_TOOL_TIMEOUT_MS'), 60_000, 1_000, 600_000),
    commandTimeoutMs: intFromEnv(envValue(env, 'OMBUD_COMMAND_TIMEOUT_MS', 'DIAMIND_COMMAND_TIMEOUT_MS'), 30_000, 1_000, 600_000),
    commandMaxOutputBytes: intFromEnv(envValue(env, 'OMBUD_COMMAND_MAX_OUTPUT_BYTES', 'DIAMIND_COMMAND_MAX_OUTPUT_BYTES'), 200_000, 4_096, 5_000_000),
    maxReadBytes: 200_000,
    maxWriteBytes: 2_000_000,
    maxToolResultChars: 28_000,
    terminalMode: terminalModeFromEnv(envValue(env, 'OMBUD_TERMINAL_MODE', 'DIAMIND_TERMINAL_MODE')),
    allowedCommands: allowedCommands.length > 0 ? allowedCommands : [...DEFAULT_ALLOWED_COMMANDS],
    dockerImage: envValue(env, 'OMBUD_DOCKER_IMAGE', 'DIAMIND_DOCKER_IMAGE') || 'node:24-alpine',
    dockerNetwork: (envValue(env, 'OMBUD_DOCKER_NETWORK', 'DIAMIND_DOCKER_NETWORK')?.toLowerCase() === 'bridge' ? 'bridge' : 'none'),
  };
}
