import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError, ToolError } from '../shared/errors.js';
import { isSensitiveRelativePath } from './sensitive.js';

export interface WorkspaceInfo {
  /** Caminho relativo à raiz autorizada ("." para a própria raiz). */
  path: string;
  name: string;
  canonicalPath: string;
}

/** Nomes de diretórios ruidosos que não devem ser percorridos por padrão. */
export const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.diamind',
  '.ombud',
  'out',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
]);

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function assertNotSensitive(relativePath: string): void {
  if (isSensitiveRelativePath(relativePath)) {
    throw new ToolError(
      'SENSITIVE_FILE',
      `Acesso bloqueado: "${relativePath}" parece conter credenciais ou configuração sensível. Peça ao usuário para manipular esse arquivo manualmente.`,
    );
  }
}

/**
 * Fronteira de segurança do workspace.
 *
 * Responsabilidades:
 *  - autorizar diretórios de workspace dentro de uma raiz permitida;
 *  - canonicalizar caminhos com `realpath` antes de qualquer operação;
 *  - impedir caminhos absolutos, `..` e symlinks/junções que escapem da raiz;
 *  - bloquear arquivos sensíveis (credenciais) nas ferramentas de arquivo.
 *
 * Limitação: as verificações são feitas antes da operação. Em um cenário de
 * corrida (outro processo trocando um diretório por um symlink entre a
 * verificação e o uso), há uma janela TOCTOU residual. O MVP é local e de
 * usuário único; para isolamento forte de comandos, use o modo Docker.
 */
export class WorkspacePolicy {
  private constructor(readonly allowedRoot: string) {}

  static async create(allowedRootInput: string): Promise<WorkspacePolicy> {
    const absolute = path.resolve(allowedRootInput);
    await fs.mkdir(absolute, { recursive: true });
    const real = await fs.realpath(absolute);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new AppError('WORKSPACES_ROOT_INVALID', `A raiz de workspaces não é um diretório: ${absolute}`);
    }
    return new WorkspacePolicy(real);
  }

  /** Lista a própria raiz e seus subdiretórios imediatos (sem symlinks). */
  async listWorkspaces(): Promise<WorkspaceInfo[]> {
    const rootName = path.basename(this.allowedRoot) || this.allowedRoot;
    const workspaces: WorkspaceInfo[] = [{ path: '.', name: rootName, canonicalPath: this.allowedRoot }];

    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await fs.readdir(this.allowedRoot, { withFileTypes: true });
    } catch {
      return workspaces;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (workspaces.length >= 101) break;
      if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
      const candidate = path.join(this.allowedRoot, entry.name);
      try {
        const real = await fs.realpath(candidate);
        if (!isInside(this.allowedRoot, real)) continue;
        workspaces.push({ path: entry.name, name: entry.name, canonicalPath: real });
      } catch {
        // Entrada inacessível: ignora.
      }
    }
    return workspaces;
  }

  /**
   * Autoriza um workspace. `candidate` pode ser absoluto ou relativo à raiz
   * permitida. O caminho retornado é canônico (realpath).
   */
  async authorize(candidate: string = '.'): Promise<string> {
    if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) {
      throw new AppError('WORKSPACE_INVALID', 'Workspace inválido.');
    }
    const resolved = path.resolve(this.allowedRoot, candidate);
    if (!isInside(this.allowedRoot, resolved)) {
      throw new AppError('WORKSPACE_NOT_AUTHORIZED', 'O workspace solicitado está fora do diretório autorizado.');
    }
    let real: string;
    try {
      real = await fs.realpath(resolved);
    } catch {
      throw new AppError('WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');
    }
    if (!isInside(this.allowedRoot, real)) {
      throw new AppError('WORKSPACE_NOT_AUTHORIZED', 'O workspace solicitado resolve para fora do diretório autorizado.');
    }
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new AppError('WORKSPACE_NOT_FOUND', 'Workspace não é um diretório.');
    }
    return real;
  }

  /** Verifica novamente se um caminho canônico de workspace continua autorizado. */
  async reauthorize(workspacePath: string): Promise<string> {
    return this.authorize(workspacePath);
  }
}

export interface ResolvedWriteTarget {
  target: string;
  existed: boolean;
}

/**
 * Visão de filesystem limitada a um workspace canônico. Todas as ferramentas
 * de arquivos recebem uma instância desta classe e só conseguem endereçar
 * caminhos dentro de `root`.
 */
export class WorkspaceFS {
  readonly root: string;

  constructor(canonicalRoot: string) {
    this.root = canonicalRoot;
  }

  relative(absolutePath: string): string {
    const rel = path.relative(this.root, absolutePath);
    return rel === '' ? '.' : rel.split(path.sep).join('/');
  }

  private normalizeInput(raw: string): string {
    if (typeof raw !== 'string') throw new ToolError('INVALID_PATH', 'O caminho precisa ser uma string.');
    if (raw.includes('\0')) throw new ToolError('INVALID_PATH', 'O caminho contém caracteres inválidos.');
    const trimmed = raw.trim();
    if (trimmed === '') throw new ToolError('INVALID_PATH', 'Informe um caminho relativo ao workspace.');

    const slashed = trimmed.replace(/\\/g, '/');
    if (
      path.posix.isAbsolute(slashed) ||
      path.win32.isAbsolute(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      slashed.startsWith('~')
    ) {
      throw new ToolError('ABSOLUTE_PATH_BLOCKED', 'Caminhos absolutos não são permitidos. Use um caminho relativo ao workspace.');
    }
    const segments = slashed.split('/');
    if (segments.includes('..')) {
      throw new ToolError('PATH_TRAVERSAL_BLOCKED', 'O caminho contém ".." e foi bloqueado. Use caminhos relativos dentro do workspace.');
    }
    return slashed;
  }

  private lexicalCandidate(raw: string): string {
    const normalized = this.normalizeInput(raw);
    const candidate = path.resolve(this.root, normalized);
    if (!isInside(this.root, candidate)) {
      throw new ToolError('PATH_OUTSIDE_WORKSPACE', 'O caminho está fora do workspace autorizado.');
    }
    return candidate;
  }

  /** Resolve um arquivo ou diretório existente, seguindo symlinks apenas se o alvo permanecer no workspace. */
  async resolveExisting(raw: string, kind?: 'file' | 'dir'): Promise<string> {
    const candidate = this.lexicalCandidate(raw);
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        if (isSensitiveRelativePath(this.relative(candidate))) {
          throw new ToolError('SENSITIVE_FILE', 'Acesso bloqueado a arquivo sensível.');
        }
        throw new ToolError('FILE_NOT_FOUND', `Caminho não encontrado no workspace: ${raw}`);
      }
      throw new ToolError('INVALID_PATH', `Não foi possível resolver o caminho: ${raw}`);
    }
    if (!isInside(this.root, real)) {
      throw new ToolError(
        'PATH_OUTSIDE_WORKSPACE',
        'O caminho aponta (via symlink) para fora do workspace autorizado e foi bloqueado.',
      );
    }
    const stat = await fs.stat(real);
    if (kind === 'file' && !stat.isFile()) {
      throw new ToolError('NOT_A_FILE', `O caminho não é um arquivo: ${raw}`);
    }
    if (kind === 'dir' && !stat.isDirectory()) {
      throw new ToolError('NOT_A_DIRECTORY', `O caminho não é um diretório: ${raw}`);
    }
    assertNotSensitive(this.relative(real));
    return real;
  }

  async resolveDirectory(raw: string = '.'): Promise<string> {
    return this.resolveExisting(raw, 'dir');
  }

  async resolveFile(raw: string): Promise<string> {
    return this.resolveExisting(raw, 'file');
  }

  /**
   * Resolve um destino de escrita. O arquivo pode não existir, mas o ancestral
   * existente mais próximo precisa estar canonicamente dentro do workspace.
   */
  async resolveForWrite(raw: string): Promise<ResolvedWriteTarget> {
    const candidate = this.lexicalCandidate(raw);
    if (candidate === this.root) {
      throw new ToolError('INVALID_PATH', 'Não é possível escrever no diretório raiz do workspace.');
    }

    try {
      const real = await fs.realpath(candidate);
      if (!isInside(this.root, real)) {
        throw new ToolError('PATH_OUTSIDE_WORKSPACE', 'O arquivo aponta para fora do workspace e a escrita foi bloqueada.');
      }
      const stat = await fs.stat(real);
      if (!stat.isFile()) throw new ToolError('NOT_A_FILE', `O destino não é um arquivo: ${raw}`);
      assertNotSensitive(this.relative(real));
      return { target: real, existed: true };
    } catch (error) {
      if (!(error instanceof ToolError) && errorCode(error) === 'ENOENT') {
        // O destino não existe (ou é um symlink quebrado); vamos analisar os ancestrais.
      } else {
        throw error;
      }
    }

    let current = candidate;
    const suffix: string[] = [];
    while (true) {
      try {
        const real = await fs.realpath(current);
        if (!isInside(this.root, real)) {
          throw new ToolError('PATH_OUTSIDE_WORKSPACE', 'Um diretório ancestral aponta para fora do workspace. Escrita bloqueada.');
        }
        const stat = await fs.stat(real);
        if (!stat.isDirectory()) {
          throw new ToolError('INVALID_PATH', `Um componente do caminho não é diretório: ${this.relative(current)}`);
        }
        const target = path.join(real, ...suffix);
        if (!isInside(this.root, target) || target === this.root) {
          throw new ToolError('PATH_OUTSIDE_WORKSPACE', 'O destino está fora do workspace autorizado.');
        }
        assertNotSensitive(this.relative(target));
        assertNotSensitive(this.relative(candidate));
        return { target, existed: false };
      } catch (error) {
        if (error instanceof ToolError) throw error;
        if (errorCode(error) === 'ENOENT') {
          // Distingue "não existe" de "symlink quebrado": um symlink quebrado não pode ser verificado.
          try {
            const linkStat = await fs.lstat(current);
            if (linkStat.isSymbolicLink()) {
              throw new ToolError('PATH_OUTSIDE_WORKSPACE', 'Symlink inválido ou direcionado para fora do workspace. Escrita bloqueada.');
            }
          } catch (lstatError) {
            if (lstatError instanceof ToolError) throw lstatError;
            if (errorCode(lstatError) !== 'ENOENT') throw lstatError;
          }
          const parent = path.dirname(current);
          if (parent === current) throw new ToolError('INVALID_PATH', 'Caminho inválido.');
          suffix.unshift(path.basename(current));
          current = parent;
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Escrita atômica com verificação: grava em arquivo temporário no mesmo
   * diretório, renomeia e relê o conteúdo para confirmar tamanho e SHA-256.
   */
  async writeVerified(
    raw: string,
    content: string,
  ): Promise<{ path: string; absolutePath: string; bytes: number; sha256: string; created: boolean }> {
    const first = await this.resolveForWrite(raw);
    await fs.mkdir(path.dirname(first.target), { recursive: true });
    // Revalida depois de criar diretórios para reduzir a janela de corrida.
    const resolved = await this.resolveForWrite(raw);
    const dir = path.dirname(resolved.target);
    const base = path.basename(resolved.target);
    const tempPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString('hex')}.diamind-tmp`);
    const expected = Buffer.from(content, 'utf8');
    const expectedHash = crypto.createHash('sha256').update(expected).digest('hex');

    try {
      await fs.writeFile(tempPath, expected, { flag: 'wx' });
      await fs.rename(tempPath, resolved.target);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw new ToolError('WRITE_FAILED', `Não foi possível gravar o arquivo: ${(error as Error).message}`);
    }

    const verifyBuffer = await fs.readFile(resolved.target);
    const verifyHash = crypto.createHash('sha256').update(verifyBuffer).digest('hex');
    if (verifyHash !== expectedHash) {
      throw new ToolError('WRITE_VERIFICATION_FAILED', 'A verificação pós-escrita falhou: o conteúdo relido não corresponde ao gravado.');
    }

    return {
      path: this.relative(resolved.target),
      absolutePath: resolved.target,
      bytes: expected.byteLength,
      sha256: expectedHash,
      created: !resolved.existed,
    };
  }
}

/** Lança erro se o caminho relativo for sensível. Útil para list/search. */
export function assertPathNotSensitive(relativePath: string): void {
  assertNotSensitive(relativePath);
}
