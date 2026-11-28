/**
 * P3 health-index tests: architecture §4.7, with the 28 Nov P3 health-index decisions
 * (docs/DECISIONS.md): never-known factors excluded, round-then-band, C₂H₂ "rising" threshold,
 * gated Duval, COOL.RESIDUAL / PD_CONFIRMED_BY_H2 as causes only, rolling windows.
 *
 * Expected values from §4.7: weights 10/8/8/6/4; boot (all 4, life 3) = 100·138/144 = 95.8
 * "Very Good"; cap 30 if any factor is 0; bands upper-inclusive 30/50/70/85.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { olsSlopePerDay } from '../src/dga.js';
import type { DuvalZone } from '../src/duval.js';
import {
  RollingMax,
  TimeAboveCounter,
  c2h2Rising,
  computeHealthIndex,
  duvalSeverityRank,
  hiBand,
  presentHi,
  scoreDga,
  scoreLife,
  scoreLoad,
  scorePd,
  scoreThermal,
  type DgaHiInput,
  type HiInputs,
} from '../src/hi.js';
import {
  MS_PER_DAY,
  MS_PER_HOUR,
  T0_MS,
  expectWithin,
  must,
  mulberry32,
  noisyPpm,
  tx01,
} from './support.js';

const cfg = tx01();
const MIN = 60_000;
const SEC = 1000;

const DGA_OK: DgaHiInput = { status: 1, duvalZone: null, c2h2Ppm: 0.3, c2h2SlopePerDay: 0 };
/** Status 3 + Duval D2 → DGA score 0 (the ARCING case). */
const DGA_ZERO: DgaHiInput = { status: 3, duvalZone: 'D2', c2h2Ppm: 30, c2h2SlopePerDay: 5 };

/** §4.7 boot inputs: everything scores 4 except life (28 % → 3). */
const BOOT: HiInputs = {
  dga: DGA_OK,
  maxHotSpot24hC: 93.4,
  pdRatio: 1.0,
  lifeConsumedPct: cfg.assumptions.lifeConsumedAtBootPct,
  loadAbovePct7d: 0,
  restricted: false,
};
const PERFECT: HiInputs = { ...BOOT, lifeConsumedPct: 10 };

// ---------------------------------------------------------------- factor scores (§4.7 table)

describe('factor scores at every edge (§4.7)', () => {
  it('thermal: ≤ 98 → 4, ≤ 110 → 3, ≤ 120 → 2, ≤ 140 → 1, > 140 → 0', () => {
    const cases: [number, number][] = [
      [98, 4],
      [98.01, 3],
      [110, 3],
      [110.01, 2],
      [120, 2],
      [120.01, 1],
      [140, 1],
      [140.01, 0],
      [-10, 4],
    ];
    for (const [c, s] of cases) expect(scoreThermal(c, cfg), `${c} °C`).toBe(s);
  });

  it('PD ρ: < 1.5 → 4, < 2 → 3, < 5 → 2, < 10 → 1, ≥ 10 → 0', () => {
    const cases: [number, number][] = [
      [0, 4],
      [1.49, 4],
      [1.5, 3],
      [1.99, 3],
      [2, 2],
      [4.99, 2],
      [5, 1],
      [9.99, 1],
      [10, 0],
    ];
    for (const [r, s] of cases) expect(scorePd(r, cfg), `ρ ${r}`).toBe(s);
  });

  it('life consumed: < 25 → 4, < 50 → 3, < 75 → 2, < 100 → 1, ≥ 100 → 0', () => {
    const cases: [number, number][] = [
      [24.99, 4],
      [25, 3],
      [49.99, 3],
      [50, 2],
      [74.99, 2],
      [75, 1],
      [99.99, 1],
      [100, 0],
    ];
    for (const [p, s] of cases) expect(scoreLife(p, cfg), `${p} %`).toBe(s);
  });

  it('load % of 7 d > 1.0 pu: 0 → 4, < 5 → 3, < 15 → 2, < 30 → 1, ≥ 30 → 0', () => {
    const cases: [number, number][] = [
      [0, 4],
      [0.001, 3],
      [4.99, 3],
      [5, 2],
      [14.99, 2],
      [15, 1],
      [29.99, 1],
      [30, 0],
    ];
    for (const [p, s] of cases) expect(scoreLoad(p, cfg), `${p} %`).toBe(s);
  });

  it('DGA: status 1/2/3 → 4/3/2; status 3 + T3/D1/DT → 1; status 3 + D2 → 0', () => {
    const d = (status: 1 | 2 | 3, duvalZone: DuvalZone | null): DgaHiInput => ({
      status,
      duvalZone,
      c2h2Ppm: 0.5,
      c2h2SlopePerDay: 0,
    });
    expect(scoreDga(d(1, null), cfg)).toBe(4);
    expect(scoreDga(d(2, null), cfg)).toBe(3);
    expect(scoreDga(d(2, 'D2'), cfg)).toBe(3); // D2 needs status 3 for score 0
    expect(scoreDga(d(3, null), cfg)).toBe(2);
    expect(scoreDga(d(3, 'T2'), cfg)).toBe(2);
    expect(scoreDga(d(3, 'PD'), cfg)).toBe(2);
    expect(scoreDga(d(3, 'T1'), cfg)).toBe(2);
    expect(scoreDga(d(3, 'T3'), cfg)).toBe(1);
    expect(scoreDga(d(3, 'D1'), cfg)).toBe(1);
    expect(scoreDga(d(3, 'DT'), cfg)).toBe(1);
    expect(scoreDga(d(3, 'D2'), cfg)).toBe(0);
  });

  it('DGA: C₂H₂ > L4 (3 ppm) and slope > 0.25 ppm/day → 0; edges are strict', () => {
    const base: DgaHiInput = { status: 3, duvalZone: 'T2', c2h2Ppm: 3.5, c2h2SlopePerDay: 0.3 };
    expect(scoreDga(base, cfg)).toBe(0);
    expect(scoreDga({ ...base, c2h2SlopePerDay: cfg.dga.c2h2RisingPpmPerDay }, cfg)).toBe(2);
    expect(scoreDga({ ...base, c2h2SlopePerDay: null }, cfg)).toBe(2);
    expect(scoreDga({ ...base, c2h2Ppm: cfg.dga.bandsPpm.c2h2.l4Above }, cfg)).toBe(2); // not > L4
  });

  it('c2h2Rising: slope > dga.c2h2RisingPpmPerDay; null is not rising', () => {
    expect(c2h2Rising(0.26, cfg)).toBe(true);
    expect(c2h2Rising(0.25, cfg)).toBe(false);
    expect(c2h2Rising(null, cfg)).toBe(false);
  });

  it('Duval severity rank: none/PD/T1/T2 < T3/D1/DT < D2', () => {
    const r = (z: DuvalZone | null): number => duvalSeverityRank(z);
    expect([null, 'PD', 'T1', 'T2'].map((z) => r(z as DuvalZone | null))).toEqual([0, 0, 0, 0]);
    expect((['T3', 'D1', 'DT'] as const).map(r)).toEqual([1, 1, 1]);
    expect(r('D2')).toBe(2);
  });
});

describe('C₂H₂ rising threshold vs analyser noise, 1,000 seeds (DECISIONS 28 Nov)', () => {
  // One 24 h window of hourly samples per seed, σ = max(1.5 % · C, 0.05 ppm) (sim.noise).
  function window(seed: number, startPpm: number, slopePerDay: number) {
    const rng = mulberry32(seed * 6151);
    return Array.from({ length: 24 }, (_, i) => {
      const tsMs = T0_MS + i * MS_PER_HOUR;
      const truth = startPpm + (slopePerDay * (i * MS_PER_HOUR)) / MS_PER_DAY;
      return { tsMs, ppm: noisyPpm(cfg, truth, rng, true) };
    });
  }
  const score = (w: { tsMs: number; ppm: number }[]): number =>
    scoreDga(
      {
        status: 3,
        duvalZone: 'T3',
        c2h2Ppm: must(w.at(-1), 'last').ppm,
        c2h2SlopePerDay: olsSlopePerDay(w, cfg.dga.rate),
      },
      cfg,
    );

  it('flat 3.5 ppm: 0 of 1,000 windows score 0 (no cap flicker)', () => {
    let flips = 0;
    for (let s = 1; s <= 1000; s++) if (score(window(s, 3.5, 0)) === 0) flips++;
    expect(flips).toBe(0);
  });

  it('0.6 ppm/day ramp from 3.5 ppm: detected (score 0) in all 1,000 windows', () => {
    let detected = 0;
    for (let s = 1; s <= 1000; s++) if (score(window(s, 3.5, 0.6)) === 0) detected++;
    expect(detected).toBe(1000);
  });
});

// ---------------------------------------------------------------- HI value, cap, bands

describe('computeHealthIndex: weighted sum, cap, bands, principal finding', () => {
  it('boot inputs → 95.8, Very Good, principal = life (§4.7 [✓ calc])', () => {
    const r = computeHealthIndex(BOOT, cfg);
    expect(r.hi).toBe(95.8);
    expectWithin(r.hiRaw, (100 * 138) / 144, 1e-9, 'HI raw');
    expect(r.band).toBe('Very Good');
    expect(r.capped).toBe(false);
    expect(r.restricted).toBe(false);
    expect(r.principalFinding?.factor).toBe('life');
    expect(r.findings.map((f) => f.factor)).toEqual(['life']);
  });

  it('every factor at 4 → 100, no principal, no findings', () => {
    const r = computeHealthIndex(PERFECT, cfg);
    expect(r.hi).toBe(100);
    expect(r.principalFinding).toBeNull();
    expect(r.findings).toEqual([]);
  });

  it('cap: DGA score 0 with the others at 4 → HI 30.0 (raw 72.2), Very Poor, principal DGA', () => {
    const r = computeHealthIndex({ ...PERFECT, dga: DGA_ZERO }, cfg);
    expectWithin(r.hiRaw, (100 * 104) / 144, 1e-9, 'HI raw');
    expect(r.hi).toBe(cfg.hi.capIfAnyZero);
    expect(r.hi).toBeLessThanOrEqual(30);
    expect(r.capped).toBe(true);
    expect(r.band).toBe('Very Poor');
    expect(r.principalFinding?.factor).toBe('dga');
  });

  it('cap only lowers: a raw HI already below 30 is not raised', () => {
    const r = computeHealthIndex(
      {
        dga: DGA_ZERO,
        maxHotSpot24hC: 150,
        pdRatio: 20,
        lifeConsumedPct: 120,
        loadAbovePct7d: 50,
        restricted: false,
      },
      cfg,
    );
    expect(r.hi).toBe(0);
    expect(r.band).toBe('Very Poor');
  });

  it('HI band edges are upper-inclusive (DECISIONS 28 Nov)', () => {
    const cases: [number, string][] = [
      [0, 'Very Poor'],
      [30, 'Very Poor'],
      [30.1, 'Poor'],
      [50, 'Poor'],
      [50.1, 'Fair'],
      [70, 'Fair'],
      [70.1, 'Good'],
      [85, 'Good'],
      [85.1, 'Very Good'],
      [100, 'Very Good'],
    ];
    for (const [hi, band] of cases) expect(hiBand(hi, cfg), `HI ${hi}`).toBe(band);
  });

  it('round to 1 decimal first, then band: 30.04 → "30.0 Very Poor", never "30.0 Poor"', () => {
    expect(presentHi(30.04, cfg)).toEqual({ hi: 30, band: 'Very Poor' });
    expect(presentHi(30.06, cfg)).toEqual({ hi: 30.1, band: 'Poor' });
    expect(presentHi(85.04, cfg)).toEqual({ hi: 85, band: 'Good' });
    expect(presentHi(85.06, cfg)).toEqual({ hi: 85.1, band: 'Very Good' });
    expect(presentHi(50.04, cfg)).toEqual({ hi: 50, band: 'Poor' });
    expect(presentHi(70.04, cfg)).toEqual({ hi: 70, band: 'Fair' });
  });

  it('principal tie → lower score: pd s=1 (8·3 = 24) vs life s=0 (6·4 = 24) → life', () => {
    const r = computeHealthIndex({ ...PERFECT, pdRatio: 7, lifeConsumedPct: 100 }, cfg);
    expect(r.principalFinding?.factor).toBe('life');
  });

  it('principal tie → lower score: thermal s=2 (8·2) vs load s=0 (4·4) → load', () => {
    const r = computeHealthIndex({ ...PERFECT, maxHotSpot24hC: 115, loadAbovePct7d: 40 }, cfg);
    expect(r.principalFinding?.factor).toBe('load');
  });

  it('principal tie on deficit and score → config weight order: thermal before pd', () => {
    const r = computeHealthIndex({ ...PERFECT, maxHotSpot24hC: 115, pdRatio: 3 }, cfg);
    expect(r.principalFinding?.factor).toBe('thermal');
  });
});

// ---------------------------------------------------------------- restricted, unknown factors

describe('restricted flag and never-known inputs', () => {
  it('restricted when an input is stale; the principal finding is still computed', () => {
    const r = computeHealthIndex({ ...PERFECT, maxHotSpot24hC: 115, restricted: true }, cfg);
    expect(r.restricted).toBe(true);
    expect(r.principalFinding?.factor).toBe('thermal');
    expect(r.hi).toBe(computeHealthIndex({ ...PERFECT, maxHotSpot24hC: 115 }, cfg).hi);
  });

  it('never-known factor is left out of both sums, sets restricted, and says "no data"', () => {
    const r = computeHealthIndex({ ...BOOT, pdRatio: null }, cfg);
    // (10·4 + 8·4 + 6·3 + 4·4) / (4 · (10 + 8 + 6 + 4)) = 106 / 112
    expectWithin(r.hiRaw, (100 * 106) / 112, 1e-9, 'HI raw without PD');
    expect(r.hi).toBe(94.6);
    expect(r.restricted).toBe(true);
    const pd = must(
      r.findings.find((f) => f.factor === 'pd'),
      'pd finding',
    );
    expect(pd.score).toBeNull();
    expect(pd.note).toMatch(/no data/i);
    expect(r.principalFinding?.factor).toBe('life'); // unknown factors are never principal
  });

  it('the cap still applies to the known factors', () => {
    const r = computeHealthIndex({ ...PERFECT, dga: DGA_ZERO, pdRatio: null }, cfg);
    expect(r.capped).toBe(true);
    expect(r.hi).toBeLessThanOrEqual(30);
    expect(r.band).toBe('Very Poor');
  });

  it('no factor known → HI and band null, restricted', () => {
    const r = computeHealthIndex(
      {
        dga: null,
        maxHotSpot24hC: null,
        pdRatio: null,
        lifeConsumedPct: null,
        loadAbovePct7d: null,
        restricted: false,
      },
      cfg,
    );
    expect(r.hi).toBeNull();
    expect(r.band).toBeNull();
    expect(r.restricted).toBe(true);
    expect(r.principalFinding).toBeNull();
  });
});

// ---------------------------------------------------------------- causes without score effect

describe('COOL.RESIDUAL and PD_CONFIRMED_BY_H2 change causes, never the score', () => {
  it('thermal < 4 and COOL.RESIDUAL active → cause COOLING_DEGRADED (else OVERLOAD)', () => {
    const hot = { ...PERFECT, maxHotSpot24hC: 115 };
    const plain = computeHealthIndex(hot, cfg);
    const cool = computeHealthIndex({ ...hot, coolResidualActive: true }, cfg);
    const cause = (r: typeof plain): string =>
      must(
        r.findings.find((f) => f.factor === 'thermal'),
        'thermal',
      ).codes.cause;
    expect(cause(plain)).toBe('OVERLOAD');
    expect(cause(cool)).toBe('COOLING_DEGRADED');
    expect(cool.hiRaw).toBe(plain.hiRaw);
  });

  it('thermal at 4 with COOL.RESIDUAL active → no thermal finding, HI unchanged', () => {
    const r = computeHealthIndex({ ...PERFECT, coolResidualActive: true }, cfg);
    expect(r.findings).toEqual([]);
    expect(r.hi).toBe(100);
  });

  it('PD_CONFIRMED_BY_H2 → PD finding cause DIELECTRIC_ACTIVITY + evidence, same score', () => {
    const pdHigh = { ...PERFECT, pdRatio: 3 };
    const plain = computeHealthIndex(pdHigh, cfg);
    const conf = computeHealthIndex({ ...pdHigh, pdConfirmedByH2: true }, cfg);
    const pd = must(
      conf.findings.find((f) => f.factor === 'pd'),
      'pd',
    );
    expect(pd.codes.cause).toBe('DIELECTRIC_ACTIVITY');
    expect(pd.evidence.some((e) => /PD_CONFIRMED_BY_H2/.test(e))).toBe(true);
    expect(conf.hiRaw).toBe(plain.hiRaw);
  });

  it('PAPER_INVOLVED is the DGA finding cause', () => {
    const r = computeHealthIndex(
      { ...PERFECT, dga: { ...DGA_OK, status: 3, duvalZone: 'T2', paperInvolved: true } },
      cfg,
    );
    expect(
      must(
        r.findings.find((f) => f.factor === 'dga'),
        'dga',
      ).codes.cause,
    ).toBe('PAPER_INVOLVED');
  });

  it('every finding carries a standard ref and complete codes', () => {
    const r = computeHealthIndex(
      {
        dga: { status: 3, duvalZone: 'T3', c2h2Ppm: 1, c2h2SlopePerDay: 0 },
        maxHotSpot24hC: 125,
        pdRatio: 6,
        lifeConsumedPct: 60,
        loadAbovePct7d: 10,
        restricted: false,
      },
      cfg,
    );
    expect(r.findings).toHaveLength(5);
    for (const f of r.findings) {
      expect(f.standardRef.id.length, f.factor).toBeGreaterThan(0);
      for (const v of Object.values(f.codes)) expect(v.length, f.factor).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------- monotonicity (property)

describe('monotonicity: worsening any single raw input never raises HI (fast-check)', () => {
  const zone = fc.constantFrom<DuvalZone | null>(null, 'PD', 'T1', 'T2', 'T3', 'D1', 'DT', 'D2');
  const dgaArb = fc.record({
    status: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
    duvalZone: zone,
    c2h2Ppm: fc.double({ min: 0, max: 10, noNaN: true }),
    c2h2SlopePerDay: fc.double({ min: -1, max: 2, noNaN: true }),
  });
  const inputs = fc.record({
    dga: dgaArb,
    maxHotSpot24hC: fc.double({ min: -10, max: 180, noNaN: true }),
    pdRatio: fc.double({ min: 0, max: 20, noNaN: true }),
    lifeConsumedPct: fc.double({ min: 0, max: 150, noNaN: true }),
    loadAbovePct7d: fc.double({ min: 0, max: 100, noNaN: true }),
    restricted: fc.boolean(),
  });
  const up = fc.double({ min: 1e-6, max: 100, noNaN: true });

  type Worsen = (i: HiInputs, d: number) => HiInputs;
  const dgaOf = (i: HiInputs): DgaHiInput => must(i.dga, 'dga');
  const nextZone = (z: DuvalZone | null): DuvalZone | null =>
    duvalSeverityRank(z) === 0 ? 'T3' : duvalSeverityRank(z) === 1 ? 'D2' : z;
  const worsen: [string, Worsen][] = [
    ['max θh', (i, d) => ({ ...i, maxHotSpot24hC: must(i.maxHotSpot24hC, 'θh') + d })],
    ['ρ', (i, d) => ({ ...i, pdRatio: must(i.pdRatio, 'ρ') + d })],
    ['life %', (i, d) => ({ ...i, lifeConsumedPct: must(i.lifeConsumedPct, 'life') + d })],
    [
      'load %',
      (i, d) => ({ ...i, loadAbovePct7d: Math.min(100, must(i.loadAbovePct7d, 'load') + d) }),
    ],
    [
      'DGA status',
      (i) => ({
        ...i,
        dga: { ...dgaOf(i), status: Math.min(3, dgaOf(i).status + 1) as 1 | 2 | 3 },
      }),
    ],
    [
      'Duval severity',
      (i) => ({ ...i, dga: { ...dgaOf(i), duvalZone: nextZone(dgaOf(i).duvalZone) } }),
    ],
    ['C₂H₂ level', (i, d) => ({ ...i, dga: { ...dgaOf(i), c2h2Ppm: dgaOf(i).c2h2Ppm + d } })],
    [
      'C₂H₂ slope',
      (i, d) => ({
        ...i,
        dga: { ...dgaOf(i), c2h2SlopePerDay: must(dgaOf(i).c2h2SlopePerDay, 'slope') + d },
      }),
    ],
  ];

  for (const [name, fn] of worsen) {
    it(name, () => {
      fc.assert(
        fc.property(inputs, up, (base, d) => {
          const a = computeHealthIndex(base, cfg);
          const b = computeHealthIndex(fn(base, d), cfg);
          const aHi = must(a.hi, 'a'),
            bHi = must(b.hi, 'b');
          // Displayed band always matches the displayed number.
          expect(a.band).toBe(hiBand(aHi, cfg));
          return must(b.hiRaw, 'b raw') <= must(a.hiRaw, 'a raw') + 1e-12 && bHi <= aHi;
        }),
        { numRuns: 2000 },
      );
    });
  }
});

// ---------------------------------------------------------------- rolling helpers

describe('RollingMax: 24 h max θh, monotonic deque, window (now − 24 h, now]', () => {
  const W = cfg.hi.scores.thermal.windowH * MS_PER_HOUR;

  it('a sample exactly 24 h old has expired', () => {
    const r = RollingMax.fromConfig(cfg);
    r.push(T0_MS, 200);
    r.push(T0_MS + W, 50);
    expect(r.max()).toBe(50);
  });

  it('memory: the entry exactly 24 h old is dropped from the deque, not just skipped', () => {
    // 50 < 200, so the monotonic pop does not remove 200; only expiry at exactly 24 h does.
    const r = RollingMax.fromConfig(cfg);
    r.push(T0_MS, 200);
    r.push(T0_MS + W - 1, 50);
    expect(r.size).toBe(2);
    r.push(T0_MS + W, 40);
    expect(r.size).toBe(2); // [50, 40]: 200 expired
    expect(r.max()).toBe(50);
  });

  it('a sample 1 ms younger than 24 h is still in the window', () => {
    const r = RollingMax.fromConfig(cfg);
    r.push(T0_MS, 200);
    r.push(T0_MS + W - 1, 50);
    expect(r.max()).toBe(200);
  });

  it('max(nowMs) expires without a push; empty → null', () => {
    const r = new RollingMax(W);
    expect(r.max()).toBeNull();
    r.push(T0_MS, 120);
    expect(r.max(T0_MS + W - 1)).toBe(120);
    expect(r.max(T0_MS + W)).toBeNull();
  });

  it('property: equals a brute-force max over random sequences (incl. exact-24 h steps)', () => {
    const step = fc.oneof(
      fc.integer({ min: 1, max: 3 * MS_PER_HOUR }),
      fc.constant(W), // lands exactly on the expiry edge
      fc.constant(1),
    );
    fc.assert(
      fc.property(
        fc.array(fc.tuple(step, fc.double({ min: -20, max: 200, noNaN: true })), {
          minLength: 1,
          maxLength: 300,
        }),
        (seq) => {
          const r = new RollingMax(W);
          const seen: [number, number][] = [];
          let t = T0_MS;
          for (const [dt, v] of seq) {
            t += dt;
            r.push(t, v);
            seen.push([t, v]);
            const brute = Math.max(...seen.filter(([ts]) => ts > t - W).map(([, x]) => x));
            if (r.max() !== brute) return false;
          }
          return true;
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('TimeAboveCounter: 7-day % of time with load > 1.0 pu, duration-weighted, bucketed', () => {
  it('mixed frame periods: 23 h of 60-s frames below, then 1 h of 1-s frames above → 4.1667 %', () => {
    const c = TimeAboveCounter.fromConfig(cfg);
    let t = T0_MS;
    c.push(t, 0.5);
    for (let i = 0; i < 23 * 60; i++) c.push((t += MIN), 0.5);
    for (let i = 0; i < 3600; i++) c.push((t += SEC), 1.2);
    expectWithin(c.pctAbove(), (100 * 1) / 24, 1e-9, '% above');
  });

  it('a sample’s duration is capped at maxSampleGapS (60 s)', () => {
    const c = TimeAboveCounter.fromConfig(cfg);
    c.push(T0_MS, 0.5);
    c.push(T0_MS + 10 * MIN, 1.2); // 10-min gap counts as 60 s, all above
    expectWithin(c.pctAbove(), 100, 1e-9, '% above');
  });

  it('"above" is strict: exactly 1.0 pu does not count', () => {
    const c = TimeAboveCounter.fromConfig(cfg);
    for (let i = 0; i <= 60; i++) c.push(T0_MS + i * MIN, cfg.hi.scores.load.overPu);
    expect(c.pctAbove()).toBe(0);
  });

  it('empty → null', () => {
    expect(TimeAboveCounter.fromConfig(cfg).pctAbove()).toBeNull();
  });

  it('memory stays bounded at 1-s frames: ≤ 7 d / 1 min + 1 buckets after 8 days', () => {
    const c = TimeAboveCounter.fromConfig(cfg);
    const windowMs = cfg.hi.scores.load.windowDays * MS_PER_DAY;
    const bucketMs = cfg.hi.scores.load.bucketMin * MIN;
    const n = (8 * MS_PER_DAY) / SEC;
    for (let i = 0; i < n; i++) c.push(T0_MS + i * SEC, i % 2 === 0 ? 1.1 : 0.9);
    expect(c.bucketCount).toBeLessThanOrEqual(windowMs / bucketMs + 1);
    expectWithin(c.pctAbove(), 50, 0.05, '% above');
  });

  it('old data expires: a week-old overload is forgotten after 7 days', () => {
    const c = TimeAboveCounter.fromConfig(cfg);
    let t = T0_MS;
    c.push(t, 1.4);
    for (let i = 0; i < 60; i++) c.push((t += MIN), 1.4); // 1 h above
    for (let i = 0; i < 8 * 24 * 60; i++) c.push((t += MIN), 0.6); // 8 days below
    expect(c.pctAbove()).toBe(0);
  });

  it('property: within one bucket of a brute-force duration-weighted %, mixed periods', () => {
    const windowMs = 2 * MS_PER_HOUR;
    const bucketMs = MIN;
    const maxGapMs = 60 * SEC;
    const block = fc.record({
      periodMs: fc.constantFrom(1 * SEC, 60 * SEC, 5 * MIN, 7 * SEC),
      n: fc.integer({ min: 1, max: 400 }),
      loadPu: fc.double({ min: 0, max: 1.6, noNaN: true }),
    });
    fc.assert(
      fc.property(fc.array(block, { minLength: 1, maxLength: 12 }), (blocks) => {
        const c = new TimeAboveCounter({
          windowMs,
          bucketMs,
          maxSampleGapMs: maxGapMs,
          thresholdPu: cfg.hi.scores.load.overPu,
        });
        const samples: { t: number; dur: number; above: boolean }[] = [];
        let t = T0_MS;
        let prev: number | null = null;
        for (const b of blocks) {
          for (let i = 0; i < b.n; i++) {
            t += b.periodMs;
            c.push(t, b.loadPu);
            const dur = prev === null ? 0 : Math.min(t - prev, maxGapMs);
            samples.push({ t, dur, above: b.loadPu > cfg.hi.scores.load.overPu });
            prev = t;
          }
        }
        const win = samples.filter((s) => s.t > t - windowMs);
        const covered = win.reduce((a, s) => a + s.dur, 0);
        if (covered < 90 * MIN) return true; // too little data for a meaningful %
        const brute = (100 * win.reduce((a, s) => a + (s.above ? s.dur : 0), 0)) / covered;
        // The edge bucket holds ≤ bucketMs + maxGapMs of duration; that error can hit both the
        // numerator and the denominator.
        const tol = (100 * 2 * (bucketMs + maxGapMs)) / covered + 1e-9;
        return Math.abs(must(c.pctAbove(), 'pct') - brute) <= tol;
      }),
      { numRuns: 300 },
    );
  });
});
