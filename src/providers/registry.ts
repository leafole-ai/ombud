import { AppError } from '../shared/errors.js';
import type { ProviderAdapter } from './types/index.js';

/**
 * Registro de adaptadores de provedor. Novos protocolos podem ser adicionados
 * com `register()` sem alterar o núcleo do agente.
 */
export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  register(id: string, adapter: ProviderAdapter): void {
    const key = id.trim().toLowerCase();
    if (!key) throw new Error('ID de adaptador inválido.');
    this.adapters.set(key, adapter);
  }

  has(id: string): boolean {
    return this.adapters.has(id.trim().toLowerCase());
  }

  get(id: string): ProviderAdapter {
    const adapter = this.adapters.get(id.trim().toLowerCase());
    if (!adapter) {
      throw new AppError(
        'PROVIDER_ADAPTER_UNKNOWN',
        `Adaptador de provedor desconhecido: "${id}". Adaptadores disponíveis: ${this.list().join(', ') || 'nenhum'}.`,
      );
    }
    return adapter;
  }

  list(): string[] {
    return [...this.adapters.keys()];
  }
}
