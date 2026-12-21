import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadProjectConfig } from '../projects/project-config.js';
import type { AgentMode } from '../tools/types.js';

export interface AgentDefinition {
  name: string;
  description: string;
  instructions: string;
  /** Padrões permitidos (ex.: `filesystem.*`); null = todas as ferramentas registradas. */
  allowedTools: string[] | null;
  mode: AgentMode;
  providerId?: string;
  modelId?: string;
  maxIterations?: number;
  source: 'builtin' | 'global' | 'project';
}

export const BUILTIN_AGENTS: AgentDefinition[] = [
  {
    name: 'explore',
    description: 'Investiga projetos, localiza arquivos e implementações sem modificar nada.',
    instructions:
      'Você é o agente Explore do Ombud, especializado em investigação. Analise a estrutura do projeto, localize arquivos e símbolos relevantes, identifique dependências e explique o que encontrou com referências a caminhos. Você opera em modo somente leitura: nunca tente modificar arquivos ou executar comandos com efeitos colaterais. Conclua com um resumo objetivo das descobertas.',
    allowedTools: [
      'project.inspect',
      'filesystem.list',
      'filesystem.read',
      'filesystem.search',
      'terminal.output',
      'memory.search',
      'skill.load',
    ],
    mode: 'plan',
    maxIterations: 8,
    source: 'builtin',
  },
  {
    name: 'reviewer',
    description: 'Revisa código em busca de bugs, riscos de segurança e problemas de arquitetura.',
    instructions:
      'Você é o agente Reviewer do Ombud, especializado em revisão de código. Analise as alterações e o contexto ao redor, identifique bugs, problemas de segurança, vazamentos de segredos, condições de corrida, erros de tratamento e problemas de arquitetura. Priorize achados por severidade e cite arquivo e trecho. Não modifique arquivos: apenas reporte.',
    allowedTools: [
      'project.inspect',
      'filesystem.list',
      'filesystem.read',
      'filesystem.search',
      'terminal.output',
      'memory.search',
      'skill.load',
      'lsp.*',
    ],
    mode: 'plan',
    maxIterations: 10,
    source: 'builtin',
  },
  {
    name: 'builder',
    description: 'Implementa funcionalidades, cria e modifica arquivos e valida o resultado.',
    instructions:
      'Você é o agente Builder do Ombud, especializado em implementação. Siga o plano ou a tarefa recebida, reuse padrões existentes do projeto, implemente com edições precisas e valide com os comandos do projeto. Reporte arquivos alterados e resultados reais de testes/comandos.',
    allowedTools: null,
    mode: 'build',
    source: 'builtin',
  },
];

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

interface FrontmatterParse {
  meta: Record<string, string | string[]>;
  body: string;
}

function parseAgentFile(content: string): FrontmatterParse {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return { meta: {}, body: content };
  const meta: Record<string, string | string[]> = {};
  let currentKey: string | null = null;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(rawLine);
    if (item && currentKey) {
      const existing = meta[currentKey];
      const list = Array.isArray(existing) ? existing : existing ? [existing] : [];
      list.push(item[1].trim().replace(/^["']|["']$/g, ''));
      meta[currentKey] = list;
      continue;
    }
    const field = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!field) continue;
    const key = field[1].toLowerCase();
    const value = field[2].trim();
    currentKey = key;
    if (value.startsWith('[') && value.endsWith(']')) {
      meta[key] = value
        .slice(1, -1)
        .split(',')
        .map((part) => part.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else if (value) {
      meta[key] = value.replace(/^["']|["']$/g, '');
    } else {
      meta[key] = [];
    }
  }
  return { meta, body: match[2] ?? '' };
}

function asStringList(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter(Boolean);
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim().replace(/^\[|\]$/g, ''))
      .filter(Boolean);
  }
  return [];
}

async function loadAgentsFromDir(dir: string, source: 'global' | 'project', warnings: string[]): Promise<AgentDefinition[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const agents: AgentDefinition[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(dir, entry.name);
    let content: string;
    try {
      const stat = await fs.stat(file);
      if (stat.size > 100_000) {
        warnings.push(`${file}: arquivo grande demais, ignorado`);
        continue;
      }
      content = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const { meta, body } = parseAgentFile(content);
    const fallbackName = entry.name.replace(/\.md$/, '');
    const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : fallbackName;
    const instructions = body.trim();
    if (!instructions) {
      warnings.push(`${file}: sem instruções no corpo do arquivo, ignorado`);
      continue;
    }
    const modeRaw = typeof meta.mode === 'string' ? meta.mode.trim().toLowerCase() : '';
    const mode: AgentMode = modeRaw === 'plan' || modeRaw === 'build' ? modeRaw : 'build';
    if (modeRaw && modeRaw !== 'plan' && modeRaw !== 'build') {
      warnings.push(`${file}: mode inválido "${modeRaw}", usando build`);
    }
    const toolsList = asStringList(meta.tools);
    const maxIterationsRaw = typeof meta.maxiterations === 'string' ? Number.parseInt(meta.maxiterations, 10) : Number.NaN;
    agents.push({
      name,
      description: typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim() : fallbackName,
      instructions,
      allowedTools: toolsList.length > 0 ? toolsList : null,
      mode,
      providerId: typeof meta.provider === 'string' && meta.provider.trim() ? meta.provider.trim() : undefined,
      modelId: typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim() : undefined,
      maxIterations: Number.isInteger(maxIterationsRaw) && maxIterationsRaw >= 1 && maxIterationsRaw <= 100 ? maxIterationsRaw : undefined,
      source,
    });
  }
  return agents;
}

/**
 * Agentes disponíveis para um workspace: built-ins, depois globais
 * (`~/.ombud/agents/*.md`; legado `~/.diamind/agents/` como fallback integral)
 * e do projeto (`.ombud/agents/*.md`; legado `.diamind/agents/`), com
 * precedência crescente (projeto sobrescreve mesmo nome).
 */
export async function loadAgentDefinitions(
  workspaceRoot: string,
  homeDir: string = defaultHomeDir(),
): Promise<{ agents: AgentDefinition[]; warnings: string[] }> {
  const warnings: string[] = [];
  const globalDir = await firstExistingDir([path.join(homeDir, '.ombud', 'agents'), path.join(homeDir, '.diamind', 'agents')]);
  const projectDir = await firstExistingDir([path.join(workspaceRoot, '.ombud', 'agents'), path.join(workspaceRoot, '.diamind', 'agents')]);
  const global = await loadAgentsFromDir(globalDir, 'global', warnings);
  const project = await loadAgentsFromDir(projectDir, 'project', warnings);
  const byName = new Map<string, AgentDefinition>();
  for (const agent of BUILTIN_AGENTS) byName.set(agent.name, agent);
  for (const agent of global) byName.set(agent.name, agent);
  for (const agent of project) byName.set(agent.name, agent);
  let agents = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const projectConfig = await loadProjectConfig(workspaceRoot).catch(() => null);
  const enabled = projectConfig?.config.agents;
  if (enabled && enabled.length > 0) {
    const allowedNames = new Set(enabled.map((name) => name.toLowerCase()));
    agents = agents.filter((agent) => allowedNames.has(agent.name.toLowerCase()));
  }
  return { agents, warnings };
}

export function findAgent(definitions: AgentDefinition[], name: string): AgentDefinition | undefined {
  const normalized = name.trim().toLowerCase();
  return definitions.find((agent) => agent.name.toLowerCase() === normalized);
}

/** Expande padrões (`filesystem.*`) contra os nomes reais de ferramentas. */
export function expandAllowedTools(patterns: string[] | null, allToolNames: string[]): Set<string> {
  if (patterns === null) return new Set(allToolNames);
  const allowed = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1);
      for (const name of allToolNames) if (name.startsWith(prefix)) allowed.add(name);
    } else if (allToolNames.includes(pattern)) {
      allowed.add(pattern);
    }
  }
  return allowed;
}
