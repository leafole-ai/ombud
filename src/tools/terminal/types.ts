export type TerminalSandboxMode = 'docker' | 'host-policy' | 'disabled' | 'docker-unavailable';

export interface TerminalStatus {
  mode: TerminalSandboxMode;
  isolated: boolean;
  label: string;
  description: string;
  warning?: string;
  network?: string;
  image?: string;
}

export interface CommandOutputRecord {
  executionId: string;
  command: string;
  /** Caminho relativo do diretório de trabalho dentro do workspace. */
  cwd: string;
  exitCode: number | null;
  succeeded: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  sandbox: TerminalSandboxMode;
}
