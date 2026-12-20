import type { ServerResponse } from 'node:http';

export interface SseChannel {
  send(event: { type: string } & Record<string, unknown>): void;
  end(): void;
  isOpen(): boolean;
}

const KEEPALIVE_MS = 15_000;

/**
 * Canal SSE com keepalive. Eventos terminais não fecham o canal
 * automaticamente; o chamador decide quando encerrar.
 */
export function openSseChannel(res: ServerResponse): SseChannel {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.socket?.setNoDelay(true);

  let open = true;
  const keepalive = setInterval(() => {
    if (!open || res.writableEnded || res.destroyed) return;
    try {
      res.write(': keepalive\n\n');
    } catch {
      // ignore
    }
  }, KEEPALIVE_MS);
  keepalive.unref?.();

  res.on('close', () => {
    open = false;
    clearInterval(keepalive);
  });

  return {
    send(event) {
      if (!open || res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        open = false;
      }
    },
    end() {
      if (!open) return;
      open = false;
      clearInterval(keepalive);
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    },
    isOpen() {
      return open && !res.writableEnded && !res.destroyed;
    },
  };
}
