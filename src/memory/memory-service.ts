import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface MemoryTopic {
  topic: string;
  fileName: string;
  path: string;
  size: number;
  updatedAt: string;
  summary: string;
}

export interface MemorySearchMatch {
  topic: string;
  line: number;
  preview: string;
}

/** Diretório de escrita da memória (novo padrão Ombud). */
function memoryDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.ombud', 'memory');
}

/**
 * Diretório efetivo de leitura: `.ombud/memory` se existir; caso contrário o
 * legado `.diamind/memory` (instalações Diamind), sem misturar os dois.
 */
async function effectiveMemoryDir(workspaceRoot: string): Promise<string> {
  const current = memoryDir(workspaceRoot);
  try {
    if ((await fs.stat(current)).isDirectory()) return current;
  } catch {
    // verifica o legado
  }
  const legacy = path.join(workspaceRoot, '.diamind', 'memory');
  try {
    if ((await fs.stat(legacy)).isDirectory()) return legacy;
  } catch {
    // usa o novo (será criado ao gravar)
  }
  return current;
}

/** Normaliza um tópico para nome de arquivo seguro (sem travessia). */
export function slugifyTopic(topic: string): string {
  const slug = topic
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug ? slug.slice(0, 60) : 'geral';
}

function normalizeForDedupe(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

async function readTopicFile(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

function summarize(content: string): string {
  for (const rawLine of content.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/^#+\s*/, '').trim();
    if (line) return line.length > 140 ? `${line.slice(0, 139)}…` : line;
  }
  return '';
}

export async function listMemoryTopics(workspaceRoot: string): Promise<MemoryTopic[]> {
  const dir = await effectiveMemoryDir(workspaceRoot);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const topics: MemoryTopic[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(dir, entry.name);
    try {
      const stat = await fs.stat(file);
      const content = await readTopicFile(file);
      topics.push({
        topic: entry.name.replace(/\.md$/, ''),
        fileName: entry.name,
        path: file,
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
        summary: content ? summarize(content) : '',
      });
    } catch {
      // ignora arquivos inacessíveis
    }
  }
  return topics;
}

export async function readMemoryTopic(workspaceRoot: string, topic: string): Promise<string | null> {
  const file = path.join(await effectiveMemoryDir(workspaceRoot), `${slugifyTopic(topic)}.md`);
  return readTopicFile(file);
}

export async function searchMemory(workspaceRoot: string, query: string, maxResults = 30): Promise<MemorySearchMatch[]> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: MemorySearchMatch[] = [];
  for (const topic of await listMemoryTopics(workspaceRoot)) {
    const content = await readTopicFile(topic.path);
    if (!content) continue;
    const lines = content.split(/\r\n|\r|\n/);
    for (let index = 0; index < lines.length; index++) {
      if (lines[index].toLowerCase().includes(needle)) {
        matches.push({ topic: topic.topic, line: index + 1, preview: lines[index].trim().slice(0, 240) });
        if (matches.length >= maxResults) return matches;
      }
    }
  }
  return matches;
}

/**
 * Registra uma informação durável na memória do projeto (`.ombud/memory/`).
 * Deduplica por conteúdo normalizado dentro do tópico. Se ainda só existir
 * memória legada (`.diamind/memory/`), o tópico é copiado para o novo
 * diretório antes de anexar (migração não destrutiva; o legado permanece).
 * Retorna `added: false` quando a informação já estava presente.
 */
export async function rememberInProject(
  workspaceRoot: string,
  input: { topic: string; content: string; source?: string },
): Promise<{ topic: string; path: string; added: boolean }> {
  const topic = slugifyTopic(input.topic);
  const dir = memoryDir(workspaceRoot);
  const file = path.join(dir, `${topic}.md`);
  let existing = await readTopicFile(file);
  if (existing === null) {
    // Antes de criar o diretório novo: a leitura efetiva pode cair no legado.
    const legacyContent = await readMemoryTopic(workspaceRoot, topic);
    if (legacyContent) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, legacyContent, 'utf8');
      existing = legacyContent;
    }
  }
  await fs.mkdir(dir, { recursive: true });
  existing = existing ?? '';
  const normalizedNew = normalizeForDedupe(input.content);
  if (normalizedNew && normalizeForDedupe(existing).includes(normalizedNew)) {
    return { topic, path: file, added: false };
  }
  const date = new Date().toISOString().slice(0, 10);
  const source = input.source?.trim() ? ` (${input.source.trim().slice(0, 80)})` : '';
  const heading = existing.trim() ? '' : `# Memória: ${topic}\n\n`;
  const entry = `${heading}## ${date}${source}\n\n${input.content.trim()}\n`;
  const separator = existing.trim() ? '\n' : '';
  await fs.appendFile(file, `${separator}${entry}`, 'utf8');
  return { topic, path: file, added: true };
}

export async function clearMemory(workspaceRoot: string, topic?: string): Promise<string[]> {
  const dir = await effectiveMemoryDir(workspaceRoot);
  const removed: string[] = [];
  if (topic) {
    const file = path.join(dir, `${slugifyTopic(topic)}.md`);
    await fs.rm(file, { force: true });
    removed.push(path.basename(file));
    return removed;
  }
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      await fs.rm(path.join(dir, entry.name), { force: true });
      removed.push(entry.name);
    }
  }
  return removed.sort();
}

/** Texto curto de índice para o prompt de sistema (tópicos + resumo de uma linha). */
export async function memoryIndexText(workspaceRoot: string, maxChars = 2_000): Promise<string> {
  const topics = await listMemoryTopics(workspaceRoot);
  if (topics.length === 0) return '';
  const lines = topics.map((topic) => `- ${topic.topic}: ${topic.summary || '(sem resumo)'}`);
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… [índice de memória truncado]` : text;
}

export function memoryId(): string {
  return crypto.randomUUID();
}
