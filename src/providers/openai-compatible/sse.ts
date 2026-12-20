/**
 * Parser incremental de Server-Sent Events.
 * Aceita eventos separados por linha em branco, comentários (`:`) e múltiplas
 * linhas `data:`. Finaliza corretamente mesmo se o último evento não tiver
 * uma linha em branco final.
 */
export async function* parseSseStream(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];

  const consumeLine = (rawLine: string): string | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (dataLines.length === 0) return null;
      const payload = dataLines.join('\n');
      dataLines = [];
      return payload;
    }
    if (line.startsWith(':')) return null;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
    // Campos event/id/retry são ignorados: o payload JSON já descreve o evento.
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const payload = consumeLine(line);
        if (payload !== null) yield payload;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) {
        const payload = consumeLine(line);
        if (payload !== null) yield payload;
      }
    }
    if (dataLines.length > 0) yield dataLines.join('\n');
  } finally {
    reader.releaseLock();
  }
}
