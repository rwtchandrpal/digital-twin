/**
 * Outage at ×60 (implementation plan P5 "Outage", architecture §4.6 stale, §7.2 buffered row).
 *
 * Expected values:
 *  - Edge stale threshold at ×60 = max(3 × 60 s, (2 s + 2 s) × 60) = 240 s (§4.6): during a
 *    20 sim-min outage COMMS.STALE.edge-1 is raised (within 5 ticks of the outage start) and
 *    GET /state hi.restricted = true. Before the outage: no COMMS.STALE open, restricted false.
 *  - An OVERLOAD 1.4 pu injected with the outage makes LOAD.OVER (alarm rung 1.3 pu, on-delay
 *    5 min, §4.8) raise from buffered frames: such alarms have retrospective = 1.
 *  - After the flush: the outage window's rows are arrival = 'buffered' (≥ 19 of the 20 minutes),
 *    stats.buffered = that count, COMMS.STALE.edge-1 no longer ACTIVE, restricted false again.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TwinServer } from '../../src/app.js';
import { MS_PER_MIN } from '../support.js';
import { count, makeServer, tickN, type WallClock } from './support.js';

let srv: TwinServer;
let wall: WallClock;
beforeAll(() => {
  ({ srv, wall } = makeServer({ seed: true }));
});
afterAll(() => srv.close());

interface StateBody {
  hi: { restricted: boolean };
  activeAlarms: { ruleId: string; state: string }[];
}
const state = async (): Promise<StateBody> =>
  (await request(srv.app).get('/api/v1/state').expect(200)).body as StateBody;
const staleOpen = (s: StateBody): boolean =>
  s.activeAlarms.some((a) => a.ruleId === 'COMMS.STALE.edge-1' && a.state.startsWith('ACTIVE'));

describe('20 sim-min outage at ×60', () => {
  it('stale + restricted during, buffered + retrospective on flush, stale clears', async () => {
    tickN(srv, wall, 3);
    let s = await state();
    expect(staleOpen(s)).toBe(false);
    expect(s.hi.restricted).toBe(false);

    const outageStart = srv.sim.clock.nowMs;
    await request(srv.app)
      .post('/api/v1/sim/scenarios')
      .send({ type: 'OVERLOAD', severity: 1.4, durationMin: 120 })
      .expect((r) => expect(r.status).toBeLessThan(300));
    await request(srv.app)
      .post('/api/v1/sim/chaos')
      .send({ enabled: false, outageMin: 20 })
      .expect(200);

    tickN(srv, wall, 5);
    s = await state();
    expect(staleOpen(s)).toBe(true);
    expect(s.hi.restricted).toBe(true);

    tickN(srv, wall, 16); // past the 20-min window: the next frame after it flushes the uplink
    const outageEnd = outageStart + 20 * MS_PER_MIN;

    const buffered = count(
      srv,
      "SELECT count(*) FROM telemetry WHERE arrival = 'buffered' AND ts > ? AND ts < ?",
      outageStart,
      outageEnd,
    );
    expect(buffered).toBeGreaterThanOrEqual(19);
    expect(srv.stats().buffered).toBeGreaterThanOrEqual(buffered);

    const raisedDuring = srv.db
      .prepare('SELECT rule_id, retrospective FROM alarms WHERE raised_at > ? AND raised_at < ?')
      .all(outageStart, outageEnd) as { rule_id: string; retrospective: number }[];
    const fromFrames = raisedDuring.filter((a) => !a.rule_id.startsWith('COMMS.'));
    expect(fromFrames.map((a) => a.rule_id)).toContain('LOAD.OVER');
    for (const a of fromFrames) expect(a.retrospective).toBe(1);

    tickN(srv, wall, 1);
    s = await state();
    expect(staleOpen(s)).toBe(false);
    expect(s.hi.restricted).toBe(false);
  });
});
