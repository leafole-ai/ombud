import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../../config.js';
import { assertCmdWrapperSafe, type CommandPolicy, type EvaluatedCommand } from '../../security/command-policy.js';
import { isInside } from '../../security/workspace.js';
import { AppError } from '../../shared/errors.js';
import type { CommandOutputRecord, TerminalSandboxMode, TerminalStatus } from './types.js';

const IS_WINDOWS = process.platform === 'win32';
const DOCKER_DETECT_TIMEOUT_MS = 5_000;

export interface TerminalRunRequest {
  executionId: string;
  command: string;
  /** Diretório canônico dentro do workspace. */
  cwdAbs: string;
  /** Workspace canônico. */
  workspaceRoot: string;
  timeoutMs: number;
  signal: AbortSignal;
  onSpawn?: () => void;
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.size <= this.maxBytes) return;
    this.truncated = true;
    let excess = this.size - this.maxBytes;
    while (excess > 0 && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (first.length <= excess) {
        this.chunks.shift();
        excess -= first.length;
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
        excess = 0;
      }
    }
  }

  toString(): string {
    const text = Buffer.concat(this.chunks, this.size).toString('utf8');
    if (!this.truncated) return text;
    return `[... saída truncada: exibindo os últimos ${this.maxBytes} bytes ...]\n${text}`;
  }
}

function statIsFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve um executável exclusivamente pelo PATH do sistema (nunca pelo
 * diretório atual nem por caminhos fornecidos pelo modelo).
 */
export function resolveHostExecutable(name: string): string | null {
  const pathValue = process.env.PATH ?? process.env.Path ?? '';
  const directories = pathValue
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));

  const extensions = IS_WINDOWS
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim().toLowerCase())
        .filter(Boolean)
    : [''];

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, IS_WINDOWS ? `${name}${extension}` : name);
      if (!statIsFile(candidate)) continue;
      if (!IS_WINDOWS) {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }
  if (IS_WINDOWS) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      });
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}

function minimalSystemEnvPreservingPath(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? process.env.Path ?? '' };
  for (const key of [
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'ComSpec',
    'COMSPEC',
    'PATHEXT',
    'SystemDrive',
    'SYSTEMDRIVE',
    'HOME',
    'USERPROFILE',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'XDG_RUNTIME_DIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function runSimple(file: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const done = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    let child: ChildProcess;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: minimalSystemEnvPreservingPath() });
    } catch {
      resolve({ code: null, stdout: '' });
      return;
    }
    const timer = setTimeout(() => {
      killChildTree(child);
      done(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 1024) stdout += chunk.toString('utf8');
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
  });
}

export function buildDockerRunArgs(options: {
  containerName: string;
  image: string;
  network: 'none' | 'bridge';
  workspaceRoot: string;
  cwdRel: string;
  executable: string;
  args: string[];
}): string[] {
  const workdir = options.cwdRel === '.' || options.cwdRel === '' ? '/workspace' : `/workspace/${options.cwdRel}`;
  return [
    'run',
    '--rm',
    '--name',
    options.containerName,
    '--network',
    options.network,
    '--memory',
    '512m',
    '--cpus',
    '1',
    '--pids-limit',
    '256',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,size=64m',
    '--volume',
    `${options.workspaceRoot}:/workspace`,
    '--workdir',
    workdir,
    '--env',
    'HOME=/tmp',
    '--env',
    'npm_config_cache=/tmp/npm-cache',
    '--env',
    'NO_COLOR=1',
    '--env',
    'FORCE_COLOR=0',
    '--env',
    'GIT_TERMINAL_PROMPT=0',
    '--env',
    'GIT_CONFIG_NOSYSTEM=1',
    '--env',
    'GIT_CONFIG_GLOBAL=/tmp/.gitconfig',
    options.image,
    options.executable,
    ...options.args,
  ];
}

interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

/**
 * Executor do terminal.
 *
 * Modos:
 *  - docker: contêiner descartável, sem rede por padrão, rootfs somente
 *    leitura, apenas o workspace montado como volume de escrita;
 *  - host-policy: processo no host com allowlist, parser sem shell, validação
 *    de argumentos e ambiente sanitizado. NÃO oferece isolamento de kernel;
 *  - disabled / docker-unavailable: terminal indisponível.
 */
export class TerminalExecutor {
  private status: TerminalStatus | null = null;
  private dockerAvailable: boolean | null = null;
  private initializing: Promise<void> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly policy: CommandPolicy,
  ) {}

  async initialize(): Promise<void> {
    if (this.initializing) return this.initializing;
    this.initializing = (async () => {
      if (this.config.terminalMode === 'disabled') {
        this.status = {
          mode: 'disabled',
          isolated: false,
          label: 'Terminal desativado',
          description: 'terminal.execute está desativado por configuração (DIAMIND_TERMINAL_MODE=disabled).',
        };
        return;
      }
      if (this.config.terminalMode === 'host') {
        this.status = this.hostStatus();
        return;
      }
      const dockerOk = await this.detectDocker();
      if (this.config.terminalMode === 'docker') {
        this.status = dockerOk ? this.dockerStatus() : this.dockerUnavailableStatus();
        return;
      }
      this.status = dockerOk ? this.dockerStatus() : this.hostStatus();
    })();
    await this.initializing;
  }

  getStatus(): TerminalStatus {
    return (
      this.status ?? {
        mode: 'disabled',
        isolated: false,
        label: 'Terminal não inicializado',
        description: 'O executor de terminal ainda não foi inicializado.',
      }
    );
  }

  /** Atualiza a allowlist efetiva (config de projeto só pode intersectar a global). */
  updateAllowedCommands(commands: string[]): void {
    this.policy.setAllowedCommands(commands);
  }

  async run(request: TerminalRunRequest): Promise<CommandOutputRecord> {
    if (!this.status) await this.initialize();
    const status = this.status as TerminalStatus;
    if (status.mode === 'disabled') {
      throw new AppError('TERMINAL_DISABLED', 'O terminal está desativado neste servidor.');
    }
    if (status.mode === 'docker-unavailable') {
      throw new AppError(
        'SANDBOX_UNAVAILABLE',
        'O modo Docker foi exigido (DIAMIND_TERMINAL_MODE=docker), mas o Docker não está disponível. Instale/ative o Docker ou altere o modo do terminal.',
      );
    }

    const evaluated = this.policy.evaluate(request.command);
    const workspaceRoot = request.workspaceRoot;
    if (!isInside(workspaceRoot, request.cwdAbs)) {
      throw new AppError('INVALID_CWD', 'O diretório de trabalho está fora do workspace autorizado.');
    }
    let cwdStat;
    try {
      cwdStat = await fsp.stat(request.cwdAbs);
    } catch {
      throw new AppError('INVALID_CWD', 'O diretório de trabalho não existe no workspace.');
    }
    if (!cwdStat.isDirectory()) throw new AppError('INVALID_CWD', 'O diretório de trabalho não é um diretório.');

    const timeoutMs = Math.min(600_000, Math.max(1_000, Math.round(request.timeoutMs)));
    const cwdRel = path.relative(workspaceRoot, request.cwdAbs).split(path.sep).join('/') || '.';

    const result =
      status.mode === 'docker'
        ? await this.runDocker(evaluated, request, cwdRel, timeoutMs)
        : await this.runHost(evaluated, request, timeoutMs);

    return {
      executionId: request.executionId,
      command: request.command,
      cwd: cwdRel,
      exitCode: result.exitCode,
      succeeded: !result.timedOut && !result.cancelled && result.exitCode === 0,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      sandbox: status.mode,
    };
  }

  private async detectDocker(): Promise<boolean> {
    if (this.dockerAvailable !== null) return this.dockerAvailable;
    const docker = resolveHostExecutable('docker');
    if (!docker) {
      this.dockerAvailable = false;
      return false;
    }
    const result = await runSimple(docker, ['info', '--format', '{{.ServerVersion}}'], DOCKER_DETECT_TIMEOUT_MS);
    this.dockerAvailable = result.code === 0 && result.stdout.trim().length > 0;
    return this.dockerAvailable;
  }

  private dockerStatus(): TerminalStatus {
    const networkNote =
      this.config.dockerNetwork === 'none'
        ? undefined
        : 'A rede do contêiner está habilitada (DIAMIND_DOCKER_NETWORK=bridge); o agente pode acessar a rede.';
    return {
      mode: 'docker',
      isolated: true,
      label: 'Docker (isolado)',
      description:
        'Comandos executados em contêiner descartável, sem privilégios, com rootfs somente leitura e apenas o workspace montado como volume.',
      warning: networkNote,
      network: this.config.dockerNetwork,
      image: this.config.dockerImage,
    };
  }

  private hostStatus(): TerminalStatus {
    return {
      mode: 'host-policy',
      isolated: false,
      label: 'Host · política restritiva',
      description:
        'Allowlist de comandos, parser sem shell, bloqueio de caminhos absolutos/"..", comandos destrutivos bloqueados e ambiente sanitizado (sem variáveis sensíveis).',
      warning:
        'Sem isolamento de kernel: scripts e ferramentas autorizadas rodam com as permissões do seu usuário. Para confinamento forte, use Docker (DIAMIND_TERMINAL_MODE=docker).',
    };
  }

  private dockerUnavailableStatus(): TerminalStatus {
    return {
      mode: 'docker-unavailable',
      isolated: false,
      label: 'Docker indisponível',
      description: 'O terminal foi configurado para exigir Docker, mas o Docker não foi encontrado ou o daemon não está ativo.',
      warning: 'Instale/ative o Docker ou use DIAMIND_TERMINAL_MODE=auto|host|disabled.',
    };
  }

  private async removeDockerContainer(containerName: string): Promise<void> {
    const docker = resolveHostExecutable('docker');
    if (!docker) return;
    await runSimple(docker, ['rm', '-f', containerName], 10_000);
  }

  private async runDocker(
    evaluated: EvaluatedCommand,
    request: TerminalRunRequest,
    cwdRel: string,
    timeoutMs: number,
  ): Promise<ProcessResult> {
    const docker = resolveHostExecutable('docker');
    if (!docker) {
      throw new AppError('SANDBOX_UNAVAILABLE', 'O executável docker não foi encontrado no PATH.');
    }
    const containerName = `diamind-${request.executionId.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`;
    const dockerArgs = buildDockerRunArgs({
      containerName,
      image: this.config.dockerImage,
      network: this.config.dockerNetwork,
      workspaceRoot: request.workspaceRoot,
      cwdRel,
      executable: evaluated.executable,
      args: evaluated.args,
    });

    return this.spawnAndCapture({
      file: docker,
      args: dockerArgs,
      cwd: request.workspaceRoot,
      env: minimalSystemEnvPreservingPath(),
      request,
      timeoutMs,
      sandbox: 'docker',
      onTerminate: () => {
        void this.removeDockerContainer(containerName).catch(() => undefined);
      },
    });
  }

  private async createHostEnvironment(workspaceRoot: string): Promise<NodeJS.ProcessEnv> {
    const base = path.join(workspaceRoot, '.diamind');
    const home = path.join(base, 'home');
    const tmp = path.join(base, 'tmp');
    const cache = path.join(base, 'npm-cache');
    await fsp.mkdir(home, { recursive: true });
    await fsp.mkdir(tmp, { recursive: true });
    await fsp.mkdir(cache, { recursive: true });
    const gitconfig = path.join(home, '.gitconfig');
    try {
      await fsp.writeFile(gitconfig, '', { flag: 'wx' });
    } catch {
      // Já existe ou não pôde ser criado; o git usará o caminho se existir.
    }

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? process.env.Path ?? '',
      HOME: home,
      USERPROFILE: home,
      TMP: tmp,
      TEMP: tmp,
      TMPDIR: tmp,
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      npm_config_cache: cache,
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    };
    for (const key of [
      'SystemRoot',
      'SYSTEMROOT',
      'windir',
      'ComSpec',
      'COMSPEC',
      'PATHEXT',
      'SystemDrive',
      'SYSTEMDRIVE',
      'OS',
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return env;
  }

  private async runHost(evaluated: EvaluatedCommand, request: TerminalRunRequest, timeoutMs: number): Promise<ProcessResult> {
    const resolved = resolveHostExecutable(evaluated.executable);
    if (!resolved) {
      throw new AppError(
        'COMMAND_NOT_FOUND',
        `Executável "${evaluated.executable}" não encontrado no PATH do sistema. Instale-o ou use npm/npx para ferramentas locais do projeto.`,
      );
    }
    if (isInside(request.workspaceRoot, resolved)) {
      throw new AppError(
        'COMMAND_BLOCKED',
        'Executáveis localizados dentro do workspace não são executados diretamente pelo terminal. Use npm/npx ou scripts do projeto.',
      );
    }

    let file = resolved;
    let args = evaluated.args;
    let windowsVerbatimArguments = false;
    if (IS_WINDOWS && /\.(cmd|bat)$/i.test(resolved)) {
      assertCmdWrapperSafe(evaluated.args);
      const comspec = process.env.ComSpec || process.env.COMSPEC || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      const line = [`"${resolved}"`, ...evaluated.args.map((arg) => `"${arg}"`)].join(' ');
      file = comspec;
      args = ['/d', '/s', '/c', `"${line}"`];
      windowsVerbatimArguments = true;
    }

    const env = await this.createHostEnvironment(request.workspaceRoot);
    return this.spawnAndCapture({
      file,
      args,
      cwd: request.cwdAbs,
      env,
      windowsVerbatimArguments,
      request,
      timeoutMs,
      sandbox: 'host-policy',
    });
  }

  private spawnAndCapture(options: {
    file: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    windowsVerbatimArguments?: boolean;
    request: TerminalRunRequest;
    timeoutMs: number;
    sandbox: TerminalSandboxMode;
    onTerminate?: () => void;
  }): Promise<ProcessResult> {
    const { request } = options;
    return new Promise((resolve, reject) => {
      if (request.signal.aborted) {
        reject(new AppError('COMMAND_CANCELLED', 'O comando foi cancelado antes de iniciar.'));
        return;
      }

      const startedAt = performance.now();
      const perStreamLimit = Math.max(2_048, Math.floor(this.config.commandMaxOutputBytes / 2));
      const stdout = new TailBuffer(perStreamLimit);
      const stderr = new TailBuffer(perStreamLimit);
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let terminationNotified = false;
      let child: ChildProcess;

      const notifyTermination = (): void => {
        if (terminationNotified) return;
        terminationNotified = true;
        try {
          options.onTerminate?.();
        } catch {
          // ignore
        }
      };

      const cleanup = (): void => {
        clearTimeout(timer);
        request.signal.removeEventListener('abort', onAbort);
      };

      const fail = (error: AppError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const onAbort = (): void => {
        cancelled = true;
        notifyTermination();
        killChildTree(child);
      };

      try {
        child = spawn(options.file, options.args, {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: options.windowsVerbatimArguments === true,
          detached: !IS_WINDOWS,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(new AppError('COMMAND_FAILED_TO_START', `Não foi possível iniciar o comando: ${(error as Error).message}`));
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        notifyTermination();
        killChildTree(child);
      }, options.timeoutMs);

      request.signal.addEventListener('abort', onAbort, { once: true });

      child.once('spawn', () => {
        try {
          request.onSpawn?.();
        } catch {
          // ignore
        }
      });
      child.stdout?.on('data', (chunk: Buffer) => stdout.append(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));

      child.once('error', (error) => {
        fail(new AppError('COMMAND_FAILED_TO_START', `Não foi possível iniciar o comando: ${error.message}`));
      });

      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          exitCode: timedOut || cancelled ? null : (code ?? null),
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          truncated: stdout.truncated || stderr.truncated,
          durationMs: Math.round(performance.now() - startedAt),
          timedOut,
          cancelled,
        });
      });
    });
  }
}
