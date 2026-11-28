/**
 * Store reducers (P6 checklist; architecture §6.5 [revised 28 Nov]; DECISIONS 28 Nov P6).
 *
 * Expected behaviour:
 *  - snapshot replaces the live state, the active-alarm set (state <> 'NORMAL') and the HI.
 *  - tick appends one point to the ring buffer (buffers.liveChartPoints = 3,600) and evicts the
 *    oldest beyond it.
 *  - alarm upserts by id; unack = count of ACTIVE_UNACK + RTN_UNACK; NORMAL removes the instance.
 *  - resync clears the ring, the live state, alarms and live DGA, and bumps historyEpoch so the
 *    panels refetch (a restarted server has a new t0, so stale points must not survive).
 */
import { describe, expect, it } from 'vitest';
import { initialState, reduce, type StoreData } from '../src/reducers.js';
import type { AlarmJson, StateJson, TickJson } from '../src/types.js';

const RING = 3600;

function tick(simTs: number, hs = 70): TickJson {
  return {
    simTs,
    speed: 60,
    paused: false,
    latest: { hotspot_fo_c: hs, load_pu: 0.6, fan_cmd: 1 },
    span: { hs_fo: { min: hs - 1, max: hs + 1 }, load: { min: 0.6, max: 0.6 } },
    model: { hotspot_c: hs - 0.5, top_oil_c: 55, residual_k: 0.5 },
    ageing: { v: 0.1, lol_h: 50400, lolPct: 28, dp: 500, eq24h_h: 2.4 },
    forecast: { to110Min: null, to120Min: null, to140Min: null },
    pd: { rho: 1, baselinePc: 20, mean1hPc: 20, confirmedByH2: false },
    hiLite: { hi: 95.8, band: 'Very Good', restricted: false },
  };
}

function alarm(
  id: number,
  state: AlarmJson['state'],
  severity: AlarmJson['severity'] = 'alarm',
): AlarmJson {
  return {
    id,
    ruleId: 'THERM.HS',
    state,
    severity,
    raisedAt: 1,
    ackedAt: null,
    ackedBy: null,
    clearedAt: null,
    peakValue: 121,
    lastValue: 121,
    count: 1,
    retrospective: false,
    explanation: null,
  };
}

function snapshot(simTs: number, alarms: AlarmJson[] = []): StateJson {
  const t = tick(simTs);
  return {
    simTs,
    speed: 60,
    paused: false,
    latest: t.latest,
    model: t.model,
    ageing: t.ageing as StateJson['ageing'],
    forecast: t.forecast,
    pd: t.pd,
    hi: {
      ts: simTs,
      hi: 95.8,
      band: 'Very Good',
      restricted: false,
      factors: [],
      principalFinding: null,
      findings: [],
    },
    activeAlarms: alarms,
    lastDga: null,
    scenarios: [],
    stats: {},
  };
}

const s0 = (): StoreData => initialState(RING);

describe('snapshot', () => {
  it('replaces live state, alarms and HI', () => {
    let s = reduce(s0(), { type: 'alarm', data: alarm(9, 'ACTIVE_UNACK') });
    s = reduce(s, { type: 'tick', data: tick(1000, 80) });
    s = reduce(s, {
      type: 'snapshot',
      data: snapshot(5000, [alarm(1, 'ACTIVE_ACK'), alarm(2, 'RTN_UNACK'), alarm(3, 'NORMAL')]),
    });
    expect(s.live?.simTs).toBe(5000);
    expect(Object.keys(s.alarms).map(Number).sort()).toEqual([1, 2]);
    expect(s.unack).toBe(1);
    expect(s.hi?.hi).toBe(95.8);
  });
});

describe('tick and the ring buffer', () => {
  it('appends and updates the live values', () => {
    const s = reduce(s0(), { type: 'tick', data: tick(1000, 71.5) });
    expect(s.ring).toHaveLength(1);
    expect(s.ring[0]).toMatchObject({
      t: 1000,
      hsFo: 71.5,
      hsFoMin: 70.5,
      hsFoMax: 72.5,
      load: 0.6,
    });
    expect(s.live?.latest?.hotspot_fo_c).toBe(71.5);
    expect(s.live?.hiLite?.hi).toBe(95.8);
  });
  it('evicts the oldest beyond 3,600 points', () => {
    let s = s0();
    for (let i = 0; i <= RING; i++) s = reduce(s, { type: 'tick', data: tick(i * 1000) });
    expect(s.ring).toHaveLength(RING);
    expect(s.ring[0]?.t).toBe(1000);
    expect(s.ring.at(-1)?.t).toBe(RING * 1000);
  });
  it('respects a smaller ring size', () => {
    let s = initialState(3);
    for (const t of [1, 2, 3, 4]) s = reduce(s, { type: 'tick', data: tick(t) });
    expect(s.ring.map((p) => p.t)).toEqual([2, 3, 4]);
  });
});

describe('alarm upsert and unack count', () => {
  it('adds, updates in place, removes on NORMAL', () => {
    let s = reduce(s0(), { type: 'alarm', data: alarm(7, 'ACTIVE_UNACK') });
    expect(s.unack).toBe(1);
    s = reduce(s, { type: 'alarm', data: alarm(8, 'ACTIVE_UNACK', 'warning') });
    expect(s.unack).toBe(2);
    s = reduce(s, { type: 'alarm', data: alarm(7, 'ACTIVE_ACK') });
    expect(s.unack).toBe(1);
    expect(s.alarms[7]?.state).toBe('ACTIVE_ACK');
    s = reduce(s, { type: 'alarm', data: alarm(8, 'RTN_UNACK', 'warning') });
    expect(s.unack).toBe(1);
    s = reduce(s, { type: 'alarm', data: alarm(8, 'NORMAL', 'warning') });
    expect(s.alarms[8]).toBeUndefined();
    expect(s.unack).toBe(0);
  });
});

describe('resync', () => {
  it('clears ring, live state, alarms and live DGA, and bumps historyEpoch', () => {
    let s = reduce(s0(), { type: 'snapshot', data: snapshot(1000, [alarm(1, 'ACTIVE_UNACK')]) });
    s = reduce(s, { type: 'tick', data: tick(2000) });
    const epoch = s.historyEpoch;
    s = reduce(s, { type: 'resync' });
    expect(s.ring).toEqual([]);
    expect(s.live).toBeNull();
    expect(s.alarms).toEqual({});
    expect(s.unack).toBe(0);
    expect(s.dgaLive).toEqual([]);
    expect(s.historyEpoch).toBe(epoch + 1);
  });
});

describe('clock', () => {
  it('updates speed and paused', () => {
    let s = reduce(s0(), { type: 'snapshot', data: snapshot(1000) });
    s = reduce(s, { type: 'clock', data: { speed: 3600, paused: true, simTs: 1000 } });
    expect(s.live?.speed).toBe(3600);
    expect(s.live?.paused).toBe(true);
  });
});
