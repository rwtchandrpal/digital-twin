/**
 * Rollup merge (architecture §6.3 write path [revised 28 Nov], DECISIONS 28 Nov P5 (b), (l)).
 *
 * Contract (apps/server/src/rollup.ts):
 *   mergeRollup(prev: RollupRow | null, row: TelemetryRow, bucketMs) → RollupRow   (pure)
 *   class RollupAccumulator(bucketMs) { add(row); rows(): RollupRow[] }          (seed path)
 * Row objects use the DB column names, so `SELECT *` rows compare directly.
 *
 * Expected values:
 *  - avg' = (avg·n + x)/(n + 1); min/max; n + 1 (§6.3). Model columns use n_model and skip NULLs.
 *  - Hand case: rows hs_fo 80, 90 (model 78, 88) then a late row hs_fo 100 (model NULL) →
 *    n 3, n_model 2, hs_fo_avg 90, hs_fo_min 80, hs_fo_max 100, hs_model_avg 83, hs_model_max 88.
 *  - Equivalence: the telemetry rows of a 2-sim-h ×60 run with chaos late on, merged in memory
 *    (in seq order) vs per frame through the live DB path → identical telemetry_15m rows
 *    (integers exact, REAL to 1e-9, since merge order may differ for late rows).
 */
import { describe, expect, it } from 'vitest';
import { mergeRollup, RollupAccumulator, type TelemetryRow } from '../../src/rollup.js';
import { makeServer, tickN, nn } from './support.js';

const BUCKET_MS = 15 * 60_000;

function row(ts: number, seq: number, hsFo: number, hsModel: number | null): TelemetryRow {
  return {
    asset_id: 'TX-01',
    ts,
    device_id: 'edge-1',
    seq,
    ambient_c: 18,
    load_pu: 0.6,
    top_oil_c: 55,
    hotspot_fo_c: hsFo,
    fan_cmd: 1,
    pd_max_pc: 20,
    pd_rate_pps: 5,
    hotspot_model_c: hsModel,
    top_oil_model_c: hsModel === null ? null : 54,
    residual_k: hsModel === null ? null : hsFo - hsModel,
    ageing_v: hsModel === null ? null : 0.1,
    lol_h: hsModel === null ? null : 1000 + seq,
    quality: hsModel === null ? 4 : 0,
    arrival: hsModel === null ? 'late' : 'in_order',
    ingested_wall: 0,
  };
}

describe('mergeRollup (§6.3 [revised 28 Nov])', () => {
  it('measured columns over n, model columns over n_model, NULLs skipped', () => {
    const t = 1_800_000_000_000 - (1_800_000_000_000 % BUCKET_MS);
    let r = mergeRollup(null, row(t + 60_000, 1, 80, 78), BUCKET_MS);
    r = mergeRollup(r, row(t + 120_000, 2, 90, 88), BUCKET_MS);
    r = mergeRollup(r, row(t + 90_000, 3, 100, null), BUCKET_MS);
    expect(r.bucket_ts).toBe(t);
    expect(r.n).toBe(3);
    expect(r.n_model).toBe(2);
    expect(r.hs_fo_avg).toBeCloseTo(90, 12);
    expect(r.hs_fo_min).toBe(80);
    expect(r.hs_fo_max).toBe(100);
    expect(r.hs_model_avg).toBeCloseTo(83, 12);
    expect(r.hs_model_max).toBe(88);
    expect(r.residual_max).toBe(2);
    expect(r.lol_h_end).toBe(1002);
  });
});

describe('seed rollup equivalence (DECISIONS 28 Nov P5 (l))', () => {
  it('in-memory accumulator == live per-frame DB merge, including late rows', () => {
    const { srv, wall } = makeServer();
    try {
      srv.sim.configureChaos({ enabled: true, lateRate: 0.2, reorderRate: 0.1, dupRate: 0.1 });
      tickN(srv, wall, 120);
      srv.sim.drain();
      srv.commit();
      expect(srv.stats().late).toBeGreaterThan(0);

      const live = srv.db.prepare('SELECT * FROM telemetry_15m ORDER BY bucket_ts').all() as Record<
        string,
        unknown
      >[];
      const raw = srv.db.prepare('SELECT * FROM telemetry ORDER BY seq').all() as TelemetryRow[];
      const acc = new RollupAccumulator(BUCKET_MS);
      for (const r of raw) acc.add(r);
      const mem = acc.rows() as unknown as Record<string, unknown>[];

      expect(mem.length).toBe(live.length);
      for (let i = 0; i < live.length; i++) {
        const l = nn(live[i]);
        const m = nn(mem[i]);
        expect(Object.keys(m).sort()).toEqual(Object.keys(l).sort());
        for (const k of Object.keys(l)) {
          const lv = l[k];
          const mv = m[k];
          if (typeof lv === 'number' && !Number.isInteger(lv))
            expect(mv as number).toBeCloseTo(lv, 9);
          else expect(mv).toEqual(lv);
        }
      }
    } finally {
      srv.close();
    }
  });
});
