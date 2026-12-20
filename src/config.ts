import path from 'node:path';

export type TerminalMode = 'auto' | 'docker' | 'host' | 'disabled';

export interface AppConfig {
  version: string;
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  secretKeyPath: string;
  workspacesRoot: string;
  frontendDist: string;
  maxIterations: number;
  maxContextChars: number;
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
  maxBodyBytes: number;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AppConfig {
  const dataDir = path.resolve(cwd, env.DIAMIND_DATA_DIR?.trim() || 'data');
  const workspacesRoot = path.resolve(cwd, env.DIAMIND_WORKSPACES_ROOT?.trim() || 'workspace');
  const allowedCommands = (env.DIAMIND_ALLOWED_COMMANDS?.trim() || DEFAULT_ALLOWED_COMMANDS.join(','))
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  return {
    version: '0.1.0',
    host: env.DIAMIND_HOST?.trim() || '127.0.0.1',
    port: intFromEnv(env.DIAMIND_PORT, 4317, 1, 65535),
    dataDir,
    dbPath: path.join(dataDir, 'diamind.db'),
    secretKeyPath: path.join(dataDir, '.diamind.key'),
    workspacesRoot,
    frontendDist: path.resolve(cwd, 'frontend', 'dist'),
    maxIterations: intFromEnv(env.DIAMIND_MAX_ITERATIONS, 12, 1, 50),
    maxContextChars: intFromEnv(env.DIAMIND_MAX_CONTEXT_CHARS, 180_000, 4_000, 2_000_000),
    providerTimeoutMs: intFromEnv(env.DIAMIND_PROVIDER_TIMEOUT_MS, 180_000, 5_000, 1_800_000),
    toolTimeoutMs: intFromEnv(env.DIAMIND_TOOL_TIMEOUT_MS, 60_000, 1_000, 600_000),
    commandTimeoutMs: intFromEnv(env.DIAMIND_COMMAND_TIMEOUT_MS, 30_000, 1_000, 600_000),
    commandMaxOutputBytes: intFromEnv(env.DIAMIND_COMMAND_MAX_OUTPUT_BYTES, 200_000, 4_096, 5_000_000),
    maxReadBytes: 200_000,
    maxWriteBytes: 2_000_000,
    maxToolResultChars: 28_000,
    terminalMode: terminalModeFromEnv(env.DIAMIND_TERMINAL_MODE),
    allowedCommands: allowedCommands.length > 0 ? allowedCommands : [...DEFAULT_ALLOWED_COMMANDS],
    dockerImage: env.DIAMIND_DOCKER_IMAGE?.trim() || 'node:24-alpine',
    dockerNetwork: (env.DIAMIND_DOCKER_NETWORK?.trim().toLowerCase() === 'bridge' ? 'bridge' : 'none'),
    maxBodyBytes: 4_000_000,
  };
}
