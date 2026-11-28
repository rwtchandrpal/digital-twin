/**
 * SSE client controller (P6; architecture §6.5 [revised 28 Nov]; DECISIONS 28 Nov P6 AI choices)
 * against a fake EventSource and fake timers.
 *
 * Expected behaviour:
 *  - StrictMode-style start → stop → start: exactly one open connection, the first one closed,
 *    no timers left after stop.
 *  - State machine: connecting → live (on open) → reconnecting (on error) → live (reopened).
 *  - Reconnect is manual (the native retry would not carry `?since=`): close, wait the backoff
 *    (1 s, 2 s, 5 s, then 5 s), reopen with `?since=<last event id>`.
 *  - Watchdog: no message for 5 s → reconnecting (heartbeat comments never reach EventSource
 *    handlers, so this relies on the 1 Hz ticks, which the server also sends while paused).
 *  - Each named event is JSON-parsed and dispatched with its id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSseController, type EventSourceLike } from '../src/sse.js';
import type { ConnState } from '../src/types.js';

class FakeEventSource implements EventSourceLike {
  static all: FakeEventSource[] = [];
  readyState = 0;
  closed = false;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  readonly listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  emit(type: string, data: unknown, id = ''): void {
    const e = new MessageEvent(type, { data: JSON.stringify(data), lastEventId: id });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  fail(): void {
    this.readyState = 0;
    this.onerror?.(new Event('error'));
  }
}

const EVENTS = [
  'snapshot',
  'tick',
  'alarm',
  'health',
  'dga',
  'scenario',
  'action',
  'clock',
  'resync',
];

function setup() {
  const states: ConnState[] = [];
  const got: { type: string; data: unknown; id: string | null }[] = [];
  const c = createSseController({
    url: '/api/v1/stream',
    factory: (u) => new FakeEventSource(u),
    events: EVENTS,
    onEvent: (type, data, id) => got.push({ type, data, id }),
    onState: (s) => {
      if (states.at(-1) !== s) states.push(s);
    },
  });
  return { c, states, got };
}

const live = () => FakeEventSource.all.filter((e) => !e.closed);
const last = () => FakeEventSource.all.at(-1) as FakeEventSource;

beforeEach(() => {
  FakeEventSource.all = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('lifecycle (StrictMode double mount)', () => {
  it('start → stop → start leaves exactly one open connection', () => {
    const { c } = setup();
    c.start();
    c.stop();
    c.start();
    expect(FakeEventSource.all).toHaveLength(2);
    expect(FakeEventSource.all[0]?.closed).toBe(true);
    expect(live()).toHaveLength(1);
    c.stop();
    expect(live()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('start twice without stop does not open a second connection', () => {
    const { c } = setup();
    c.start();
    c.start();
    expect(FakeEventSource.all).toHaveLength(1);
    c.stop();
  });
});

describe('state machine and reconnect', () => {
  it('connecting → live → reconnecting → live, reopening with ?since=<last id>', () => {
    const { c, states, got } = setup();
    c.start();
    expect(states).toEqual(['connecting']);
    expect(last().url).toBe('/api/v1/stream');
    last().open();
    last().emit('tick', { simTs: 1 }, '1700000000123');
    expect(got).toEqual([{ type: 'tick', data: { simTs: 1 }, id: '1700000000123' }]);
    last().fail();
    expect(states).toEqual(['connecting', 'live', 'reconnecting']);
    expect(FakeEventSource.all[0]?.closed).toBe(true);
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(last().url).toBe('/api/v1/stream?since=1700000000123');
    last().open();
    expect(states).toEqual(['connecting', 'live', 'reconnecting', 'live']);
    c.stop();
  });

  it('backoff 1 s, 2 s, 5 s, 5 s on consecutive failures; reset after a good open', () => {
    const { c } = setup();
    c.start();
    const waits: number[] = [];
    for (let k = 0; k < 4; k++) {
      const n = FakeEventSource.all.length;
      last().fail();
      let waited = 0;
      while (FakeEventSource.all.length === n) {
        vi.advanceTimersByTime(100);
        waited += 100;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1000, 2000, 5000, 5000]);
    last().open();
    const n = FakeEventSource.all.length;
    last().fail();
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.all).toHaveLength(n + 1);
    c.stop();
  });

  it('manual reconnect() reopens with ?since=<last id>', () => {
    const { c } = setup();
    c.start();
    last().open();
    last().emit('alarm', { id: 3 }, '42');
    c.reconnect();
    expect(FakeEventSource.all[0]?.closed).toBe(true);
    expect(last().url).toBe('/api/v1/stream?since=42');
    c.stop();
  });

  it('resync carries no id and does not reset the last id', () => {
    const { c, got } = setup();
    c.start();
    last().open();
    last().emit('tick', {}, '10');
    last().emit('resync', {});
    expect(got.at(-1)).toEqual({ type: 'resync', data: {}, id: null });
    c.reconnect();
    expect(last().url).toBe('/api/v1/stream?since=10');
    c.stop();
  });
});

describe('watchdog', () => {
  it('no message for 5 s → reconnecting and the stream is closed', () => {
    const { c, states } = setup();
    c.start();
    last().open();
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(1000);
      last().emit('tick', {}, String(i + 1));
    }
    expect(states.at(-1)).toBe('live');
    vi.advanceTimersByTime(4999);
    expect(states.at(-1)).toBe('live');
    vi.advanceTimersByTime(1001);
    expect(states.at(-1)).toBe('reconnecting');
    expect(FakeEventSource.all[0]?.closed).toBe(true);
    c.stop();
  });
});
