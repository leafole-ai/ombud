import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadProjectConfig } from '../projects/project-config.js';

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
  scope: 'project' | 'global';
}

export interface LoadedSkill extends SkillSummary {
  instructions: string;
}

interface ParsedSkill extends SkillSummary {
  body: string;
}

function defaultHomeDir(): string {
  return process.env.OMBUD_HOME?.trim() || process.env.DIAMIND_HOME?.trim() || os.homedir();
}

async function firstExistingDir(candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    try {
      if ((await fs.stat(candidate)).isDirectory()) return candidate;
    } catch {
      // próximo candidato
    }
  }
  return candidates[0];
}

function projectSkillsDir(workspaceRoot: string): string[] {
  return [path.join(workspaceRoot, '.ombud', 'skills'), path.join(workspaceRoot, '.diamind', 'skills')];
}

function globalSkillsDir(homeDir: string): string[] {
  return [path.join(homeDir, '.ombud', 'skills'), path.join(homeDir, '.diamind', 'skills')];
}

function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return { meta: {}, body: content };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (item) meta[item[1].toLowerCase()] = item[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: match[2] ?? '' };
}

function firstHeadingOrLine(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/^#+\s*/, '').trim();
    if (line) return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  }
  return '';
}

async function readSkillDir(dir: string, scope: 'project' | 'global'): Promise<ParsedSkill[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: ParsedSkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'SKILL.md');
    let content: string;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 200_000) continue;
      content = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const { meta, body } = parseFrontmatter(content);
    const name = meta.name || entry.name;
    const description = meta.description || firstHeadingOrLine(body) || entry.name;
    skills.push({ name, description, path: file, scope, body: body.trim() });
  }
  return skills;
}

/**
 * Descobre skills do projeto (`.ombud/skills/<nome>/SKILL.md`, precedência;
 * legado `.diamind/skills/` como fallback integral) e globais
 * (`~/.ombud/skills/`, legado `~/.diamind/skills/`). Retorna apenas
 * metadados: o corpo é carregado sob demanda com `loadSkill`.
 */
export async function discoverSkills(workspaceRoot: string, homeDir: string = defaultHomeDir()): Promise<SkillSummary[]> {
  const project = await readSkillDir(await firstExistingDir(projectSkillsDir(workspaceRoot)), 'project');
  const global = await readSkillDir(await firstExistingDir(globalSkillsDir(homeDir)), 'global');
  const byName = new Map<string, SkillSummary>();
  for (const skill of global) byName.set(skill.name, skill);
  for (const skill of project) byName.set(skill.name, skill);
  let skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const projectConfig = await loadProjectConfig(workspaceRoot).catch(() => null);
  const enabled = projectConfig?.config.skills;
  if (enabled && enabled.length > 0) {
    const allowedNames = new Set(enabled.map((name) => name.toLowerCase()));
    skills = skills.filter((skill) => allowedNames.has(skill.name.toLowerCase()));
  }
  return skills;
}

export async function loadSkill(workspaceRoot: string, name: string, homeDir: string = defaultHomeDir()): Promise<LoadedSkill | null> {
  const parsed: ParsedSkill[] = [
    ...(await readSkillDir(await firstExistingDir(projectSkillsDir(workspaceRoot)), 'project')),
    ...(await readSkillDir(await firstExistingDir(globalSkillsDir(homeDir)), 'global')),
  ];
  const found = parsed.find((skill) => skill.name === name) ?? parsed.find((skill) => skill.name.toLowerCase() === name.trim().toLowerCase());
  if (!found) return null;
  const projectConfig = await loadProjectConfig(workspaceRoot).catch(() => null);
  const enabled = projectConfig?.config.skills;
  if (enabled && enabled.length > 0 && !enabled.some((skillName) => skillName.toLowerCase() === found.name.toLowerCase())) {
    return null;
  }
  return { name: found.name, description: found.description, path: found.path, scope: found.scope, instructions: found.body };
}

export function skillsSummaryText(skills: SkillSummary[]): string {
  if (skills.length === 0) return '';
  return skills.map((skill) => `- ${skill.name}: ${skill.description} [${skill.scope}]`).join('\n');
}
