/**
 * P5 ingest pipeline (architecture §6.2 validation, §6.3 write path, §7.2 classification).
 * Servers here skip the seed: lastApplied starts at 0, the watermark at 0.
 *
 * Expected values:
 *  - Reorder 1, 3, 2 within 2 s → apply order 1, 2, 3; reordered = 1; seq 1 applied with zero
 *    latency (§7.2 "contiguous release").
 *  - A duplicate held in the reorder buffer → duplicates++ (§7.2 row "Duplicate").
 *  - Late: 1…20, then 15 again with other values → stored row unchanged (PK wins), duplicates = 1.
 *  - Gap timeout 2 s wall (`buffers.reorderTimeoutWallS`), from the oldest held frame's arrival:
 *    held at +1.999 s, released at +2.001 s, gaps = 1 (§7.2, DECISIONS 28 Nov).
 *  - Unseen-but-old seq after the timeout → arrival 'late', model columns NULL, quality bit
 *    UNSCORED, rollup n + 1 with n_model unchanged, no apply, no alarm transitions (§7.2 [revised]).
 *  - Validation (§6.2): load_pu 5 > 2.0 → rejected, nothing stored; eventTs > simNow + 5 s → rejected;
 *    eventTs = simNow + 5 s → accepted; schema error → rejected.
 *  - Chaos dupRate 1.0 (P4 deferred criterion): every frame arrives twice; duplicates =
 *    chaos.stats.duplicated = frames sent; accepted = frames sent; late = 0.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QUALITY, type Frame } from '@twin/domain';
import type { TwinServer } from '../../src/app.js';
import { count, edgeFrame, edgeRun, makeServer, tickN, type WallClock, nn } from './support.js';

let srv: TwinServer;
let wall: WallClock;
afterEach(() => srv.close());

function fresh(): void {
  ({ srv, wall } = makeServer());
}

const appliedSeqs = (spy: { mock: { calls: unknown[][] } }): number[] =>
  spy.mock.calls.map((c) => (c[0] as Frame).seq);

describe('reorder buffer (§7.2 contiguous release)', () => {
  it('1, 3, 2 within 2 s → applied 1, 2, 3; reordered = 1; seq 1 with zero latency', () => {
    fresh();
    const spy = vi.spyOn(srv.core, 'apply');
    const now = srv.sim.clock.nowMs;
    const [f1, f2, f3] = edgeRun(1, 3, 3, now);
    srv.ingest.receive(f1);
    expect(appliedSeqs(spy)).toEqual([1]);
    srv.ingest.receive(f3);
    expect(appliedSeqs(spy)).toEqual([1]);
    wall.t += 500;
    srv.ingest.receive(f2);
    expect(appliedSeqs(spy)).toEqual([1, 2, 3]);
    srv.commit();
    expect(srv.stats().reordered).toBe(1);
    expect(srv.stats().gaps).toBe(0);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(3);
    expect(count(srv, "SELECT count(*) FROM telemetry WHERE arrival = 'in_order'")).toBe(3);
  });

  it('a copy of a held frame is a duplicate, applied once', () => {
    fresh();
    const spy = vi.spyOn(srv.core, 'apply');
    const [f1, f2, f3] = edgeRun(1, 3, 3, srv.sim.clock.nowMs);
    srv.ingest.receive(f1);
    srv.ingest.receive(f3);
    srv.ingest.receive(f3);
    srv.ingest.receive(f2);
    srv.commit();
    expect(appliedSeqs(spy)).toEqual([1, 2, 3]);
    expect(srv.stats().duplicates).toBe(1);
  });
});

describe('late and duplicate frames (§7.2)', () => {
  it('seq 1…20, then 15 again with different values → row unchanged, duplicates = 1', () => {
    fresh();
    const now = srv.sim.clock.nowMs;
    for (const f of edgeRun(1, 20, 20, now)) srv.ingest.receive(f);
    srv.commit();
    const before = srv.db.prepare('SELECT * FROM telemetry WHERE seq = 15').get();
    srv.ingest.receive(edgeFrame(15, now - 5 * 60_000, { hotspot_fo_c: 150, load_pu: 1.9 }));
    srv.commit();
    expect(srv.db.prepare('SELECT * FROM telemetry WHERE seq = 15').get()).toEqual(before);
    expect(srv.stats().duplicates).toBe(1);
    expect(srv.stats().late).toBe(0);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(20);
  });

  it('gap timeout 2 s wall from the oldest held arrival; unseen old seq → late, NULL model, UNSCORED, no alarms', () => {
    fresh();
    const spy = vi.spyOn(srv.core, 'apply');
    const now = srv.sim.clock.nowMs;
    const frames = edgeRun(1, 9, 9, now);
    for (const f of frames.slice(0, 5)) srv.ingest.receive(f); // 1..5
    for (const f of frames.slice(6)) srv.ingest.receive(f); // 7..9, 6 missing
    expect(appliedSeqs(spy)).toEqual([1, 2, 3, 4, 5]);

    wall.t += 1999;
    srv.ingest.flushReorderBuffers();
    expect(appliedSeqs(spy)).toEqual([1, 2, 3, 4, 5]);
    expect(srv.stats().gaps).toBe(0);

    wall.t += 2;
    srv.ingest.flushReorderBuffers();
    expect(appliedSeqs(spy)).toEqual([1, 2, 3, 4, 5, 7, 8, 9]);
    expect(srv.stats().gaps).toBe(1);
    srv.commit();

    const rollupBefore = srv.db
      .prepare('SELECT n, n_model FROM telemetry_15m ORDER BY bucket_ts')
      .all() as { n: number; n_model: number }[];
    const eventsBefore = srv.core.events.length;
    const alarmRowsBefore = count(srv, 'SELECT count(*) FROM alarm_events');

    // seq 6 finally arrives, with values that would raise alarms if applied.
    const late = edgeFrame(6, nn(frames[5]).eventTs, { hotspot_fo_c: 150, load_pu: 1.9 });
    srv.ingest.receive(late);
    srv.commit();

    expect(appliedSeqs(spy)).not.toContain(6);
    const row = srv.db.prepare('SELECT * FROM telemetry WHERE seq = 6').get() as Record<
      string,
      unknown
    >;
    expect(row.arrival).toBe('late');
    expect(row.hotspot_model_c).toBeNull();
    expect(row.top_oil_model_c).toBeNull();
    expect(row.residual_k).toBeNull();
    expect(row.ageing_v).toBeNull();
    expect(row.lol_h).toBeNull();
    expect((row.quality as number) & QUALITY.UNSCORED).toBe(QUALITY.UNSCORED);
    expect(row.hotspot_fo_c).toBe(150);
    expect(srv.stats().late).toBe(1);
    expect(srv.core.events.length).toBe(eventsBefore);
    expect(count(srv, 'SELECT count(*) FROM alarm_events')).toBe(alarmRowsBefore);

    // Rollup: measured columns merged (n + 1), model columns not (n_model unchanged).
    const rollupAfter = srv.db
      .prepare('SELECT n, n_model FROM telemetry_15m ORDER BY bucket_ts')
      .all() as { n: number; n_model: number }[];
    const sum = (rs: { n: number; n_model: number }[], k: 'n' | 'n_model'): number =>
      rs.reduce((a, r) => a + r[k], 0);
    expect(sum(rollupAfter, 'n')).toBe(sum(rollupBefore, 'n') + 1);
    expect(sum(rollupAfter, 'n_model')).toBe(sum(rollupBefore, 'n_model'));
  });
});

describe('validation (§6.2)', () => {
  it('load_pu = 5 → rejected, nothing stored', () => {
    fresh();
    srv.ingest.receive(edgeFrame(1, srv.sim.clock.nowMs, { load_pu: 5 }));
    srv.commit();
    expect(srv.stats().rejected).toBe(1);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(0);
  });

  it('eventTs > simNow + 5 s → rejected; = simNow + 5 s → accepted', () => {
    fresh();
    const now = srv.sim.clock.nowMs;
    srv.ingest.receive(edgeFrame(1, now + 5_001));
    srv.commit();
    expect(srv.stats().rejected).toBe(1);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(0);
    srv.ingest.receive(edgeFrame(1, now + 5_000));
    srv.commit();
    expect(srv.stats().rejected).toBe(1);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(1);
  });

  it('schema / type errors → rejected', () => {
    fresh();
    srv.ingest.receive({ v: 1, kind: 'edge', seq: 1 });
    srv.ingest.receive('not a frame');
    srv.ingest.receive({ ...edgeFrame(1, srv.sim.clock.nowMs), seq: 'one' });
    srv.commit();
    expect(srv.stats().rejected).toBe(3);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(0);
  });
});

describe('chaos dupRate = 1.0 (P4 deferred criterion, §5)', () => {
  it('every frame arrives twice; duplicates = frames sent', () => {
    fresh();
    srv.sim.configureChaos({ enabled: true, dupRate: 1, reorderRate: 0, lateRate: 0 });
    tickN(srv, wall, 90); // 90 edge frames + 1 DGA frame at ×60
    srv.sim.drain();
    srv.commit();
    const sent = srv.sim.chaos.stats.sent;
    expect(sent).toBe(91);
    expect(srv.sim.chaos.stats.duplicated).toBe(sent);
    expect(srv.sim.chaos.stats.delivered).toBe(2 * sent);
    const st = srv.stats();
    expect(st.duplicates).toBe(sent);
    expect(st.accepted).toBe(sent);
    expect(st.late).toBe(0);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(90);
    expect(count(srv, 'SELECT count(*) FROM dga_samples')).toBe(1);
  });
});
