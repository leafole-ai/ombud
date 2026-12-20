import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/** Erro lançado quando o usuário pressiona Ctrl+C durante um prompt de entrada. */
export class CancelledInputError extends Error {
  constructor() {
    super('Entrada cancelada');
    this.name = 'CancelledInputError';
  }
}

export interface PromptIO {
  /** Lê uma linha. Retorna `null` em EOF (Ctrl+D com linha vazia ou fim do stream). */
  question(prompt: string): Promise<string | null>;
  /** Lê uma linha sem ecoar os caracteres (para API keys). */
  secret(prompt: string): Promise<string | null>;
  /**
   * Registra um handler chamado se Ctrl+C for pressionado enquanto nenhum
   * prompt estiver pendente (execução em andamento). Retorna a função de dispose.
   */
  watchCancel?(onCancel: () => void): () => void;
}

type InputStream = Readable & {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
};

type OutputStream = Writable & { isTTY?: boolean };

interface PendingPrompt {
  resolve: (value: string | null) => void;
  reject: (error: unknown) => void;
  prompt: string;
  hidden: boolean;
}

function visibleLength(text: string): number {
  return text.replace(/\x1b\[[0-9;]*m/g, '').length;
}

interface EscapeSequence {
  params: string;
  final: string;
  next: number;
}

function parseEscape(text: string, start: number): EscapeSequence | null {
  if (text[start + 1] !== '[') return null;
  let index = start + 2;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code >= 0x30 && code <= 0x3f) {
      index += 1;
      continue;
    }
    if (code >= 0x40 && code <= 0x7e) {
      return { params: text.slice(start + 2, index), final: text[index], next: index + 1 };
    }
    return null;
  }
  return null;
}

/**
 * Editor de linha mínimo em raw mode (sem TUI): prompt, edição básica,
 * histórico com ↑/↓, máscara para segredos e Ctrl+C contextual
 * (cancela o prompt ou, durante uma execução, cancela a tarefa).
 */
export class TerminalPrompt implements PromptIO {
  private pending: PendingPrompt | null = null;
  private buffer = '';
  private cursor = 0;
  private readonly history: string[] = [];
  private historyIndex: number | null = null;
  private draft = '';
  private cancelHandler: (() => void) | null = null;
  private started = false;

  private readonly onData = (chunk: Buffer | string): void => {
    this.handleData(chunk);
  };

  constructor(
    private readonly input: InputStream,
    private readonly output: OutputStream,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.input.isTTY && typeof this.input.setRawMode === 'function') {
      this.input.setRawMode(true);
    }
    this.input.on('data', this.onData);
    this.input.resume?.();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.input.removeListener('data', this.onData);
    if (this.input.isTTY && typeof this.input.setRawMode === 'function') {
      try {
        this.input.setRawMode(false);
      } catch {
        // ignore
      }
    }
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve(null);
    }
    this.cancelHandler = null;
  }

  question(prompt: string): Promise<string | null> {
    return this.begin(prompt, false);
  }

  secret(prompt: string): Promise<string | null> {
    return this.begin(prompt, true);
  }

  watchCancel(onCancel: () => void): () => void {
    this.cancelHandler = onCancel;
    return () => {
      if (this.cancelHandler === onCancel) this.cancelHandler = null;
    };
  }

  private begin(prompt: string, hidden: boolean): Promise<string | null> {
    if (this.pending) return Promise.reject(new Error('Já há uma entrada pendente.'));
    this.buffer = '';
    this.cursor = 0;
    this.historyIndex = null;
    this.draft = '';
    return new Promise<string | null>((resolve, reject) => {
      this.pending = { resolve, reject, prompt, hidden };
      this.render();
    });
  }

  private render(): void {
    if (!this.pending) return;
    const display = this.pending.hidden ? '*'.repeat(this.buffer.length) : this.buffer;
    const afterCursor = this.pending.hidden
      ? '*'.repeat(Math.max(0, this.buffer.length - this.cursor))
      : this.buffer.slice(this.cursor);
    const moveLeft = visibleLength(afterCursor);
    this.output.write(`\r\x1b[K${this.pending.prompt}${display}${moveLeft > 0 ? `\x1b[${moveLeft}D` : ''}`);
  }

  private insert(text: string): void {
    if (!this.pending) return;
    this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor);
    this.cursor += text.length;
    this.render();
  }

  private backspace(): void {
    if (!this.pending || this.cursor === 0) return;
    const unit = this.buffer.charCodeAt(this.cursor - 1);
    const width = unit >= 0xdc00 && unit <= 0xdfff && this.cursor > 1 ? 2 : 1;
    this.buffer = this.buffer.slice(0, this.cursor - width) + this.buffer.slice(this.cursor);
    this.cursor -= width;
    this.render();
  }

  private deleteAtCursor(): void {
    if (!this.pending || this.cursor >= this.buffer.length) return;
    const unit = this.buffer.charCodeAt(this.cursor);
    const width = unit >= 0xd800 && unit <= 0xdbff ? 2 : 1;
    this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + width);
    this.render();
  }

  private historyMove(direction: 1 | -1): void {
    if (!this.pending || this.history.length === 0) return;
    if (this.historyIndex === null) {
      this.draft = this.buffer;
      this.historyIndex = direction === -1 ? this.history.length - 1 : this.history.length;
    } else {
      this.historyIndex += direction;
    }
    if (this.historyIndex < 0) this.historyIndex = 0;
    if (this.historyIndex >= this.history.length) {
      this.historyIndex = null;
      this.buffer = this.draft;
    } else {
      this.buffer = this.history[this.historyIndex];
    }
    this.cursor = this.buffer.length;
    this.render();
  }

  private submit(): void {
    if (!this.pending) return;
    const pending = this.pending;
    const value = this.buffer;
    this.pending = null;
    this.buffer = '';
    this.cursor = 0;
    this.historyIndex = null;
    this.draft = '';
    if (value.trim() && this.history[this.history.length - 1] !== value) {
      this.history.push(value);
    }
    this.output.write('\r\n');
    pending.resolve(value);
  }

  private handleCtrlC(): void {
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      this.buffer = '';
      this.cursor = 0;
      this.historyIndex = null;
      this.output.write('^C\r\n');
      pending.reject(new CancelledInputError());
      return;
    }
    this.cancelHandler?.();
  }

  private handleCtrlD(): void {
    if (!this.pending) return;
    if (this.buffer.length === 0) {
      const pending = this.pending;
      this.pending = null;
      this.output.write('\r\n');
      pending.resolve(null);
    } else {
      this.deleteAtCursor();
    }
  }

  private handleEscape(params: string, final: string): void {
    if (!this.pending) return;
    if (final === 'A') {
      this.historyMove(-1);
      return;
    }
    if (final === 'B') {
      this.historyMove(1);
      return;
    }
    if (final === 'C') {
      if (this.cursor < this.buffer.length) this.cursor += 1;
      this.render();
      return;
    }
    if (final === 'D') {
      if (this.cursor > 0) this.cursor -= 1;
      this.render();
      return;
    }
    if (final === 'H') {
      this.cursor = 0;
      this.render();
      return;
    }
    if (final === 'F') {
      this.cursor = this.buffer.length;
      this.render();
      return;
    }
    if (final === '~') {
      if (params === '3') this.deleteAtCursor();
      else if (params === '1' || params === '7') {
        this.cursor = 0;
        this.render();
      } else if (params === '4' || params === '8') {
        this.cursor = this.buffer.length;
        this.render();
      }
    }
  }

  private handleData(chunk: Buffer | string): void {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let index = 0;
    while (index < text.length) {
      const char = text[index];
      if (char === '\x1b') {
        const sequence = parseEscape(text, index);
        if (sequence) {
          this.handleEscape(sequence.params, sequence.final);
          index = sequence.next;
        } else {
          index += 1;
        }
        continue;
      }
      if (char === '\r' || char === '\n') {
        this.submit();
        index += 1;
        continue;
      }
      if (char === '\x03') {
        this.handleCtrlC();
        index += 1;
        continue;
      }
      if (char === '\x04') {
        this.handleCtrlD();
        index += 1;
        continue;
      }
      if (char === '\x7f' || char === '\b') {
        this.backspace();
        index += 1;
        continue;
      }
      if (char === '\x15') {
        if (this.pending) {
          this.buffer = '';
          this.cursor = 0;
          this.render();
        }
        index += 1;
        continue;
      }
      if (char === '\x01') {
        if (this.pending) {
          this.cursor = 0;
          this.render();
        }
        index += 1;
        continue;
      }
      if (char === '\x05') {
        if (this.pending) {
          this.cursor = this.buffer.length;
          this.render();
        }
        index += 1;
        continue;
      }
      const codePoint = text.codePointAt(index) ?? 0;
      if (codePoint < 0x20) {
        index += 1;
        continue;
      }
      const printable = String.fromCodePoint(codePoint);
      this.insert(printable);
      index += printable.length;
    }
  }
}

/** Prompt para stdin não-TTY (pipes/scripts): lê linhas até EOF, sem edição. */
export class LinePrompt implements PromptIO {
  private readonly rl: readline.Interface;
  private readonly iterator: AsyncIterator<string>;

  constructor(
    input: Readable,
    private readonly output: OutputStream,
  ) {
    this.rl = readline.createInterface({ input, terminal: false });
    this.iterator = this.rl[Symbol.asyncIterator]();
  }

  async question(prompt: string): Promise<string | null> {
    this.output.write(prompt);
    const next = await this.iterator.next();
    if (next.done) return null;
    return String(next.value).replace(/\r$/, '');
  }

  async secret(prompt: string): Promise<string | null> {
    return this.question(prompt);
  }

  close(): void {
    this.rl.close();
  }
}
