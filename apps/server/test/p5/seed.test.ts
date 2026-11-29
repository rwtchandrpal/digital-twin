/**
 * P5 seed (architecture §3.2 [revised 28 Nov], DECISIONS 28 Nov P5 (a), (d), (f)–(i), (k)) and
 * full-stream idempotency (§6.3 write path, §7.1 principle 2).
 *
 * Expected values (t0 = Mon 30 Nov 2026 00:00 IST, on a 15-min boundary):
 *  - Edge frames through ingest + core: 41,760 (29 d × 1,440 at 60 s) + 1,380 + 3,600 = 46,740.
 *  - Seed watermark W_edge = 41,760 (last seq of the rollup-only tier), W_dga = 0 (§3.2).
 *  - Raw edge rows 1,380 + 3,600 = 4,980; DGA rows 720 (30 d × 24); HI snapshots on the 15-min
 *    grid t0 − 30 d + k·15 min, k = 1…2,880 → 2,880 (plus any band/restricted-change snapshots).
 *  - Rollups (§3.2 [revised 28 Nov], DECISIONS (k)): frames are stamped at step end, so the seed
 *    covers (t0 − 30 d, t0] and the count depends on t0 mod 15 min (2,880 when t0 is on minute
 *    14/29/44/59, else 2,881; the first bucket is usually partial too). Asserted as invariants,
 *    for t0 on a quarter-hour and on minute 14: (a) buckets contiguous, no gaps; (b) Σ n =
 *    46,740 = frames through the core; (c) the t0 frame is in the open (last) bucket.
 *    First live frame: ts = t0 + 60 s, seq = last seed seq (46,740) + 1, no PK collision at t0.
 *  - Incidents at site-local clock times (§3.2 [revised]): OVERLOAD day −21 local 18:00–21:00,
 *    PD_ACTIVITY day −12 local 02:00–08:00, for any t0 (two t0s at different times of day).
 *  - Day −21: THERM.HS transitions inside the incident window, reaching severity 'alarm'
 *    (120 °C rung, §4.8), then RTN (§3.2 incident 1 "raises info/warning/alarm, then clears").
 *  - Day −12: a PD.LEVEL warning raise (§3.2 incident 2; ρ ≈ 4 ≥ 2 for 30 min, §4.5).
 *  - PD baseline learned and set at t0 − 23 d (§4.5 [revised]): median of 1-h means of a
 *    log-normal with median 20 pC, σ 0.4 → mean 20·e^(0.4²/2) = 21.67 pC; asserted ±10 %.
 *  - HI snapshots before t0 − 23 d: restricted, PD factor score null ("no data"). At t0: not
 *    restricted, band 'Very Good' (§4.7 boot value 95.8, ≥ 85).
 *  - No COMMS.STALE instance in seeded history (no checkStale during the seed, (g)).
 *  - At t0: no RTN_UNACK left; every seed ack is an alarm_events row with actor 'seed' at t0,
 *    acked_by 'seed'; no 'operator' rows; no instance ACTIVE (reported if any) ((i)).
 *  - SSE ring empty after the seed ((d)).
 *  - Full replay of the seeded stream (both tiers): telemetry / DGA / rollup / HI / alarm row
 *    counts unchanged, telemetry_15m checksum unchanged, duplicates += number of frames,
 *    accepted and late unchanged, core.apply never called.
 */
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import type { Frame } from '@twin/domain';
import type { TwinServer } from '../../src/app.js';
import { seedIncidentWindows } from '../../src/seed.js';
import { config, MS_PER_DAY, MS_PER_HOUR, MS_PER_MIN, report, sha256 } from '../support.js';
import { BOOT_WALL_MS, count, makeServer, nn, tickN, type WallClock } from './support.js';

const cfg = config();
const OFFSET_MS = cfg.assumptions.site.utcOffsetMin * MS_PER_MIN;
const localHour = (ts: number): number =>
  ((((ts + OFFSET_MS) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_HOUR;
const localDay = (ts: number): number => Math.floor((ts + OFFSET_MS) / MS_PER_DAY);

let srv: TwinServer;
let t0: number;
beforeAll(() => {
  ({ srv } = makeServer({ seed: true, captureSeedFrames: true }));
  t0 = srv.t0Ms;
  report(
    `P5 seed: seed_ms ${srv.seed.seedMs.toFixed(1)}; frames edge ${srv.seed.edgeFrames} dga ${srv.seed.dgaFrames}`,
  );
});
afterAll(() => srv.close());

describe('t0 (§3.1 [revised 28 Nov])', () => {
  it('boot wall time floored to the whole minute', () => {
    const { srv: s } = makeServer({ t0Ms: BOOT_WALL_MS + 42_123 });
    try {
      expect(s.t0Ms).toBe(BOOT_WALL_MS);
      expect(s.sim.clock.nowMs).toBe(BOOT_WALL_MS);
    } finally {
      s.close();
    }
    expect(t0).toBe(BOOT_WALL_MS);
    expect(srv.sim.clock.nowMs).toBe(t0);
  });
});

describe('seeded incidents at site-local times (§3.2 [revised 28 Nov])', () => {
  // Tue 1 Dec 2026 09:13 IST and 22:47 IST.
  const t0s = [Date.UTC(2026, 11, 1, 3, 43), Date.UTC(2026, 11, 1, 17, 17)];
  it.each(t0s)('t0 %i: overload day −21 local 18:00–21:00, PD day −12 local 02:00–08:00', (t) => {
    const w = seedIncidentWindows(cfg, t);
    const ov = nn(w.find((x) => x.type === 'OVERLOAD'));
    const pd = nn(w.find((x) => x.type === 'PD_ACTIVITY'));
    expect(localDay(ov.startMs)).toBe(localDay(t) - 21);
    expect(localHour(ov.startMs)).toBe(18);
    expect(localHour(ov.endMs)).toBe(21);
    expect(localDay(pd.startMs)).toBe(localDay(t) - 12);
    expect(localHour(pd.startMs)).toBe(2);
    expect(localHour(pd.endMs)).toBe(8);
  });

  it('scenario_events holds the two seed incidents at those times', () => {
    const rows = srv.db
      .prepare(
        "SELECT type, ts_start, ts_end FROM scenario_events WHERE source = 'seed' ORDER BY ts_start",
      )
      .all() as { type: string; ts_start: number; ts_end: number }[];
    expect(rows.map((r) => r.type)).toEqual(['OVERLOAD', 'PD_ACTIVITY']);
    expect(
      rows.map((r) => [
        localDay(r.ts_start) - localDay(t0),
        localHour(r.ts_start),
        localHour(r.ts_end),
      ]),
    ).toEqual([
      [-21, 18, 21],
      [-12, 2, 8],
    ]);
  });
});

const BUCKET_MS = 15 * MS_PER_MIN;

describe.each([
  ['on a quarter-hour', 0],
  ['on minute 14', 14],
])(
  'seed rollups and the t0 boundary, t0 %s (§3.2 [revised 28 Nov], DECISIONS (k))',
  (_l, offMin) => {
    let s: TwinServer;
    let w: WallClock;
    let t: number;
    beforeAll(() => {
      ({ srv: s, wall: w } = makeServer({ seed: true, t0Ms: BOOT_WALL_MS + offMin * MS_PER_MIN }));
      t = s.t0Ms;
    });
    afterAll(() => s.close());

    it('(a) contiguous buckets, (b) Σ n = frames through the core, (c) t0 frame in the open bucket', () => {
      const rows = s.db
        .prepare('SELECT bucket_ts AS b, n FROM telemetry_15m ORDER BY bucket_ts')
        .all() as { b: number; n: number }[];
      const first = nn(rows[0]);
      const last = nn(rows.at(-1));
      // (a)
      rows.forEach((r, i) => expect(r.b).toBe(first.b + i * BUCKET_MS));
      expect(first.b).toBe(Math.floor((t - 30 * MS_PER_DAY + MS_PER_MIN) / BUCKET_MS) * BUCKET_MS);
      // (b)
      expect(rows.reduce((a, r) => a + r.n, 0)).toBe(46_740);
      expect(s.seed.edgeFrames).toBe(46_740);
      // (c)
      expect(last.b).toBeLessThanOrEqual(t);
      expect(t).toBeLessThan(last.b + BUCKET_MS);
      // The last seed hour is at 1-s frames, all kept raw: the open bucket's n = its raw rows,
      // including the frame stamped exactly t0 (quarter-hour t0: n = 1; minute 14: 14·60 + 1 = 841).
      expect(last.n).toBe(
        count(s, 'SELECT count(*) FROM telemetry WHERE ts >= ? AND ts <= ?', last.b, t),
      );
      expect(last.n).toBe(offMin * 60 + 1);
      report(
        `P5 seed rollups, t0 ${_l}: ${rows.length} buckets, first n ${first.n}, last n ${last.n}`,
      );
    });

    it('first live frame: ts = t0 + 60 s, seq = last seed seq + 1, no collision at t0', () => {
      const lastSeedSeq = count(s, "SELECT max(seq) FROM telemetry WHERE device_id = 'edge-1'");
      expect(lastSeedSeq).toBe(46_740);
      expect(count(s, 'SELECT count(*) FROM telemetry WHERE ts = ?', t)).toBe(1);
      const before = s.stats();
      tickN(s, w, 1);
      const live = s.db
        .prepare("SELECT ts, seq FROM telemetry WHERE device_id = 'edge-1' AND ts > ? ORDER BY ts")
        .all(t) as { ts: number; seq: number }[];
      expect(live[0]).toEqual({ ts: t + MS_PER_MIN, seq: lastSeedSeq + 1 });
      expect(count(s, 'SELECT count(*) FROM telemetry WHERE ts = ?', t)).toBe(1);
      const after = s.stats();
      expect(after.duplicates).toBe(before.duplicates);
      expect(after.late).toBe(before.late);
      expect(after.accepted).toBeGreaterThan(before.accepted);
    });
  },
);

describe('seed budget note (functional half of test/perf/seed-perf, DECISIONS 29 Nov P8 f)', () => {
  it('a reason is logged exactly when seed_ms is over seed.budgetMs, and it names the budget', () => {
    expect(srv.seed.budgetNote !== null).toBe(srv.seed.seedMs > cfg.seed.budgetMs);
    if (srv.seed.budgetNote !== null) {
      expect(srv.seed.budgetNote).toMatch(/budget/i);
      expect(srv.seed.budgetNote).toContain(`${cfg.seed.budgetMs} ms`);
    }
  });
});

describe('seed row counts (§3.2 [revised 28 Nov])', () => {
  it('frames, watermark, raw rows, DGA, rollups, HI snapshots', () => {
    expect(srv.seed.edgeFrames).toBe(46_740);
    expect(srv.seed.dgaFrames).toBe(720);
    expect(srv.seed.watermark).toEqual({ 'edge-1': 41_760, 'dga-1': 0 });
    expect(count(srv, "SELECT seq FROM ingest_watermark WHERE device_id = 'edge-1'")).toBe(41_760);
    expect(count(srv, "SELECT seq FROM ingest_watermark WHERE device_id = 'dga-1'")).toBe(0);
    expect(count(srv, 'SELECT count(*) FROM telemetry')).toBe(4_980);
    expect(
      count(srv, 'SELECT count(*) FROM telemetry WHERE ts > ? AND ts <= ?', t0 - MS_PER_HOUR, t0),
    ).toBe(3_600);
    expect(count(srv, 'SELECT min(ts) FROM telemetry')).toBe(t0 - 24 * MS_PER_HOUR + MS_PER_MIN);
    expect(count(srv, 'SELECT count(*) FROM dga_samples')).toBe(720);
    expect(
      count(
        srv,
        'SELECT count(*) FROM health_snapshots WHERE (ts - ?) % ? = 0 AND ts > ? AND ts <= ?',
        t0,
        15 * MS_PER_MIN,
        t0 - 30 * MS_PER_DAY,
        t0,
      ),
    ).toBe(2_880);
  });

  it('the seed does not fill the SSE ring', () => {
    expect(srv.sse.bufferedCount).toBe(0);
  });
});

describe('seeded alarm history', () => {
  const transitions = (rule: string, from: number, to: number) =>
    srv.db
      .prepare(
        `SELECT e.ts, e.from_state, e.to_state, e.severity, e.actor FROM alarm_events e
         JOIN alarms a ON a.id = e.alarm_id WHERE a.rule_id = ? AND e.ts >= ? AND e.ts <= ? ORDER BY e.id`,
      )
      .all(rule, from, to) as {
      ts: number;
      from_state: string | null;
      to_state: string;
      severity: string;
      actor: string;
    }[];

  it('day −21: THERM.HS raised inside the overload window, reaches alarm, then returns to normal', () => {
    const ov = nn(seedIncidentWindows(cfg, t0).find((x) => x.type === 'OVERLOAD'));
    const evs = transitions('THERM.HS', ov.startMs, ov.endMs + 6 * MS_PER_HOUR);
    report(`P5 seed day −21 THERM.HS: ${evs.map((e) => `${e.to_state}/${e.severity}`).join(', ')}`);
    expect(evs.some((e) => e.from_state === 'NORMAL' && e.to_state === 'ACTIVE_UNACK')).toBe(true);
    expect(evs.map((e) => e.severity)).toContain('alarm');
    expect(evs.some((e) => e.to_state === 'RTN_UNACK')).toBe(true);
  });

  it('day −12: PD.LEVEL warning raised during the PD burst', () => {
    const pd = nn(seedIncidentWindows(cfg, t0).find((x) => x.type === 'PD_ACTIVITY'));
    const evs = transitions('PD.LEVEL', pd.startMs, pd.endMs + 2 * MS_PER_HOUR);
    expect(evs.some((e) => e.from_state === 'NORMAL' && e.severity === 'warning')).toBe(true);
  });

  it('PD baseline learned inside the seed ≈ 21.67 pC (±10 %)', () => {
    const b = srv.core.pdBaselinePc;
    expect(b).not.toBeNull();
    expect(nn(b)).toBeGreaterThan(21.67 * 0.9);
    expect(nn(b)).toBeLessThan(21.67 * 1.1);
  });

  it('no COMMS.STALE in seeded history', () => {
    expect(count(srv, "SELECT count(*) FROM alarms WHERE rule_id LIKE 'COMMS.STALE%'")).toBe(0);
  });

  it('seed acks: nothing RTN_UNACK at t0, acks by actor seed at t0, nothing ACTIVE', () => {
    const active = srv.db
      .prepare(
        "SELECT rule_id, state, severity FROM alarms WHERE state IN ('ACTIVE_UNACK', 'ACTIVE_ACK')",
      )
      .all();
    report(`P5 seed: alarms ACTIVE at t0: ${JSON.stringify(active)}`);
    expect(active).toEqual([]);
    expect(count(srv, "SELECT count(*) FROM alarms WHERE state = 'RTN_UNACK'")).toBe(0);
    const seedAcks = srv.db
      .prepare(
        "SELECT e.ts, e.to_state, a.acked_by, a.acked_at FROM alarm_events e JOIN alarms a ON a.id = e.alarm_id WHERE e.actor = 'seed'",
      )
      .all() as { ts: number; to_state: string; acked_by: string; acked_at: number }[];
    expect(seedAcks.length).toBeGreaterThanOrEqual(2); // at least THERM.HS (day −21) and PD.LEVEL (day −12)
    for (const a of seedAcks) {
      expect(a.ts).toBe(t0);
      expect(a.to_state).toBe('NORMAL');
      expect(a.acked_by).toBe('seed');
      expect(a.acked_at).toBe(t0);
    }
    expect(count(srv, "SELECT count(*) FROM alarm_events WHERE actor = 'operator'")).toBe(0);
  });
});

describe('seeded health index (§4.5, §4.7 [revised 28 Nov])', () => {
  it('restricted with PD "no data" before t0 − 23 d; Very Good and unrestricted at t0', () => {
    const early = srv.db
      .prepare('SELECT restricted, factors_json FROM health_snapshots WHERE ts < ? ORDER BY ts')
      .all(t0 - 23 * MS_PER_DAY) as { restricted: number; factors_json: string }[];
    expect(early.length).toBeGreaterThan(600);
    for (const s of early) {
      expect(s.restricted).toBe(1);
      const pd = (JSON.parse(s.factors_json) as { factor: string; score: number | null }[]).find(
        (f) => f.factor === 'pd',
      );
      expect(pd?.score).toBeNull();
    }
    const last = srv.db
      .prepare('SELECT ts, hi, band, restricted FROM health_snapshots ORDER BY ts DESC LIMIT 1')
      .get() as { ts: number; hi: number; band: string; restricted: number };
    report(`P5 seed: HI at t0 ${last.hi} ${last.band}`);
    expect(last.ts).toBe(t0);
    expect(last.restricted).toBe(0);
    expect(last.band).toBe('Very Good');
    expect(last.hi).toBeGreaterThanOrEqual(85);
  });
});

describe('idempotency: replay the full seeded stream (§6.3, §7.1)', () => {
  it('counts and rollup checksum unchanged, duplicates = frames, nothing applied', () => {
    const frames = srv.seed.frames as Frame[];
    expect(frames.length).toBe(46_740 + 720);
    const tables = [
      'telemetry',
      'telemetry_15m',
      'dga_samples',
      'health_snapshots',
      'alarms',
      'alarm_events',
    ];
    const counts = (): number[] => tables.map((t) => count(srv, `SELECT count(*) FROM ${t}`));
    const checksum = (): string =>
      sha256(
        (srv.db.prepare('SELECT * FROM telemetry_15m ORDER BY bucket_ts').all() as object[]).map(
          (r) => JSON.stringify(r),
        ),
      );
    const before = { counts: counts(), sum: checksum(), stats: srv.stats() };
    const spy = vi.spyOn(srv.core, 'apply');

    for (const f of frames) srv.ingest.receive(f);
    srv.commit();

    expect(counts()).toEqual(before.counts);
    expect(checksum()).toBe(before.sum);
    const st = srv.stats();
    expect(st.duplicates - before.stats.duplicates).toBe(frames.length);
    expect(st.accepted).toBe(before.stats.accepted);
    expect(st.late).toBe(before.stats.late);
    expect(st.rejected).toBe(before.stats.rejected);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
