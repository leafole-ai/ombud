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

export const AUTHORIZED_ROOTS_SETTING_KEY = 'authorizedRoots';

/**
 * Fronteira de segurança do workspace.
 *
 * Responsabilidades:
 *  - autorizar diretórios de workspace dentro de uma raiz permitida;
 *  - canonicalizar caminhos com `realpath` antes de qualquer operação;
 *  - impedir caminhos absolutos, `..` e symlinks/junções que escapem da raiz;
 *  - bloquear arquivos sensíveis (credenciais) nas ferramentas de arquivo.
 *
 * Além da raiz principal (`OMBUD_WORKSPACES_ROOT`/`DIAMIND_WORKSPACES_ROOT`
 * ou `./workspace` por padrão), o usuário pode autorizar explicitamente
 * raízes adicionais — por exemplo a raiz do projeto — via `--workspace-root`
 * na invocação ou `/authorize-root` na sessão (com confirmação). Raízes
 * extras autorizadas persistem em settings e podem ser revogadas com
 * `/unauthorize-root`. Nada é ampliado silenciosamente.
 *
 * Limitação: as verificações são feitas antes da operação. Em um cenário de
 * corrida (outro processo trocando um diretório por um symlink entre a
 * verificação e o uso), há uma janela TOCTOU residual. O MVP é local e de
 * usuário único; para isolamento forte de comandos, use o modo Docker.
 */
export class WorkspacePolicy {
  private extraRoots: string[] = [];

  private constructor(readonly allowedRoot: string) {}

  static async create(allowedRootInput: string, additionalRoots: string[] = []): Promise<WorkspacePolicy> {
    const absolute = path.resolve(allowedRootInput);
    await fs.mkdir(absolute, { recursive: true });
    const real = await fs.realpath(absolute);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new AppError('WORKSPACES_ROOT_INVALID', `A raiz de workspaces não é um diretório: ${absolute}`);
    }
    const policy = new WorkspacePolicy(real);
    for (const extra of additionalRoots) {
      try {
        await policy.addAuthorizedRoot(extra);
      } catch {
        // Raiz extra persistida que não existe mais: ignorada na inicialização.
      }
    }
    return policy;
  }

  getAdditionalRoots(): string[] {
    return [...this.extraRoots];
  }

  allRoots(): string[] {
    return [this.allowedRoot, ...this.extraRoots];
  }

  /**
   * Autoriza explicitamente um diretório adicional como raiz de workspace
   * (ex.: a raiz do projeto). Idempotente; retorna o caminho canônico.
   */
  async addAuthorizedRoot(candidate: string): Promise<string> {
    if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) {
      throw new AppError('WORKSPACE_INVALID', 'Caminho de raiz inválido.');
    }
    const resolved = path.resolve(candidate);
    let real: string;
    try {
      real = await fs.realpath(resolved);
    } catch {
      throw new AppError('WORKSPACE_NOT_FOUND', `Diretório não encontrado: ${candidate}`);
    }
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new AppError('WORKSPACE_NOT_FOUND', 'O caminho autorizado não é um diretório.');
    }
    if (real !== this.allowedRoot && !this.extraRoots.includes(real)) {
      this.extraRoots.push(real);
    }
    return real;
  }

  /** Revoga uma raiz extra autorizada. A raiz principal não é removível por aqui. */
  async removeAuthorizedRoot(candidate: string): Promise<boolean> {
    const resolved = path.resolve(candidate);
    let real = resolved;
    try {
      real = await fs.realpath(resolved);
    } catch {
      // usa o caminho lexical para comparar com as raízes conhecidas
    }
    if (real === this.allowedRoot || resolved === this.allowedRoot) {
      throw new AppError(
        'ROOT_NOT_REMOVABLE',
        'A raiz principal vem de OMBUD_WORKSPACES_ROOT (ou do padrão ./workspace) e não pode ser revogada pela sessão; ajuste a configuração para alterá-la.',
      );
    }
    const before = this.extraRoots.length;
    this.extraRoots = this.extraRoots.filter((root) => root !== real && root !== resolved);
    return this.extraRoots.length < before;
  }

  /** Lista cada raiz autorizada e seus subdiretórios imediatos (sem symlinks). */
  async listWorkspaces(): Promise<WorkspaceInfo[]> {
    const workspaces: WorkspaceInfo[] = [];
    const seen = new Set<string>();

    const pushRoot = async (root: string, isPrimary: boolean): Promise<void> => {
      if (seen.has(root)) return;
      seen.add(root);
      workspaces.push({
        path: isPrimary ? '.' : root,
        name: path.basename(root) || root,
        canonicalPath: root,
      });
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = await fs.readdir(root, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (workspaces.length >= 201) break;
        if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
        const candidate = path.join(root, entry.name);
        try {
          const real = await fs.realpath(candidate);
          if (!isInside(root, real) || seen.has(real)) continue;
          seen.add(real);
          workspaces.push({
            path: isPrimary ? entry.name : candidate,
            name: entry.name,
            canonicalPath: real,
          });
        } catch {
          // Entrada inacessível: ignora.
        }
      }
    };

    await pushRoot(this.allowedRoot, true);
    for (const extra of this.extraRoots) {
      await pushRoot(extra, false);
      if (workspaces.length >= 201) break;
    }
    return workspaces;
  }

  private async authorizeInside(root: string, resolved: string): Promise<string> {
    let real: string;
    try {
      real = await fs.realpath(resolved);
    } catch {
      throw new AppError('WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');
    }
    if (!isInside(root, real)) {
      throw new AppError('WORKSPACE_NOT_AUTHORIZED', 'O workspace solicitado resolve para fora do diretório autorizado.');
    }
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new AppError('WORKSPACE_NOT_FOUND', 'Workspace não é um diretório.');
    }
    return real;
  }

  /**
   * Autoriza um workspace. Caminhos absolutos precisam estar em qualquer raiz
   * autorizada (principal ou explicitamente adicionada); relativos são
   * resolvidos primeiro contra a raiz principal e depois contra as extras.
   * O caminho retornado é canônico (realpath).
   */
  async authorize(candidate: string = '.'): Promise<string> {
    if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) {
      throw new AppError('WORKSPACE_INVALID', 'Workspace inválido.');
    }

    if (path.isAbsolute(candidate)) {
      const resolved = path.resolve(candidate);
      const root = this.allRoots().find((candidateRoot) => isInside(candidateRoot, resolved));
      if (!root) {
        throw new AppError(
          'WORKSPACE_NOT_AUTHORIZED',
          'O workspace solicitado está fora dos diretórios autorizados. Use /authorize-root para autorizar explicitamente outro diretório (ex.: a raiz do projeto).',
        );
      }
      return this.authorizeInside(root, resolved);
    }

    const primaryResolved = path.resolve(this.allowedRoot, candidate);
    const primaryInside = isInside(this.allowedRoot, primaryResolved);
    if (primaryInside) {
      try {
        return await this.authorizeInside(this.allowedRoot, primaryResolved);
      } catch (error) {
        if ((error as AppError).code !== 'WORKSPACE_NOT_FOUND') throw error;
        // Não existe na raiz principal: tenta as raízes extras abaixo.
      }
    }

    let sawInside = primaryInside;
    for (const root of this.extraRoots) {
      const resolved = path.resolve(root, candidate);
      if (!isInside(root, resolved)) continue;
      sawInside = true;
      try {
        return await this.authorizeInside(root, resolved);
      } catch (error) {
        if ((error as AppError).code === 'WORKSPACE_NOT_FOUND') continue;
        throw error;
      }
    }
    if (sawInside) {
      throw new AppError('WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');
    }
    throw new AppError(
      'WORKSPACE_NOT_AUTHORIZED',
      'O workspace solicitado está fora dos diretórios autorizados. Use /authorize-root para autorizar explicitamente outro diretório (ex.: a raiz do projeto).',
    );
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
