import type { ProviderMessage } from '../../providers/types/index.js';

export function estimateMessageChars(message: ProviderMessage): number {
  const toolCalls = message.toolCalls ? JSON.stringify(message.toolCalls).length + 40 * message.toolCalls.length : 0;
  return message.content.length + toolCalls + 32;
}

/**
 * Monta o contexto enviado ao provedor:
 *  - inclui o prompt de sistema (sempre novo, nunca persistido);
 *  - mantém as mensagens mais recentes dentro do orçamento de caracteres;
 *  - começa sempre em uma mensagem de usuário, evitando respostas de
 *    ferramenta órfãs (que violariam o protocolo de tool calling);
 *  - garante que a mensagem mais recente (a solicitação atual) nunca seja
 *    descartada.
 */
export function buildContextMessages(
  systemPrompt: string,
  history: ProviderMessage[],
  maxChars: number,
): ProviderMessage[] {
  const budget = Math.max(1_000, maxChars - systemPrompt.length);
  const kept: ProviderMessage[] = [];
  let used = 0;

  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    const cost = estimateMessageChars(message);
    if (kept.length > 0 && used + cost > budget) break;
    kept.unshift(message);
    used += cost;
  }

  let start = history.length - kept.length;
  // Preserva mensagens de sistema no início do recorte (ex.: resumo de
  // compactação), mas garante que o histórico útil comece em um turno de usuário.
  const leadingSystem: ProviderMessage[] = [];
  while (start < history.length && history[start].role === 'system') {
    leadingSystem.push(history[start]);
    start += 1;
  }
  while (start < history.length && history[start].role !== 'user') start += 1;
  if (start >= history.length) {
    const lastUser = [...history].reverse().find((message) => message.role === 'user');
    return lastUser
      ? [{ role: 'system', content: systemPrompt }, ...leadingSystem, lastUser]
      : [{ role: 'system', content: systemPrompt }, ...leadingSystem];
  }

  return [{ role: 'system', content: systemPrompt }, ...leadingSystem, ...history.slice(start)];
}
