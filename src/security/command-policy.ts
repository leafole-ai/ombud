import path from 'node:path';
import { AppError } from '../shared/errors.js';

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);
const PACKAGE_MANAGER_SUBCOMMANDS = new Set([
  'install',
  'i',
  'ci',
  'test',
  't',
  'tst',
  'start',
  'run',
  'run-script',
  'ls',
  'list',
  'outdated',
  'audit',
  'why',
  'explain',
  'help',
  'version',
]);
const GIT_READONLY_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'version', 'help', 'blame', 'shortlog']);
const PREFIX_BLOCKED_FLAGS = [
  '-g',
  '--global',
  '--location',
  '--prefix',
  '--userconfig',
  '--globalconfig',
  '--cache',
  '--logs-dir',
  '--logs-max',
  '--tmp',
  '--cwd',
  '--dir',
  '--chdir',
];
const NODE_BLOCKED_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
  '--inspect-port',
  '--debug',
  '--debug-brk',
  '--env-file',
  '--env-file-if-exists',
  '--test-reporter',
  '--test-reporter-destination',
  '--input-type',
]);
const GIT_BLOCKED_FLAGS = [
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
  '--upload-pack',
  '--no-index',
  '--ext-diff',
  '--textconv',
  '--open-files-in-pager',
  '--man-path',
  '--html-path',
  '--info-path',
];

function blocked(message: string): AppError {
  return new AppError('COMMAND_BLOCKED', message);
}

function flagName(arg: string): string {
  const eq = arg.indexOf('=');
  return (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
}

function hasTraversalValue(value: string): boolean {
  // Detecta ".." como segmento de caminho, inclusive após "=", ":" ou separadores.
  if (/(^|[\\/:=])\.\.([\\/]|$)/.test(value)) return true;
  // Caminhos codificados usados para tentar burlar a checagem textual.
  if (/%2e%2e|%2f|%5c/i.test(value)) return true;
  return false;
}

function assertSafeArgument(arg: string): void {
  if (/[\0\r\n]/.test(arg)) throw blocked('O argumento contém caracteres de controle e foi bloqueado.');
  if (/`|\$\(/.test(arg)) throw blocked('Substituição de comando não é permitida.');
  if (arg.startsWith('~')) throw blocked('Caminhos com "~" (home do usuário) não são permitidos.');
  if (/^[A-Za-z]:/.test(arg) || path.posix.isAbsolute(arg) || path.win32.isAbsolute(arg)) {
    throw blocked('Caminhos absolutos não são permitidos em comandos do terminal. Use caminhos relativos ao workspace.');
  }

  const values = arg.includes('=') ? [arg, arg.slice(arg.indexOf('=') + 1)] : [arg];
  for (const value of values) {
    // Um valor após "=" também pode ser um caminho absoluto.
    if (/^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value) || value.startsWith('\\\\')) {
      throw blocked('Caminhos absolutos não são permitidos em argumentos do terminal.');
    }
    if (hasTraversalValue(value)) {
      throw blocked('O argumento contém ".." e foi bloqueado para impedir a saída do workspace.');
    }
  }
}

/**
 * Tokeniza a linha de comando sem usar shell. Operadores como `;`, `|`, `&&`,
 * `>`, `<` e subshells são rejeitados fora de aspas; não há expansão de
 * variáveis, globs ou substituição de comandos.
 */
export function tokenizeCommand(command: string): string[] {
  if (typeof command !== 'string') throw blocked('Comando inválido.');
  if (command.length > 4000) throw blocked('Comando longo demais.');
  if (/[\0\r\n]/.test(command)) throw blocked('O comando contém quebras de linha ou caracteres de controle.');
  if (/`|\$\(/.test(command)) throw blocked('Substituição de comando não é permitida.');

  const tokens: string[] = [];
  let current = '';
  let tokenStarted = false;
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      tokenStarted = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    if (';|&<>()'.includes(char)) {
      throw blocked(`Operador de shell "${char}" não é permitido. Execute um único comando por vez, sem pipes, redirecionamentos ou encadeamento.`);
    }
    current += char;
    tokenStarted = true;
  }

  if (quote) throw blocked('Aspas não fechadas no comando.');
  if (tokenStarted) tokens.push(current);
  return tokens;
}

export interface EvaluatedCommand {
  /** Nome normalizado do executável (sem .exe/.cmd). */
  executable: string;
  args: string[];
}

export class CommandPolicy {
  private readonly allowed: Set<string>;

  constructor(allowedCommands: string[]) {
    this.allowed = new Set(allowedCommands.map((name) => name.trim().toLowerCase()).filter(Boolean));
  }

  getAllowedCommands(): string[] {
    return [...this.allowed].sort();
  }

  setAllowedCommands(commands: string[]): void {
    this.allowed.clear();
    for (const command of commands) {
      const normalized = command.trim().toLowerCase();
      if (normalized) this.allowed.add(normalized);
    }
  }

  evaluate(command: string): EvaluatedCommand {
    const tokens = tokenizeCommand(command);
    if (tokens.length === 0) throw new AppError('COMMAND_EMPTY', 'Informe um comando para executar.');
    const rawExecutable = tokens[0];
    const args = tokens.slice(1);

    if (/[\\/:]/.test(rawExecutable)) {
      throw blocked('Informe apenas o nome do executável (ex.: npm, node), não um caminho.');
    }
    const executable = rawExecutable.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '');
    if (!this.allowed.has(executable)) {
      throw new AppError(
        'COMMAND_NOT_ALLOWED',
        `O comando "${rawExecutable}" não está autorizado. Comandos permitidos: ${this.getAllowedCommands().join(', ')}.`,
      );
    }

    for (const arg of args) assertSafeArgument(arg);

    if (executable === 'node') this.validateNode(args);
    else if (executable === 'git') this.validateGit(args);
    else if (PACKAGE_MANAGERS.has(executable) || executable === 'npx') this.validatePackageManager(executable, args);
    else this.validateGenericTool(executable, args);

    return { executable, args };
  }

  private validateNode(args: string[]): void {
    for (const arg of args) {
      if (!arg.startsWith('-')) continue;
      const flag = flagName(arg);
      if (NODE_BLOCKED_FLAGS.has(flag) || /^-[epr]/.test(flag)) {
        throw blocked(
          `A opção "${flag}" do Node não é permitida: ela permite executar código arbitrário ou carregar módulos fora do fluxo seguro. Execute um arquivo do workspace (ex.: node scripts/arquivo.js).`,
        );
      }
    }
  }

  private validateGit(args: string[]): void {
    if (args.length === 1 && ['--version', '-v', '--help', '-h'].includes(args[0])) return;

    for (const arg of args) {
      const flag = flagName(arg);
      if (arg === '-C' || arg.startsWith('-C') || arg === '-c' || /^-c./.test(arg)) {
        throw blocked('As opções globais -C e -c do git são bloqueadas (podem apontar para fora do workspace ou executar configuração arbitrária).');
      }
      if (GIT_BLOCKED_FLAGS.some((prefix) => flag === prefix || flag.startsWith(`${prefix}=`))) {
        throw blocked(`A opção "${flag}" do git é bloqueada por segurança.`);
      }
    }

    const subcommand = args.find((arg) => !arg.startsWith('-'));
    if (!subcommand) {
      throw blocked('Informe um subcomando git somente leitura (status, diff, log, show, rev-parse, ls-files, blame).');
    }
    const lower = subcommand.toLowerCase();
    if (!GIT_READONLY_SUBCOMMANDS.has(lower)) {
      throw new AppError(
        'COMMAND_BLOCKED',
        `O subcomando git "${subcommand}" não é permitido. O terminal aceita apenas operações git somente leitura: ${[...GIT_READONLY_SUBCOMMANDS].join(', ')}.`,
      );
    }
  }

  private validatePackageManager(executable: string, args: string[]): void {
    if (args.length === 0) {
      if (executable === 'npx') return; // npx sem argumentos apenas mostra ajuda.
      return; // npm/yarn/pnpm sem argumentos instalam dependências no workspace.
    }
    if (args.length === 1 && ['--version', '-v', '--help', '-h'].includes(args[0])) return;

    for (const arg of args) {
      const flag = flagName(arg);
      if (PREFIX_BLOCKED_FLAGS.some((blockedFlag) => flag === blockedFlag || (blockedFlag.startsWith('--') && flag.startsWith(`${blockedFlag}=`)))) {
        throw blocked(`A opção "${flag}" é bloqueada para impedir instalação global ou escrita fora do workspace.`);
      }
    }
    if (executable === 'npx') return;

    const subcommand = args.find((arg) => !arg.startsWith('-'))?.toLowerCase();
    if (!subcommand) {
      throw blocked(`Informe um subcomando suportado para ${executable}.`);
    }
    if (!PACKAGE_MANAGER_SUBCOMMANDS.has(subcommand)) {
      throw new AppError(
        'COMMAND_BLOCKED',
        `O subcomando "${subcommand}" de ${executable} não é permitido. Subcomandos aceitos: ${[...PACKAGE_MANAGER_SUBCOMMANDS].join(', ')}.`,
      );
    }
  }

  private validateGenericTool(executable: string, args: string[]): void {
    for (const arg of args) {
      if (!arg.startsWith('-')) continue;
      const flag = flagName(arg);
      if (flag.startsWith('--inspect')) throw blocked(`A opção "${flag}" não é permitida.`);
    }
    // tsc, vitest, jest, eslint e prettier: argumentos de caminho já foram
    // validados por assertSafeArgument (sem absolutos e sem "..").
    void executable;
  }
}

/** Caracteres que o cmd.exe interpreta e que não podem aparecer em args de wrappers .cmd/.bat. */
export function assertCmdWrapperSafe(args: string[]): void {
  for (const arg of args) {
    if (/[%!^"&|<>()\r\n\0]/.test(arg)) {
      throw blocked('O argumento contém caracteres interpretados pelo cmd.exe e não pode ser usado com este executável no Windows.');
    }
  }
}
