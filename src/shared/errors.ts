/**
 * Erro base da aplicação. `code` é um identificador estável e seguro para
 * ser exposto ao cliente; `message` nunca deve conter segredos.
 */
export class AppError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, new.target);
  }
}

/** Erro estruturado devolvido ao modelo como resultado de uma ferramenta. */
export class ToolError extends AppError {}
