/**
 * SSE (architecture §6.5 [revised 28 Nov], DECISIONS 28 Nov P5 (d), (j)), over a real HTTP
 * listener. Unseeded servers; ticks are driven by the test.
 *
 * Expected values:
 *  - `snapshot` first, carrying the latest ring id (not stored in the ring), then live events;
 *    ids numeric and strictly increasing; the counter starts at the boot wall time (ms), so the
 *    first id ≥ BOOT_WALL_MS ((j)).
 *  - Reconnect with Last-Event-ID = X → exactly the ring events with id > X (compared with a
 *    witness client that stayed connected), no snapshot; then live events continue.
 *  - ?since=X → identical replay.
 *  - X evicted from the 600-event ring (buffers.sseRing) → a single `resync` and no replay.
 *  - Restart: an id from an earlier process (lower boot wall time) → `resync`.
 *  - Heartbeat comment `: hb` (buffers.heartbeatS = 15 s; sent by sse.heartbeat()).
 *  - Client close → sse.clientCount back to 0.
 *  - No compression even with Accept-Encoding: gzip; Content-Type text/event-stream;
 *    Cache-Control no-cache.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { TwinServer } from '../../src/app.js';
import { config } from '../support.js';
import {
  BOOT_WALL_MS,
  listen,
  makeServer,
  settle,
  sseConnect,
  tickN,
  wallClock,
  type SseClient,
  type WallClock,
  nn,
} from './support.js';

const cfg = config();
const RING = cfg.buffers.sseRing;

let srv: TwinServer;
let wall: WallClock;

let port: number;
const clients: SseClient[] = [];

async function boot(bootWall = BOOT_WALL_MS): Promise<void> {
  ({ srv, wall } = makeServer({ wall: wallClock(bootWall) }));
  ({ port } = await listen(srv));
}
async function connect(opts: Parameters<typeof sseConnect>[1] = {}): Promise<SseClient> {
  const c = await sseConnect(port, opts);
  clients.push(c);
  return c;
}

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  srv.close();
});

const ids = (ms: { id: string | null }[]): number[] => ms.map((m) => Number(m.id));

describe('SSE stream', () => {
  it('snapshot first, then live events with increasing numeric ids from the boot wall time', async () => {
    await boot();
    const c = await connect();
    const [snap] = await c.waitFor(1);
    expect(nn(snap).event).toBe('snapshot');
    tickN(srv, wall, 2);
    const ms = await c.waitFor(3);
    const live = ms.slice(1);
    expect(live.map((m) => m.event)).toContain('tick');
    const liveIds = ids(live);
    expect(nn(liveIds[0])).toBeGreaterThanOrEqual(BOOT_WALL_MS);
    for (let i = 1; i < liveIds.length; i++)
      expect(nn(liveIds[i])).toBeGreaterThan(nn(liveIds[i - 1]));
    expect(Number(nn(snap).id)).toBeLessThan(nn(liveIds[0]));
    expect(srv.sse.bufferedCount).toBe(live.length);
  });

  it('Last-Event-ID → exactly the missed events, no snapshot; ?since= identical', async () => {
    await boot();
    const witness = await connect();
    await witness.waitFor(1);
    tickN(srv, wall, 2);
    await settle();
    const x = Number(nn(witness.messages.at(-1)).id);
    tickN(srv, wall, 3);
    await settle();
    const missed = witness.messages.filter((m) => Number(m.id) > x);
    expect(missed.length).toBeGreaterThanOrEqual(3);

    for (const opts of [{ lastEventId: String(x) }, { since: String(x) }]) {
      const c = await connect(opts);
      const got = await c.waitFor(missed.length);
      await settle();
      expect(got.map((m) => [m.id, m.event, m.data])).toEqual(
        missed.map((m) => [m.id, m.event, m.data]),
      );
      expect(got.some((m) => m.event === 'snapshot')).toBe(false);
    }
    tickN(srv, wall, 1);
    await settle();
    expect(nn(clients.at(-1)).messages.length).toBeGreaterThan(missed.length);
  });

  it(`an id evicted from the ${RING}-event ring → resync only`, async () => {
    await boot();
    const witness = await connect();
    await witness.waitFor(1);
    tickN(srv, wall, 1);
    await settle();
    const x = Number(nn(witness.messages.at(-1)).id);
    tickN(srv, wall, RING + 10);
    await settle();
    expect(srv.sse.bufferedCount).toBe(RING);
    const c = await connect({ lastEventId: String(x) });
    await c.waitFor(1);
    await settle();
    expect(c.messages.map((m) => m.event)).toEqual(['resync']);
  });

  it('restart: an id from the earlier process → resync', async () => {
    await boot(BOOT_WALL_MS);
    const old = await connect();
    await old.waitFor(1);
    tickN(srv, wall, 2);
    await settle();
    const x = Number(nn(old.messages.at(-1)).id);
    for (const c of clients.splice(0)) await c.close();
    srv.close();

    await boot(BOOT_WALL_MS + 60_000);
    tickN(srv, wall, 1);
    const c = await connect({ lastEventId: String(x) });
    await c.waitFor(1);
    await settle();
    expect(c.messages.map((m) => m.event)).toEqual(['resync']);
  });

  it('heartbeat comment ": hb"', async () => {
    await boot();
    const c = await connect();
    await c.waitFor(1);
    srv.sse.heartbeat();
    await c.waitForComment('hb');
    expect(cfg.buffers.heartbeatS).toBe(15);
  });

  it('client close → listener count back to 0', async () => {
    await boot();
    const c = await connect();
    await c.waitFor(1);
    expect(srv.sse.clientCount).toBe(1);
    await c.close();
    clients.length = 0;
    await settle();
    expect(srv.sse.clientCount).toBe(0);
  });

  it('no compression on the route; event-stream headers', async () => {
    await boot();
    const c = await connect({ headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
    await c.waitFor(1);
    expect(c.res.headers['content-encoding']).toBeUndefined();
    expect(c.res.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(c.res.headers['cache-control']).toMatch(/no-cache/);
  });
});
