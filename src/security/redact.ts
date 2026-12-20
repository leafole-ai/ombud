/**
 * Remove segredos conhecidos de textos que possam ir para logs, mensagens de
 * erro ou para a interface. É uma camada de defesa adicional: o código não
 * deve registrar chaves deliberadamente.
 */
export function redactSecrets(input: string, secrets: Array<string | undefined> = []): string {
  let output = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  output = output.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  output = output.replace(/\b(sk|pk|rk|or)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  output = output.replace(/\b(api[_-]?key|authorization|token|secret|password)\s*[:=]\s*["']?[^\s"',}]+/gi, '$1=[REDACTED]');
  return output;
}

/** Remove userinfo (usuário:senha) de URLs antes de exibir ou registrar. */
export function redactUrl(input: string): string {
  try {
    const url = new URL(input);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    return url.toString();
  } catch {
    return input.replace(/\/\/[^/@\s]+@/g, '//[REDACTED]@');
  }
}

/** Resume um segredo para exibição sem revelar seu conteúdo. */
export function describeSecret(secret: string | undefined): string | undefined {
  if (!secret) return undefined;
  return `[segredo de ${secret.length} caracteres]`;
}
