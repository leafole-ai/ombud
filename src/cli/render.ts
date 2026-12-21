import type { AgentEvent } from '../agent/core/events.js';

export interface OutputStreamLike {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

export interface RendererStreams {
  /** Respostas do assistente (stdout). */
  output: OutputStreamLike;
  /** Status, ferramentas e erros (stderr). */
  statusOutput: OutputStreamLike;
  color?: boolean;
}

export function colorEnabled(stream: OutputStreamLike): boolean {
  return Boolean(stream.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
}

export function truncateInline(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

class Spinner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private frameIndex = 0;
  private label = '';

  constructor(
    private readonly stream: OutputStreamLike,
    private readonly enabled: boolean,
  ) {}

  start(label: string): void {
    this.label = label;
    if (!this.enabled) return;
    if (this.timer) {
      this.render();
      return;
    }
    this.render();
    this.timer = setInterval(() => this.render(), 90);
    this.timer.unref?.();
  }

  update(label: string): void {
    this.label = label;
    if (this.enabled && this.timer) this.render();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      if (this.enabled) this.stream.write('\r\x1b[K');
    }
  }

  private render(): void {
    if (!this.enabled) return;
    const frame = SPINNER_FRAMES[this.frameIndex % SPINNER_FRAMES.length];
    this.frameIndex += 1;
    this.stream.write(`\r\x1b[K${frame} ${this.label}`);
  }
}

export function summarizeToolResult(name: string, result: Record<string, unknown>): string {
  if (result.ok === false) {
    const error = result.error;
    if (error && typeof error === 'object' && !Array.isArray(error)) {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === 'string') return truncateInline(message, 120);
    }
    return 'falhou';
  }
  switch (name) {
    case 'filesystem.write':
    case 'filesystem.edit':
      return typeof result.bytes === 'number' ? `${formatBytes(result.bytes)} · verificado` : 'verificado';
    case 'filesystem.read':
      return typeof result.bytes === 'number' ? formatBytes(result.bytes) : 'lido';
    case 'filesystem.list':
      return typeof result.count === 'number' ? `${result.count} entrada(s)` : 'listado';
    case 'filesystem.search':
      return typeof result.count === 'number' ? `${result.count} ocorrência(s)` : 'pesquisado';
    case 'terminal.execute': {
      const exitCode = result.exitCode;
      return result.succeeded === true ? `código ${String(exitCode ?? 0)}` : `saiu com código ${String(exitCode ?? '?')}`;
    }
    case 'project.inspect': {
      const stack = Array.isArray(result.stack) ? (result.stack as unknown[]) : [];
      return stack.length > 0 ? stack.slice(0, 3).join(' · ') : 'inspecionado';
    }
    default:
      return 'ok';
  }
}

/**
 * Apresentação terminal dos eventos do agente. Textos do assistente vão para
 * stdout (streaming quando disponíveis); status, spinner, ferramentas e
 * erros vão para stderr, mantendo o stdout limpo em modo one-shot.
 */
export class TerminalRenderer {
  private readonly spinner: Spinner;
  readonly color: boolean;
  private readonly streamed = new Map<string, string>();
  private atLineStart = true;
  private lastStatusLabel = '';
  private finished = false;

  constructor(private readonly streams: RendererStreams) {
    this.color = streams.color ?? (colorEnabled(streams.output) || colorEnabled(streams.statusOutput));
    this.spinner = new Spinner(streams.statusOutput, Boolean(streams.statusOutput.isTTY) && !process.env.NO_COLOR);
  }

  private paint(code: string, text: string): string {
    return this.color ? `\x1b[${code}m${text}\x1b[0m` : text;
  }

  bold(text: string): string {
    return this.paint('1', text);
  }

  dim(text: string): string {
    return this.paint('2', text);
  }

  accent(text: string): string {
    return this.paint('32', text);
  }

  writeOutput(text: string): void {
    if (!text) return;
    this.streams.output.write(text);
    this.atLineStart = text.endsWith('\n');
  }

  private ensureOutputNewline(): void {
    if (!this.atLineStart) this.writeOutput('\n');
  }

  writeStatusLine(text: string): void {
    this.spinner.stop();
    this.streams.statusOutput.write(`${text}\n`);
  }

  printError(message: string): void {
    this.spinner.stop();
    this.finished = true;
    this.streams.statusOutput.write(`${this.paint('31', '✗')} ${message}\n`);
  }

  dispose(): void {
    this.spinner.stop();
  }

  handle(event: AgentEvent): void {
    switch (event.type) {
      case 'run_started': {
        this.finished = false;
        this.spinner.start('Conectando ao provedor…');
        break;
      }
      case 'session_updated': {
        break;
      }
      case 'status': {
        this.lastStatusLabel = event.label;
        if (!this.finished) this.spinner.start(event.label);
        break;
      }
      case 'assistant_started': {
        this.streamed.set(event.messageId, '');
        break;
      }
      case 'assistant_delta': {
        const previous = this.streamed.get(event.messageId) ?? '';
        this.streamed.set(event.messageId, previous + event.delta);
        if (event.delta) {
          this.spinner.stop();
          this.writeOutput(event.delta);
        }
        break;
      }
      case 'assistant_completed': {
        const messageId = event.message.id;
        const content = event.message.content ?? '';
        const already = this.streamed.get(messageId) ?? '';
        this.spinner.stop();
        if (content) {
          if (content.startsWith(already)) {
            const rest = content.slice(already.length);
            if (rest) {
              this.ensureOutputNewline();
              this.writeOutput(rest);
            }
          } else {
            this.ensureOutputNewline();
            this.writeOutput(content);
          }
        }
        this.ensureOutputNewline();
        this.streamed.delete(messageId);
        break;
      }
      case 'tool_started': {
        this.spinner.stop();
        this.ensureOutputNewline();
        this.streams.statusOutput.write(`  ${this.paint('36', '⚙')} ${event.title}\n`);
        if (!this.finished) this.spinner.start(this.lastStatusLabel || event.title);
        break;
      }
      case 'tool_completed': {
        this.spinner.stop();
        this.ensureOutputNewline();
        const symbol = event.ok ? this.paint('32', '✓') : this.paint('31', '✗');
        const summary = summarizeToolResult(event.name, event.result);
        this.streams.statusOutput.write(
          `  ${symbol} ${event.name} — ${summary} ${this.dim(`(${formatDurationMs(event.durationMs)})`)}\n`,
        );
        if (!this.finished) this.spinner.start(this.lastStatusLabel || 'Interpretando os resultados…');
        break;
      }
      case 'hook': {
        this.streams.statusOutput.write(`${this.dim(`· ${event.event}: ${event.message}`)}\n`);
        break;
      }
      case 'context_compacted': {
        this.streams.statusOutput.write(
          `${this.dim(`Contexto compactado (nível ${event.level}): ${event.beforeTokens} → ${event.afterTokens} tokens${event.degraded ? ' (local, degradado)' : ''}${event.message ? ` — ${event.message}` : ''}`)}\n`,
        );
        break;
      }
      case 'run_completed': {
        this.finished = true;
        this.spinner.stop();
        this.streams.statusOutput.write(`${this.dim(`✓ Concluído (${event.iterations} iteração(ões))`)}\n`);
        break;
      }
      case 'run_failed': {
        this.finished = true;
        this.spinner.stop();
        break;
      }
      case 'run_cancelled': {
        this.finished = true;
        this.spinner.stop();
        break;
      }
    }
  }
}

export interface CollectedTool {
  name: string;
  title: string;
  ok: boolean | null;
  durationMs: number | null;
}

/** Renderer silencioso para `--output-format json`: coleta o resultado do turno. */
export class JsonRunCollector {
  runId: string | null = null;
  sessionId: string | null = null;
  finalText = '';
  errorMessage: string | null = null;
  readonly tools: CollectedTool[] = [];
  private readonly byExecution = new Map<string, CollectedTool>();

  handle(event: AgentEvent): void {
    switch (event.type) {
      case 'run_started':
        this.runId = event.runId;
        this.sessionId = event.sessionId;
        break;
      case 'assistant_delta':
        break;
      case 'assistant_completed':
        if (!event.message.toolCalls || event.message.toolCalls.length === 0) {
          this.finalText = event.message.content;
        }
        break;
      case 'tool_started': {
        const tool: CollectedTool = { name: event.name, title: event.title, ok: null, durationMs: null };
        this.tools.push(tool);
        this.byExecution.set(event.executionId, tool);
        break;
      }
      case 'tool_completed': {
        const tool = this.byExecution.get(event.executionId);
        if (tool) {
          tool.ok = event.ok;
          tool.durationMs = event.durationMs;
        }
        break;
      }
      case 'run_failed':
        this.errorMessage = event.message;
        break;
      default:
        break;
    }
  }

  printError(message: string): void {
    this.errorMessage = message;
  }

  dispose(): void {
    // nada a liberar
  }
}
