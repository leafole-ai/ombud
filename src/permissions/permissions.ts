export type PermissionDecision = 'allow' | 'ask' | 'deny';

export interface PermissionRequest {
  toolName: string;
  title: string;
  argumentsPreview: string;
}

export type PermissionApprover = (request: PermissionRequest) => Promise<boolean>;

const RANK: Record<PermissionDecision, number> = { allow: 0, ask: 1, deny: 2 };

export function stricterDecision(a: PermissionDecision, b: PermissionDecision): PermissionDecision {
  return RANK[a] >= RANK[b] ? a : b;
}

export function isPermissionDecision(value: unknown): value is PermissionDecision {
  return value === 'allow' || value === 'ask' || value === 'deny';
}

function assertPattern(pattern: string): string {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 200 || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`Padrão de permissão inválido: "${pattern}"`);
  }
  return trimmed;
}

/**
 * Política de permissões por ferramenta (allow/ask/deny), com suporte a
 * curingas de prefixo (`filesystem.*`). Desconhecido = fallback (ask).
 * Esta política é uma camada adicional: nunca enfraquece as proteções
 * obrigatórias do workspace/terminal, aplicadas dentro das ferramentas.
 */
export class PermissionPolicy {
  private readonly rules = new Map<string, PermissionDecision>();

  constructor(
    rules: Record<string, PermissionDecision> = {},
    private readonly fallback: PermissionDecision = 'ask',
  ) {
    for (const [pattern, decision] of Object.entries(rules)) {
      if (!isPermissionDecision(decision)) throw new Error(`Decisão de permissão inválida para "${pattern}".`);
      this.rules.set(assertPattern(pattern), decision);
    }
  }

  get(toolName: string): PermissionDecision {
    const exact = this.rules.get(toolName);
    if (exact) return exact;
    let bestLength = -1;
    let best: PermissionDecision | undefined;
    for (const [pattern, decision] of this.rules) {
      if (!pattern.endsWith('.*')) continue;
      const prefix = pattern.slice(0, -1); // "filesystem.*": prefixo "filesystem."
      if (toolName.startsWith(prefix) && prefix.length > bestLength) {
        bestLength = prefix.length;
        best = decision;
      }
    }
    return best ?? this.fallback;
  }

  set(toolName: string, decision: PermissionDecision): void {
    if (!isPermissionDecision(decision)) throw new Error(`Decisão de permissão inválida: "${String(decision)}"`);
    this.rules.set(assertPattern(toolName), decision);
  }

  delete(toolName: string): void {
    this.rules.delete(toolName.trim());
  }

  entries(): Array<[string, PermissionDecision]> {
    return [...this.rules.entries()].sort(([a], [b]) => a.localeCompare(b));
  }

  toRecord(): Record<string, PermissionDecision> {
    return Object.fromEntries(this.entries());
  }

  clone(): PermissionPolicy {
    return new PermissionPolicy(this.toRecord(), this.fallback);
  }

  /**
   * Aplica regras de projeto somente no sentido de endurecer: uma regra de
   * projeto nunca transforma `ask`/`deny` em `allow` (proteção contra
   * repositórios não confiáveis). Retorna os padrões ignorados por afrouxarem.
   */
  applyProjectRules(projectRules: Record<string, PermissionDecision>): string[] {
    const ignored: string[] = [];
    for (const [pattern, decision] of Object.entries(projectRules)) {
      if (!isPermissionDecision(decision)) continue;
      const key = assertPattern(pattern);
      const sample = key.endsWith('.*') ? `${key.slice(0, -1)}__probe__` : key;
      const current = this.get(sample);
      const applied = stricterDecision(current, decision);
      if (applied === decision) this.rules.set(key, decision);
      else ignored.push(key);
    }
    return ignored;
  }
}

export function defaultPermissions(): PermissionPolicy {
  return new PermissionPolicy(
    {
      'filesystem.list': 'allow',
      'filesystem.read': 'allow',
      'filesystem.search': 'allow',
      'project.inspect': 'allow',
      'terminal.output': 'allow',
      'skill.load': 'allow',
      'memory.search': 'allow',
      'lsp.definition': 'allow',
      'lsp.references': 'allow',
      'lsp.symbols': 'allow',
      'lsp.diagnostics': 'allow',
      'filesystem.write': 'ask',
      'filesystem.edit': 'ask',
      'terminal.execute': 'ask',
      'memory.remember': 'ask',
    },
    'ask',
  );
}
