export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRelativeTime(iso: string): string {
  const elapsed = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return '';
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 45) return 'agora';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `há ${days} d`;
  return formatDateTime(iso);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(1)} ${units[unitIndex]}`;
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, Math.floor((maxChars - 1) / 2));
  return `${text.slice(0, keep)}…${text.slice(-keep)}`;
}

const TOOL_ACTION_LABELS: Record<string, string> = {
  list: 'Listar arquivos',
  read: 'Ler arquivo',
  write: 'Escrever arquivo',
  edit: 'Editar arquivo',
  search: 'Pesquisar',
  execute: 'Executar comando',
  output: 'Ler saída',
  inspect: 'Inspecionar projeto',
};

export function toolActionLabel(actionOrName: string): string {
  if (TOOL_ACTION_LABELS[actionOrName]) return TOOL_ACTION_LABELS[actionOrName];
  const short = actionOrName.split('.')[1] ?? actionOrName;
  return TOOL_ACTION_LABELS[short] ?? actionOrName;
}

export function actionForToolName(name: string): string {
  switch (name) {
    case 'filesystem.list':
      return 'list';
    case 'filesystem.read':
      return 'read';
    case 'filesystem.write':
      return 'write';
    case 'filesystem.edit':
      return 'edit';
    case 'filesystem.search':
      return 'search';
    case 'terminal.execute':
      return 'execute';
    case 'terminal.output':
      return 'output';
    case 'project.inspect':
      return 'inspect';
    default:
      return 'execute';
  }
}

export function parseMaybeJson(value: string | null | undefined): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Extrai um título legível de um resultado de ferramenta para exibição. */
export function describeToolTitle(execution: {
  toolName: string;
  arguments: string;
  result?: string | null;
}): string {
  const parsedArgs = parseMaybeJson(execution.arguments);
  const args =
    parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)
      ? (parsedArgs as Record<string, unknown>)
      : {};
  const pathValue = typeof args.path === 'string' ? args.path : undefined;
  const command = typeof args.command === 'string' ? args.command : undefined;
  const query = typeof args.query === 'string' ? args.query : undefined;

  switch (execution.toolName) {
    case 'filesystem.list':
      return pathValue ? `Listando ${pathValue}` : 'Listando arquivos';
    case 'filesystem.read':
      return pathValue ? `Lendo ${pathValue}` : 'Lendo arquivo';
    case 'filesystem.write':
      return pathValue ? `Escrevendo ${pathValue}` : 'Escrevendo arquivo';
    case 'filesystem.edit':
      return pathValue ? `Editando ${pathValue}` : 'Editando arquivo';
    case 'filesystem.search':
      return query ? `Pesquisando "${truncateMiddle(query, 36)}"` : 'Pesquisando no projeto';
    case 'terminal.execute':
      return command ? `Executando: ${truncateMiddle(command, 64)}` : 'Executando comando';
    case 'terminal.output':
      return 'Lendo saída do comando';
    case 'project.inspect':
      return 'Inspecionando estrutura do projeto';
    default:
      return execution.toolName;
  }
}

export function fileLabelOf(workspaceName: string | undefined, relativePath: string): string {
  const base = workspaceName ? `${workspaceName} / ` : '';
  return `${base}${relativePath}`;
}

export function greetingForHour(date = new Date()): string {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return 'Bom dia';
  if (hour >= 12 && hour < 18) return 'Boa tarde';
  return 'Boa noite';
}
