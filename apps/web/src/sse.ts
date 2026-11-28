/**
 * SSE client controller (architecture §6.5 [revised 28 Nov]; DECISIONS 28 Nov P6 AI choices).
 *
 *  - start()/stop() are idempotent, so a React StrictMode mount → unmount → mount leaves exactly
 *    one connection (the effect calls start, its cleanup calls stop).
 *  - Reconnects are manual: on `error` or watchdog expiry the stream is closed and reopened after
 *    a backoff (1 s, 2 s, 5 s, then 5 s) with `?since=<last event id>`, which the server treats
 *    like Last-Event-ID. The native auto-retry is not used, so the URL always carries the id.
 *  - Watchdog: no message for `watchdogMs` (5 s) → reconnecting. Heartbeat comments never reach
 *    EventSource handlers, so this relies on the 1 Hz ticks, which the server sends while paused too.
 */
import type { ConnState } from './types.js';

export interface EventSourceLike {
  onopen: ((e: Event) => void) | null;
  onerror: ((e: Event) => void) | null;
  addEventListener(type: string, fn: (e: MessageEvent) => void): void;
  close(): void;
}

export interface SseOptions {
  readonly url: string;
  readonly factory: (url: string) => EventSourceLike;
  readonly events: readonly string[];
  readonly onEvent: (type: string, data: unknown, id: string | null) => void;
  readonly onState: (s: ConnState) => void;
  readonly watchdogMs?: number;
  readonly backoffMs?: readonly number[];
}

export interface SseController {
  start(): void;
  stop(): void;
  /** Close and reopen now with `?since=<last id>` (e.g. returning from playback). */
  reconnect(): void;
  lastId(): string | null;
}

const DEFAULT_WATCHDOG_MS = 5000;
const DEFAULT_BACKOFF_MS = [1000, 2000, 5000] as const;

export function createSseController(o: SseOptions): SseController {
  const watchdogMs = o.watchdogMs ?? DEFAULT_WATCHDOG_MS;
  const backoff = o.backoffMs ?? DEFAULT_BACKOFF_MS;
  let es: EventSourceLike | null = null;
  let running = false;
  let lastId: string | null = null;
  let attempt = 0;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = (): void => {
    if (watchdog !== null) clearTimeout(watchdog);
    if (retry !== null) clearTimeout(retry);
    watchdog = null;
    retry = null;
  };

  const armWatchdog = (): void => {
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      watchdog = null;
      fail();
    }, watchdogMs);
  };

  const closeStream = (): void => {
    if (es === null) return;
    es.onopen = null;
    es.onerror = null;
    es.close();
    es = null;
  };

  const fail = (): void => {
    if (!running) return;
    closeStream();
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = null;
    o.onState('reconnecting');
    if (retry !== null) return;
    const wait = backoff[Math.min(attempt, backoff.length - 1)] ?? DEFAULT_WATCHDOG_MS;
    attempt++;
    retry = setTimeout(() => {
      retry = null;
      open();
    }, wait);
  };

  const open = (): void => {
    const url = lastId === null ? o.url : `${o.url}?since=${encodeURIComponent(lastId)}`;
    const s = o.factory(url);
    es = s;
    s.onopen = () => {
      if (es !== s) return;
      attempt = 0;
      o.onState('live');
      armWatchdog();
    };
    s.onerror = () => {
      if (es === s) fail();
    };
    for (const type of o.events)
      s.addEventListener(type, (e: MessageEvent) => {
        if (es !== s) return;
        armWatchdog();
        const id = e.lastEventId === '' ? null : e.lastEventId;
        if (id !== null) lastId = id;
        let data: unknown;
        try {
          data = JSON.parse(String(e.data));
        } catch {
          data = null;
        }
        o.onEvent(type, data, id);
      });
    armWatchdog();
  };

  return {
    start() {
      if (running) return;
      running = true;
      attempt = 0;
      o.onState('connecting');
      open();
    },
    stop() {
      running = false;
      clearTimers();
      closeStream();
    },
    reconnect() {
      if (!running) return;
      clearTimers();
      closeStream();
      attempt = 0;
      open();
    },
    lastId: () => lastId,
  };
}
