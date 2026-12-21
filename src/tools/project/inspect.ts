import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { IGNORED_DIRECTORY_NAMES } from '../../security/workspace.js';
import { truncateText } from '../../shared/types.js';
import type { ToolDefinition } from '../types.js';

const schema = z.object({});

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.cs': 'C#',
  '.c': 'C',
  '.h': 'C/C++',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.hpp': 'C++',
  '.html': 'HTML',
  '.css': 'CSS',
  '.scss': 'CSS',
  '.less': 'CSS',
  '.json': 'JSON',
  '.md': 'Markdown',
  '.yml': 'YAML',
  '.yaml': 'YAML',
  '.sh': 'Shell',
  '.sql': 'SQL',
  '.vue': 'Vue',
  '.svelte': 'Svelte',
  '.swift': 'Swift',
  '.dart': 'Dart',
  '.xml': 'XML',
  '.toml': 'TOML',
};

const MAX_FILES = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readPackageJson(root: string): Promise<Record<string, unknown> | null> {
  const file = path.join(root, 'package.json');
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size > 500_000) return null;
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringRecordKeys(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

function stringScripts(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const scripts: Record<string, string> = {};
  for (const [key, script] of Object.entries(value)) {
    if (Object.keys(scripts).length >= 30) break;
    if (typeof script === 'string') scripts[key] = truncateText(script, 300, '…');
  }
  return scripts;
}

export const projectInspectTool: ToolDefinition<typeof schema> = {
  name: 'project.inspect',
  description:
    'Analyzes the workspace structure and detects technologies, package manager, package.json scripts, dependencies, lockfiles and common tooling. Read-only. Use it before planning changes in an unfamiliar project.',
  action: 'inspect',
  schema,
  timeoutMs: 20_000,
  summarize: () => 'Inspecionando estrutura do projeto',
  async execute(_args, ctx) {
    const root = ctx.fs.root;
    const rootDirents = await fsp.readdir(root, { withFileTypes: true });
    const rootEntries = rootDirents
      .filter((entry) => entry.name !== '.diamind' && entry.name !== '.ombud')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 60)
      .map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other',
      }));

    const extensionCounts = new Map<string, number>();
    let projectFiles = 0;
    let scanTruncated = false;

    async function scan(dir: string, depth: number): Promise<void> {
      if (projectFiles >= MAX_FILES) {
        scanTruncated = true;
        return;
      }
      let dirents;
      try {
        dirents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of dirents) {
        if (projectFiles >= MAX_FILES) {
          scanTruncated = true;
          return;
        }
        if (entry.name === '.diamind' || entry.name === '.ombud' || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
          if (depth < 6) await scan(path.join(dir, entry.name), depth + 1);
        } else if (entry.isFile()) {
          projectFiles += 1;
          const ext = path.extname(entry.name).toLowerCase();
          if (ext) extensionCounts.set(ext, (extensionCounts.get(ext) ?? 0) + 1);
        }
      }
    }
    await scan(root, 0);

    const languageCounts = new Map<string, number>();
    const extensions: Array<{ extension: string; files: number; language: string }> = [];
    for (const [extension, files] of [...extensionCounts.entries()].sort((a, b) => b[1] - a[1])) {
      const language = LANGUAGE_BY_EXTENSION[extension];
      extensions.push({ extension, files, language: language ?? 'Other' });
      if (language) languageCounts.set(language, (languageCounts.get(language) ?? 0) + files);
    }
    const languages = [...languageCounts.entries()]
      .map(([name, files]) => ({ name, files }))
      .sort((a, b) => b.files - a.files)
      .slice(0, 10);

    const pkg = await readPackageJson(root);
    const dependencies = stringRecordKeys(pkg?.dependencies);
    const devDependencies = stringRecordKeys(pkg?.devDependencies);
    const scripts = stringScripts(pkg?.scripts);
    const allDeps = new Set([...dependencies, ...devDependencies]);

    const indicators = {
      hasPackageJson: pkg !== null,
      hasTsConfig: await exists(path.join(root, 'tsconfig.json')),
      hasGit: await exists(path.join(root, '.git')),
      hasDockerfile: await exists(path.join(root, 'Dockerfile')),
      hasReadme: (await exists(path.join(root, 'README.md'))) || (await exists(path.join(root, 'readme.md'))),
      hasEnvExample: (await exists(path.join(root, '.env.example'))) || (await exists(path.join(root, '.env.sample'))),
      hasPythonProject:
        (await exists(path.join(root, 'pyproject.toml'))) ||
        (await exists(path.join(root, 'requirements.txt'))) ||
        (await exists(path.join(root, 'setup.py'))),
    };

    let packageManager: string | null = null;
    if (await exists(path.join(root, 'pnpm-lock.yaml'))) packageManager = 'pnpm';
    else if (await exists(path.join(root, 'yarn.lock'))) packageManager = 'yarn';
    else if ((await exists(path.join(root, 'bun.lockb'))) || (await exists(path.join(root, 'bun.lock')))) packageManager = 'bun';
    else if (await exists(path.join(root, 'package-lock.json'))) packageManager = 'npm';
    else if (pkg) packageManager = 'npm';

    const stack = new Set<string>();
    if (pkg) stack.add('Node.js');
    if (indicators.hasTsConfig || allDeps.has('typescript') || extensionCounts.has('.ts') || extensionCounts.has('.tsx')) stack.add('TypeScript');
    if (allDeps.has('next')) stack.add('Next.js');
    if (allDeps.has('react')) stack.add('React');
    if (allDeps.has('vue')) stack.add('Vue');
    if (allDeps.has('svelte')) stack.add('Svelte');
    if (allDeps.has('express')) stack.add('Express');
    if (allDeps.has('fastify')) stack.add('Fastify');
    if (allDeps.has('@nestjs/core')) stack.add('NestJS');
    if (allDeps.has('vite')) stack.add('Vite');
    if (allDeps.has('vitest')) stack.add('Vitest');
    if (allDeps.has('jest')) stack.add('Jest');
    if (allDeps.has('prisma') || allDeps.has('@prisma/client')) stack.add('Prisma');
    if (allDeps.has('drizzle-orm')) stack.add('Drizzle ORM');
    if (allDeps.has('tailwindcss')) stack.add('Tailwind CSS');
    if (languageCounts.has('Python') || indicators.hasPythonProject) stack.add('Python');
    if (languageCounts.has('Go')) stack.add('Go');
    if (languageCounts.has('Rust')) stack.add('Rust');
    if (stack.size === 0 && languages.length > 0) stack.add(languages[0].name);

    const pm = packageManager ?? 'npm';
    const suggestedCommands: Array<{ command: string; purpose: string }> = [];
    if (pkg) {
      if (typeof scripts.test === 'string' && !/no test specified/i.test(scripts.test)) {
        suggestedCommands.push({ command: `${pm} test`, purpose: 'Executar a suíte de testes do projeto' });
      }
      if (typeof scripts.build === 'string') suggestedCommands.push({ command: `${pm} run build`, purpose: 'Compilar/gerar artefatos do projeto' });
      if (typeof scripts.typecheck === 'string') suggestedCommands.push({ command: `${pm} run typecheck`, purpose: 'Verificar tipos' });
      if (typeof scripts.lint === 'string') suggestedCommands.push({ command: `${pm} run lint`, purpose: 'Executar lint' });
      if (typeof scripts.dev === 'string') suggestedCommands.push({ command: `${pm} run dev`, purpose: 'Iniciar servidor de desenvolvimento (processo longo)' });
    } else if (indicators.hasTsConfig) {
      suggestedCommands.push({ command: 'npx tsc --noEmit', purpose: 'Verificar tipos com TypeScript' });
    }

    return {
      workspace: ctx.workspaceName,
      rootEntries,
      projectFiles,
      scanTruncated,
      languages,
      extensions: extensions.slice(0, 12),
      packageManager,
      packageJson: pkg
        ? {
            name: typeof pkg.name === 'string' ? pkg.name : null,
            version: typeof pkg.version === 'string' ? pkg.version : null,
            type: typeof pkg.type === 'string' ? pkg.type : null,
            scripts,
            dependencies,
            devDependencies,
          }
        : null,
      indicators,
      stack: [...stack],
      suggestedCommands,
      ...(suggestedCommands.length > 0
        ? { note: 'Comandos sugeridos são heurísticos e só funcionam se as ferramentas/dependências estiverem disponíveis no ambiente do terminal.' }
        : {}),
    };
  },
};
