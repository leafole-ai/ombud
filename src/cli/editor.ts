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
  /** Lê uma entrada (pode conter várias linhas). Retorna `null` em EOF (Ctrl+D com entrada vazia ou fim do stream). */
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

type OutputStream = Writable & { isTTY?: boolean; columns?: number };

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

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

/**
 * Sanitiza texto colado: normaliza quebras, remove sequências de escape e
 * controles (exceto \n) e troca tab por espaços — colar nunca pode injetar
 * códigos de terminal no redraw nem submeter a mensagem por acidente.
 */
export function sanitizePastedText(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\t/g, '  ');
}

/**
 * Editor de entrada em raw mode (sem TUI): prompt multilinha, colagem
 * (bracketed paste com fallback heurístico), histórico com ↑/↓, máscara
 * para segredos e Ctrl+C contextual (cancela o prompt ou, durante uma
 * execução, cancela a tarefa).
 *
 * Teclas: Enter (\r) envia; Ctrl+J (\n) e Shift/Alt/Ctrl+Enter inserem
 * nova linha; ↑/↓ navegam entre linhas do texto e depois pelo histórico.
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
  private pasting = false;
  private pasteBuffer = '';
  private renderedRows = 0;
  private lastCursorRow = 0;

  private readonly onData = (chunk: Buffer | string): void => {
    this.handleData(chunk);
  };

  private readonly onResize = (): void => {
    this.render();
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
      // Habilita bracketed paste: colagens chegam marcadas (200~/201~) e nunca
      // são confundidas com Enter digitado.
      try {
        this.output.write('\x1b[?2004h');
      } catch {
        // ignore
      }
    }
    this.input.on('data', this.onData);
    this.input.resume?.();
    try {
      const emitter = this.output as unknown as { on?: (event: string, cb: () => void) => void };
      emitter.on?.('resize', this.onResize);
    } catch {
      // sem suporte a resize neste stream
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.input.removeListener('data', this.onData);
    try {
      const emitter = this.output as unknown as { removeListener?: (event: string, cb: () => void) => void; off?: (event: string, cb: () => void) => void };
      (emitter.removeListener ?? emitter.off)?.call(emitter, 'resize', this.onResize);
    } catch {
      // ignore
    }
    if (this.input.isTTY && typeof this.input.setRawMode === 'function') {
      try {
        this.output.write('\x1b[?2004l');
      } catch {
        // ignore
      }
      try {
        this.input.setRawMode(false);
      } catch {
        // ignore
      }
    }
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      this.resetRenderState();
      pending.resolve(null);
    }
    this.cancelHandler = null;
    this.pasting = false;
    this.pasteBuffer = '';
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
    this.pasting = false;
    this.pasteBuffer = '';
    this.resetRenderState();
    return new Promise<string | null>((resolve, reject) => {
      this.pending = { resolve, reject, prompt, hidden };
      this.render();
    });
  }

  private resetRenderState(): void {
    this.renderedRows = 0;
    this.lastCursorRow = 0;
  }

  private terminalColumns(): number {
    const columns = this.output.columns;
    return typeof columns === 'number' && columns > 0 ? columns : 0;
  }

  private rowsForLine(visibleLen: number, prefixLen: number): number {
    const cols = this.terminalColumns();
    if (cols <= 0) return 1;
    return Math.max(1, Math.ceil((prefixLen + visibleLen) / cols));
  }

  private render(): void {
    if (!this.pending) return;
    const prompt = this.pending.prompt;
    const prefixLen = visibleLength(prompt);
    const display = this.pending.hidden ? this.buffer.replace(/[^\n]/g, '*') : this.buffer;
    const lines = display.split('\n');
    const cols = this.terminalColumns();

    let totalRows = 0;
    const rowStarts: number[] = [];
    for (const line of lines) {
      rowStarts.push(totalRows);
      totalRows += this.rowsForLine(visibleLength(line), prefixLen);
    }

    const beforeCursor = this.buffer.slice(0, this.cursor);
    const cursorLine = beforeCursor.split('\n').length - 1;
    const cursorCol = this.cursor - (beforeCursor.lastIndexOf('\n') + 1);
    const cursorRow = rowStarts[cursorLine] + (cols > 0 ? Math.floor((prefixLen + cursorCol) / cols) : 0);

    let out = '';
    if (this.renderedRows > 0) {
      if (this.renderedRows - 1 > 0) out += `\x1b[${this.renderedRows - 1}A`;
      out += '\r\x1b[J';
    }
    lines.forEach((line, index) => {
      if (index > 0) out += '\r\n';
      out += `${index === 0 ? prompt : ' '.repeat(prefixLen)}${line}`;
    });
    const rowsFromBottom = totalRows - 1 - cursorRow;
    if (rowsFromBottom > 0) out += `\x1b[${rowsFromBottom}A`;
    out += '\r';
    const cursorColVisual = cols > 0 ? ((prefixLen + cursorCol) % cols) + 1 : prefixLen + cursorCol + 1;
    if (cursorColVisual > 1) out += `\x1b[${cursorColVisual - 1}C`;

    this.renderedRows = totalRows;
    this.lastCursorRow = cursorRow;
    this.output.write(out);
  }

  /** Move o cursor para o fim do bloco renderizado e avança uma linha. */
  private finishLine(): void {
    let out = '';
    const down = Math.max(0, this.renderedRows - 1 - this.lastCursorRow);
    if (down > 0) out += `\x1b[${down}B`;
    out += '\r\n';
    this.resetRenderState();
    this.output.write(out);
  }

  private insertText(text: string): void {
    if (!this.pending || !text) return;
    this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor);
    this.cursor += text.length;
    this.historyIndex = null;
    this.render();
  }

  private insertPaste(raw: string): void {
    if (!this.pending) return;
    const sanitized = sanitizePastedText(raw);
    if (sanitized) this.insertText(sanitized);
  }

  private backspace(): void {
    if (!this.pending || this.cursor === 0) return;
    const unit = this.buffer.charCodeAt(this.cursor - 1);
    const width = unit >= 0xdc00 && unit <= 0xdfff && this.cursor > 1 ? 2 : 1;
    this.buffer = this.buffer.slice(0, this.cursor - width) + this.buffer.slice(this.cursor);
    this.cursor -= width;
    this.historyIndex = null;
    this.render();
  }

  private deleteAtCursor(): void {
    if (!this.pending || this.cursor >= this.buffer.length) return;
    const unit = this.buffer.charCodeAt(this.cursor);
    const width = unit >= 0xd800 && unit <= 0xdbff ? 2 : 1;
    this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + width);
    this.historyIndex = null;
    this.render();
  }

  private lineStartIndex(): number {
    return this.buffer.lastIndexOf('\n', this.cursor - 1) + 1;
  }

  private lineEndIndex(): number {
    const next = this.buffer.indexOf('\n', this.cursor);
    return next < 0 ? this.buffer.length : next;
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

  private moveVertical(delta: 1 | -1): void {
    if (!this.pending) return;
    const lines = this.buffer.split('\n');
    const before = this.buffer.slice(0, this.cursor);
    const lineIndex = before.split('\n').length - 1;
    const col = this.cursor - (before.lastIndexOf('\n') + 1);
    const targetLine = lineIndex + delta;
    if (targetLine < 0) {
      this.historyMove(-1);
      return;
    }
    if (targetLine >= lines.length) {
      this.historyMove(1);
      return;
    }
    let start = 0;
    for (let index = 0; index < targetLine; index++) start += lines[index].length + 1;
    this.cursor = start + Math.min(col, lines[targetLine].length);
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
    this.pasting = false;
    this.pasteBuffer = '';
    if (value.trim() && this.history[this.history.length - 1] !== value) {
      this.history.push(value);
    }
    this.finishLine();
    pending.resolve(value);
  }

  private handleCtrlC(): void {
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      this.buffer = '';
      this.cursor = 0;
      this.historyIndex = null;
      this.pasting = false;
      this.pasteBuffer = '';
      this.finishLine();
      this.output.write('^C');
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
      this.finishLine();
      pending.resolve(null);
    } else {
      this.deleteAtCursor();
    }
  }

  private handleEscape(params: string, final: string): void {
    if (!this.pending) return;
    if (final === 'A') {
      this.moveVertical(-1);
      return;
    }
    if (final === 'B') {
      this.moveVertical(1);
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
      this.cursor = this.lineStartIndex();
      this.render();
      return;
    }
    if (final === 'F') {
      this.cursor = this.lineEndIndex();
      this.render();
      return;
    }
    if (final === '~') {
      if (params === '3') this.deleteAtCursor();
      else if (params === '1' || params === '7') {
        this.cursor = this.lineStartIndex();
        this.render();
      } else if (params === '4' || params === '8') {
        this.cursor = this.lineEndIndex();
        this.render();
      }
      return;
    }
    if (final === 'u' && params.startsWith('13')) {
      // Enter com modificador (Shift/Alt/Ctrl via CSI-u): nova linha.
      this.insertText('\n');
    }
  }

  /** Meio de chunk com quebra seguida de mais conteúdo = colagem (terminais sem bracketed paste). */
  private looksLikePaste(text: string): boolean {
    const firstBreak = text.search(/[\r\n]/);
    if (firstBreak < 0) return false;
    const rest = text.slice(firstBreak).replace(/^(\r\n|\r|\n)+/, '');
    return rest.trim().length > 0;
  }

  private drainPaste(): void {
    const endIndex = this.pasteBuffer.indexOf(BRACKETED_PASTE_END);
    if (endIndex < 0) return;
    const content = this.pasteBuffer.slice(0, endIndex);
    const rest = this.pasteBuffer.slice(endIndex + BRACKETED_PASTE_END.length);
    this.pasting = false;
    this.pasteBuffer = '';
    this.insertPaste(content);
    if (rest) this.handleData(rest);
  }

  private handleData(chunk: Buffer | string): void {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);

    if (this.pasting) {
      this.pasteBuffer += text;
      this.drainPaste();
      return;
    }

    if (this.looksLikePaste(text)) {
      // Colagem sem bracketed paste: insere tudo como texto (nunca envia por linha).
      this.insertPaste(text);
      return;
    }

    let index = 0;
    while (index < text.length) {
      const char = text[index];

      if (char === '\x1b') {
        // Alt+Enter em muitos terminais: ESC seguido de CR/LF.
        if (text[index + 1] === '\r' || text[index + 1] === '\n') {
          this.insertText('\n');
          index += 2;
          continue;
        }
        const sequence = parseEscape(text, index);
        if (sequence) {
          if (sequence.params === '200' && sequence.final === '~') {
            this.pasting = true;
            this.pasteBuffer = text.slice(sequence.next);
            this.drainPaste();
            return;
          }
          this.handleEscape(sequence.params, sequence.final);
          index = sequence.next;
        } else {
          index += 1;
        }
        continue;
      }
      if (char === '\r') {
        this.submit();
        index += 1;
        continue;
      }
      if (char === '\n') {
        // Ctrl+J: nova linha sem enviar.
        this.insertText('\n');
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
          this.historyIndex = null;
          this.render();
        }
        index += 1;
        continue;
      }
      if (char === '\x01') {
        if (this.pending) {
          this.cursor = this.lineStartIndex();
          this.render();
        }
        index += 1;
        continue;
      }
      if (char === '\x05') {
        if (this.pending) {
          this.cursor = this.lineEndIndex();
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
      this.insertText(printable);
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
