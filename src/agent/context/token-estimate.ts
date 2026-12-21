/**
 * Estimativa conservadora de tokens sem tokenizer do provedor.
 * Uso real do provedor (quando disponível) deve ser preferido para calibração;
 * esta estimativa superestima levemente (chars/3.2 + overhead) para disparar
 * a compactação antes do limite real do modelo.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const codePoints = [...text].length;
  return Math.max(1, Math.ceil(codePoints / 3.2));
}

export function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTokens(JSON.stringify(value) ?? '');
  } catch {
    return estimateTokens(String(value));
  }
}
