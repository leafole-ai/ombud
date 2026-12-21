import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type InstructionScope = 'global' | 'project' | 'local';

export interface InstructionSource {
  path: string;
  scope: InstructionScope;
}

export interface InstructionBundle {
  text: string;
  sources: InstructionSource[];
}

/** Ordem dentro de cada diretório: AGENTS.md, DIAMIND.md (legado), OMBUD.md (maior precedência por último). */
const FILE_NAMES = ['AGENTS.md', 'DIAMIND.md', 'OMBUD.md'] as const;
const MAX_PER_FILE_CHARS = 6_000;
const MAX_TOTAL_CHARS = 24_000;

export function defaultHomeDir(): string {
  return process.env.OMBUD_HOME?.trim() || process.env.DIAMIND_HOME?.trim() || os.homedir();
}

async function fileExists(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/** Diretório global efetivo: `~/.ombud` se tiver arquivos, senão o legado `~/.diamind`. */
async function globalInstructionsDir(homeDir: string): Promise<string> {
  for (const dirName of ['.ombud', '.diamind'] as const) {
    const dir = path.join(homeDir, dirName);
    for (const name of FILE_NAMES) {
      if (await fileExists(path.join(dir, name))) return dir;
    }
  }
  return path.join(homeDir, '.ombud');
}

async function readInstructionFile(absolutePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const content = await fs.readFile(absolutePath, 'utf8');
    const trimmed = content.trim();
    if (!trimmed) return null;
    return trimmed.length > MAX_PER_FILE_CHARS ? `${trimmed.slice(0, MAX_PER_FILE_CHARS)}\n… [instruções truncadas]` : trimmed;
  } catch {
    return null;
  }
}

async function collectFromDir(dir: string, scope: InstructionScope, sections: string[], sources: InstructionSource[], budget: { remaining: number }): Promise<void> {
  for (const name of FILE_NAMES) {
    if (budget.remaining <= 0) return;
    const absolute = path.join(dir, name);
    const content = await readInstructionFile(absolute);
    if (!content) continue;
    const section = `## [${scope}] ${absolute}\n${content.slice(0, Math.max(0, budget.remaining))}`;
    sections.push(section);
    sources.push({ path: absolute, scope });
    budget.remaining -= section.length;
  }
}

/**
 * Instruções persistentes de escopo amplo: globais do usuário
 * (`~/.ombud/AGENTS.md|DIAMIND.md|OMBUD.md`, com fallback legado para
 * `~/.diamind/`) e do projeto (raiz do workspace). Ordem de precedência
 * crescente: global → projeto. Arquivos de subdiretórios são carregados sob
 * demanda pelas ferramentas via `loadScopedInstructions` (escopo local).
 */
export async function loadInstructionBundle(workspaceRoot: string, homeDir: string = defaultHomeDir()): Promise<InstructionBundle> {
  const sections: string[] = [];
  const sources: InstructionSource[] = [];
  const budget = { remaining: MAX_TOTAL_CHARS };
  await collectFromDir(await globalInstructionsDir(homeDir), 'global', sections, sources, budget);
  await collectFromDir(workspaceRoot, 'project', sections, sources, budget);
  return { text: sections.join('\n\n'), sources };
}

/**
 * Instruções locais de subdiretórios (abaixo da raiz) até `relativeDir`
 * (posix, relativo ao workspace). Usadas pelas ferramentas ao acessar
 * arquivos daquele escopo. A raiz é responsabilidade do bundle principal.
 */
export async function loadScopedInstructions(workspaceRoot: string, relativeDir: string): Promise<InstructionBundle> {
  const sections: string[] = [];
  const sources: InstructionSource[] = [];
  const budget = { remaining: MAX_TOTAL_CHARS };
  const normalized = relativeDir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
  const segments = normalized.split('/').filter((segment) => segment && segment !== '.');
  if (segments.some((segment) => segment === '..')) return { text: '', sources: [] };

  let current = workspaceRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    await collectFromDir(current, 'local', sections, sources, budget);
    if (budget.remaining <= 0) break;
  }
  return { text: sections.join('\n\n'), sources };
}

export function formatInstructionBundle(bundle: InstructionBundle, heading: string): string {
  if (!bundle.text.trim()) return '';
  return `${heading}\n\n${bundle.text}`;
}
