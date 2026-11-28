/**
 * SSE hub (architecture §6.5 [revised 28 Nov]).
 *
 *  - Numeric, strictly increasing ids; the counter starts at the boot wall time (ms), so an id
 *    from an earlier process is always below this ring and gets `resync`.
 *  - Ring of the last `buffers.sseRing` events. Reconnect with Last-Event-ID or ?since=:
 *    id still buffered (or = the latest id) → replay the events after it, no snapshot;
 *    otherwise → `resync` only.
 *  - First connect: `snapshot` carrying the latest ring id (not stored in the ring).
 *  - No compression on this route; headers flushed at once; client removed on 'close'.
 */
import type { Request, Response } from 'express';

interface SseEvent {
  readonly id: number;
  readonly event: string;
  readonly data: string;
}

const frame = (e: { id?: number; event: string; data: string }): string =>
  `${e.id !== undefined ? `id: ${e.id}\n` : ''}event: ${e.event}\ndata: ${e.data}\n\n`;

export class SseHub {
  readonly #ringSize: number;
  readonly #ring: SseEvent[] = [];
  readonly #clients = new Set<Response>();
  #nextId: number;

  constructor(ringSize: number, firstId: number) {
    this.#ringSize = ringSize;
    this.#nextId = firstId;
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  get bufferedCount(): number {
    return this.#ring.length;
  }

  get lastId(): number {
    return this.#nextId - 1;
  }

  publish(event: string, payload: unknown): number {
    const e: SseEvent = { id: this.#nextId++, event, data: JSON.stringify(payload) };
    this.#ring.push(e);
    if (this.#ring.length > this.#ringSize) this.#ring.shift();
    const text = frame(e);
    for (const res of this.#clients) res.write(text);
    return e.id;
  }

  heartbeat(): void {
    for (const res of this.#clients) res.write(': hb\n\n');
  }

  attach(req: Request, res: Response, snapshot: () => unknown): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const header = req.get('last-event-id');
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const resume = header ?? since;
    if (resume === undefined) {
      res.write(frame({ id: this.lastId, event: 'snapshot', data: JSON.stringify(snapshot()) }));
    } else {
      const id = Number(resume);
      const idx = this.#ring.findIndex((e) => e.id === id);
      if (Number.isInteger(id) && id === this.lastId) {
        // Nothing missed.
      } else if (idx >= 0) {
        for (const e of this.#ring.slice(idx + 1)) res.write(frame(e));
      } else {
        res.write(frame({ event: 'resync', data: '{}' }));
      }
    }
    this.#clients.add(res);
    req.on('close', () => {
      this.#clients.delete(res);
    });
  }

  closeAll(): void {
    for (const res of this.#clients) res.end();
    this.#clients.clear();
  }
}
