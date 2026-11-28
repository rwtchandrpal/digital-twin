/**
 * P2 Duval tests: architecture §4.4 (Duval Triangle 1 rule classifier, x/y projection, zone
 * polygons, normal-threshold gate with a 2-sample on-delay, incremental Duval).
 *
 * API under test (duval.ts, shared with the web app, so no config loading inside it):
 *   DUVAL_ZONES: Record<DuvalZone, readonly [ch4, c2h4, c2h2][]>   vertices in percent
 *   duvalPercent(ch4, c2h4, c2h2)    → { ch4, c2h4, c2h2 } in % | null (s ≤ 0)
 *   duvalClassify(ch4, c2h4, c2h2)   → DuvalZone | null (inputs in ppm or %, any scale)
 *   duvalXY(ch4, c2h4, c2h2)         → { x, y } | null
 *   duvalGate(status, rateExceeded, sumPpm, abnormalRunSamples, cfg.duval) → boolean
 *   evaluateDuval({ current, baseline | null, status, rateExceeded, abnormalRunSamples }, cfg.duval)
 *       → { cumulative: DuvalPoint, incremental: DuvalPoint | null }
 *
 * Shared edges. The rule classifier is the authority on boundaries (§4.4: "<" / "≥" exactly as
 * written). Point-in-polygon is ambiguous on a shared edge, so:
 *   - the 10k random property excludes points within EDGE_EPS of any boundary line and asserts
 *     rule == the unique polygon containing the point;
 *   - a second property puts points EXACTLY on each boundary line and asserts the rule's zone is
 *     one whose CLOSED polygon contains the point;
 *   - deterministic edge tests pin each boundary to its side (these are what catch a < / ≤ flip;
 *     random doubles never land exactly on an edge).
 * The random property cannot catch a swapped x/y projection (a reflection maps points and
 * polygons together), so duvalXY is asserted directly at the corners and an interior point.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { GasPpm } from '../src/dga.js';
import {
  DUVAL_ZONES,
  duvalClassify,
  duvalGate,
  duvalPercent,
  duvalXY,
  evaluateDuval,
  type DuvalZone,
} from '../src/duval.js';
import { at, expectWithin, must, tx01 } from './support.js';

const cfg = tx01();
const duval = cfg.duval;
const BG: GasPpm = cfg.dga.backgroundPpm;
const ZONES = Object.keys(DUVAL_ZONES) as DuvalZone[];
const SQRT3_2 = Math.sqrt(3) / 2;
const FC = { numRuns: 10_000, seed: 20261128 } as const;

// ---------------------------------------------------------------- independent geometry (test-only)

type P2 = readonly [number, number];
/** Affine chart (c2h4, ch4): membership is preserved, and it is independent of duvalXY. */
const chart = (v: readonly [number, number, number]): P2 => [v[1], v[0]];

function onSegment(p: P2, a: P2, b: P2, eps: number): boolean {
  const [px, py] = p;
  const [ax, ay] = a;
  const [bx, by] = b;
  const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
  const t = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len2));
  return Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay))) <= eps;
}

/** Ray-casting point-in-polygon; `closedEps` > 0 also accepts points within eps of an edge. */
function inPolygon(p: P2, poly: readonly P2[], closedEps = 0): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = at(poly, i);
    const b = at(poly, j);
    if (closedEps > 0 && onSegment(p, a, b, closedEps)) return true;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    ) {
      inside = !inside;
    }
  }
  return inside;
}

const polygon = (z: DuvalZone): P2[] => DUVAL_ZONES[z].map(chart);

/** §4.4 boundary lines in percent. */
const C2H2_EDGES = [4, 13, 15, 29];
const C2H4_EDGES = [20, 23, 40, 50];
const CH4_EDGES = [98];
const EDGE_EPS = 1e-6;
/** Near an internal zone boundary, or on the triangle's own outer edge (fast-check favours 0 / 1). */
const nearEdge = (ch4: number, c2h4: number, c2h2: number): boolean =>
  Math.min(ch4, c2h4, c2h2) < EDGE_EPS ||
  C2H2_EDGES.some((e) => Math.abs(c2h2 - e) < EDGE_EPS) ||
  C2H4_EDGES.some((e) => Math.abs(c2h4 - e) < EDGE_EPS) ||
  CH4_EDGES.some((e) => Math.abs(ch4 - e) < EDGE_EPS);

/**
 * Uniform in [0, 1]. fast-check's `double` walks the representable doubles (dense near 0) and
 * biases towards the bounds, so it is neither uniform nor off-edge. Unbiased integers are.
 */
const UNIT_STEPS = 2 ** 30;
const unit = fc.noBias(fc.integer({ min: 0, max: UNIT_STEPS })).map((i) => i / UNIT_STEPS);

/** Uniform on the simplex (sorted spacings), with a slice weighted into the small PD/T1 corner. */
const composition = fc.oneof(
  fc.tuple(unit, unit).map(([a, b]) => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return [100 * lo, 100 * (hi - lo), 100 * (1 - hi)] as const;
  }),
  fc.tuple(unit, unit).map(([u, f]) => {
    const ch4 = 90 + 10 * u;
    return [ch4, (100 - ch4) * f, (100 - ch4) * (1 - f)] as const;
  }),
);
const scale = fc.double({ min: 1e-3, max: 1e4, noNaN: true });

// ---------------------------------------------------------------- polygons

describe('DUVAL_ZONES polygons (§4.4 table)', () => {
  it('has exactly the seven Triangle 1 zones', () => {
    expect([...ZONES].sort()).toEqual(['D1', 'D2', 'DT', 'PD', 'T1', 'T2', 'T3']);
  });

  it('every vertex sums to 100 %', () => {
    for (const z of ZONES) {
      for (const v of DUVAL_ZONES[z]) {
        expectWithin(v[0] + v[1] + v[2], 100, 1e-9, `${z} vertex (${v.join(', ')})`);
      }
    }
  });

  it('vertices match the §4.4 table', () => {
    expect(DUVAL_ZONES.PD).toEqual([
      [98, 2, 0],
      [100, 0, 0],
      [98, 0, 2],
    ]);
    expect(DUVAL_ZONES.T1).toEqual([
      [98, 0, 2],
      [98, 2, 0],
      [80, 20, 0],
      [76, 20, 4],
      [96, 0, 4],
    ]);
    expect(DUVAL_ZONES.T2).toEqual([
      [80, 20, 0],
      [50, 50, 0],
      [46, 50, 4],
      [76, 20, 4],
    ]);
    expect(DUVAL_ZONES.T3).toEqual([
      [50, 50, 0],
      [0, 100, 0],
      [0, 85, 15],
      [35, 50, 15],
    ]);
    expect(DUVAL_ZONES.D1).toEqual([
      [87, 0, 13],
      [64, 23, 13],
      [0, 23, 77],
      [0, 0, 100],
    ]);
    expect(DUVAL_ZONES.D2).toEqual([
      [64, 23, 13],
      [47, 40, 13],
      [31, 40, 29],
      [0, 71, 29],
      [0, 23, 77],
    ]);
    expect(DUVAL_ZONES.DT).toEqual([
      [96, 0, 4],
      [76, 20, 4],
      [46, 50, 4],
      [35, 50, 15],
      [0, 85, 15],
      [0, 71, 29],
      [31, 40, 29],
      [47, 40, 13],
      [87, 0, 13],
    ]);
  });
});

// ---------------------------------------------------------------- classifier

describe('duvalClassify: one point per zone (P2 criterion)', () => {
  it.each([
    ['PD', 99, 0.5, 0.5],
    ['T1', 85, 13, 2],
    ['T2', 60, 38, 2],
    ['T3', 25, 72, 3],
    ['D1', 40, 10, 50],
    ['D2', 15, 30, 55],
    ['DT', 60, 30, 10],
  ] as const)('%s ← (CH₄ %s, C₂H₄ %s, C₂H₂ %s)', (zone, ch4, c2h4, c2h2) => {
    expect(duvalClassify(ch4, c2h4, c2h2)).toBe(zone);
  });

  it('classifies ppm inputs by percentage (scale-invariant)', () => {
    expect(duvalClassify(850, 130, 20)).toBe('T1');
    expect(duvalClassify(0.085, 0.013, 0.002)).toBe('T1');
  });

  it('s = 0 → null', () => {
    expect(duvalClassify(0, 0, 0)).toBeNull();
    expect(duvalPercent(0, 0, 0)).toBeNull();
    expect(duvalXY(0, 0, 0)).toBeNull();
  });

  it('scenario ratios from config land in their §5 zones (THERMAL_FAULT stages, ARCING)', () => {
    const stages = cfg.sim.scenarios.THERMAL_FAULT.stageRatios;
    const [s1, s2, s3] = [at(stages, 0), at(stages, 1), at(stages, 2)];
    expect(duvalClassify(s1.ch4, s1.c2h4, s1.c2h2)).toBe('T1');
    expect(duvalClassify(s2.ch4, s2.c2h4, s2.c2h2)).toBe('T2');
    expect(duvalClassify(s3.ch4, s3.c2h4, s3.c2h2)).toBe('T3');
    const a = cfg.sim.scenarios.ARCING.ratio;
    expect(duvalClassify(a.ch4, a.c2h4, a.c2h2)).toBe('D2');
  });
});

describe('duvalClassify: exact boundaries follow §4.4 "<" / "≥" (integer % so s = 100 exactly)', () => {
  it.each([
    // [zone, ch4, c2h4, c2h2, edge]
    ['PD', 98, 1, 1, 'pCH4 = 98 → PD (≥ 98)'],
    ['T1', 97.9, 1.1, 1, 'pCH4 just below 98 → T1'],
    ['T2', 78, 20, 2, 'pC2H4 = 20 → T2 (T1 needs < 20)'],
    ['T1', 78.1, 19.9, 2, 'pC2H4 just below 20 → T1'],
    ['T3', 48, 50, 2, 'pC2H4 = 50 → T3 (T2 needs < 50, T3 ≥ 50)'],
    ['T2', 48.1, 49.9, 2, 'pC2H4 just below 50 → T2'],
    ['DT', 80, 16, 4, 'pC2H2 = 4 → DT (T1 needs < 4)'],
    ['DT', 60, 36, 4, 'pC2H2 = 4 → DT (T2 needs < 4)'],
    ['T1', 80.1, 16, 3.9, 'pC2H2 just below 4 → T1'],
    ['DT', 30, 55, 15, 'pC2H2 = 15 with pC2H4 ≥ 50 → DT (T3 needs < 15)'],
    ['T3', 30.1, 55, 14.9, 'pC2H2 just below 15 → T3'],
    ['D1', 80, 7, 13, 'pC2H2 = 13 → D1 (≥ 13)'],
    ['DT', 80.1, 7, 12.9, 'pC2H2 just below 13 → DT'],
    ['D2', 60, 27, 13, 'pC2H2 = 13 with 23 ≤ pC2H4 < 40 → D2 (≥ 13)'],
    ['DT', 60.1, 27, 12.9, 'pC2H2 just below 13 with 23 ≤ pC2H4 < 40 → DT'],
    ['D2', 50, 23, 27, 'pC2H4 = 23 → D2 (D1 needs < 23)'],
    ['D1', 50.1, 22.9, 27, 'pC2H4 just below 23 → D1'],
    ['DT', 40, 40, 20, 'pC2H4 = 40, 13 ≤ pC2H2 < 29 → DT (D2 needs < 40)'],
    ['D2', 40.1, 39.9, 20, 'pC2H4 just below 40 → D2'],
    ['D2', 20, 51, 29, 'pC2H2 = 29 with pC2H4 ≥ 40 → D2 (≥ 29)'],
    ['DT', 20.1, 51, 28.9, 'pC2H2 just below 29 with pC2H4 ≥ 40 → DT'],
    ['D2', 30, 40, 30, 'pC2H4 = 40 with pC2H2 ≥ 29 → D2 (upper part, ≥ 40)'],
  ] as const)('%s: %s', (zone, ch4, c2h4, c2h2, edge) => {
    expect(duvalClassify(ch4, c2h4, c2h2), edge).toBe(zone);
  });
});

describe('property: rule classifier == point-in-polygon on DUVAL_ZONES', () => {
  it(`random compositions (${FC.numRuns} runs, off-edge): exactly one polygon contains the point, and it is the rule's zone`, () => {
    fc.assert(
      fc.property(composition, scale, ([ch4, c2h4, c2h2], k) => {
        fc.pre(!nearEdge(ch4, c2h4, c2h2));
        const zone = duvalClassify(ch4 * k, c2h4 * k, c2h2 * k);
        const containing = ZONES.filter((z) => inPolygon(chart([ch4, c2h4, c2h2]), polygon(z)));
        expect(containing).toEqual([zone]);
      }),
      FC,
    );
  });

  it('points exactly on a boundary line: the rule’s zone is one whose closed polygon contains them', () => {
    const onEdge = fc.oneof(
      fc
        .tuple(fc.constantFrom(...C2H2_EDGES), fc.double({ min: 0, max: 1, noNaN: true }))
        .map(([e, f]) => [(100 - e) * (1 - f), (100 - e) * f, e] as const),
      fc
        .tuple(fc.constantFrom(...C2H4_EDGES), fc.double({ min: 0, max: 1, noNaN: true }))
        .map(([e, f]) => [(100 - e) * (1 - f), e, (100 - e) * f] as const),
      fc.double({ min: 0, max: 1, noNaN: true }).map((f) => [98, 2 * f, 2 * (1 - f)] as const),
    );
    fc.assert(
      fc.property(onEdge, ([ch4, c2h4, c2h2]) => {
        const zone = must(duvalClassify(ch4, c2h4, c2h2), 'zone');
        expect(inPolygon(chart([ch4, c2h4, c2h2]), polygon(zone), 1e-7)).toBe(true);
      }),
      FC,
    );
  });
});

// ---------------------------------------------------------------- projection

describe('duvalXY: x = pC2H4 + pCH4/2, y = pCH4·√3/2 (C₂H₂ bottom-left, C₂H₄ bottom-right, CH₄ top)', () => {
  it('corners', () => {
    const top = must(duvalXY(1, 0, 0), 'CH4 corner');
    expectWithin(top.x, 50, 1e-9, 'CH4 x');
    expectWithin(top.y, 100 * SQRT3_2, 1e-9, 'CH4 y');
    const right = must(duvalXY(0, 1, 0), 'C2H4 corner');
    expectWithin(right.x, 100, 1e-9, 'C2H4 x');
    expectWithin(right.y, 0, 1e-9, 'C2H4 y');
    const left = must(duvalXY(0, 0, 1), 'C2H2 corner');
    expectWithin(left.x, 0, 1e-9, 'C2H2 x');
    expectWithin(left.y, 0, 1e-9, 'C2H2 y');
  });

  it('interior point (60, 30, 10) → (60, 51.96), independent of scale', () => {
    for (const k of [1, 0.37, 250]) {
      const p = must(duvalXY(60 * k, 30 * k, 10 * k), 'xy');
      expectWithin(p.x, 60, 1e-9, `x @k=${k}`);
      expectWithin(p.y, 60 * SQRT3_2, 1e-9, `y @k=${k}`);
    }
  });

  it('duvalPercent returns the normalised composition', () => {
    const p = must(duvalPercent(20, 10, 0.3), 'pct');
    expectWithin(p.ch4, (100 * 20) / 30.3, 1e-9, 'ch4 %');
    expectWithin(p.c2h4, (100 * 10) / 30.3, 1e-9, 'c2h4 %');
    expectWithin(p.c2h2, (100 * 0.3) / 30.3, 1e-9, 'c2h2 %');
  });
});

// ---------------------------------------------------------------- gate

describe('duvalGate: (status ≥ 2 OR rate exceedance) AND s ≥ 10 ppm, after a 2-sample on-delay', () => {
  const onDelay = duval.gate.onDelaySamples;
  const minSum = duval.gate.minSumPpm;

  it('healthy background (20, 10, 0.3) classifies as T2, but the gate is closed at Status 1', () => {
    // The triangle has no "normal" zone: every composition maps to some fault zone, so the
    // healthy background reads as T2 (thermal fault 300–700 °C) [§4.4 ✓ calc]. IEC 60599
    // says to interpret only abnormal DGA, so at Status 1 with no rate exceedance Duval must
    // not be evaluated at all. Both halves are asserted: the false diagnosis exists, and the
    // gate suppresses it.
    const s = BG.ch4 + BG.c2h4 + BG.c2h2;
    expect(duvalClassify(BG.ch4, BG.c2h4, BG.c2h2)).toBe('T2');
    expect(s).toBeGreaterThanOrEqual(minSum); // the sum alone would not close the gate
    expect(duvalGate(1, false, s, 0, duval)).toBe(false);
  });

  it('status ≥ 2 with s ≥ 10 opens once the abnormal run reaches the on-delay', () => {
    expect(duvalGate(2, false, 30, onDelay - 1, duval)).toBe(false);
    expect(duvalGate(2, false, 30, onDelay, duval)).toBe(true);
    expect(duvalGate(3, false, 30, onDelay + 5, duval)).toBe(true);
  });

  it('a rate exceedance opens it even at status 1', () => {
    expect(duvalGate(1, true, 30, onDelay, duval)).toBe(true);
  });

  it('s ≥ minSumPpm is inclusive; just below stays closed', () => {
    expect(duvalGate(2, true, minSum, onDelay, duval)).toBe(true);
    expect(duvalGate(2, true, minSum - 0.01, onDelay, duval)).toBe(false);
  });

  it('status 1, no rate exceedance: closed whatever the run count or sum', () => {
    expect(duvalGate(1, false, 1000, 100, duval)).toBe(false);
  });
});

// ---------------------------------------------------------------- incremental Duval

describe('evaluateDuval: incremental point (gas − pre-onset baseline) vs cumulative point', () => {
  const onDelay = duval.gate.onDelaySamples;
  // A T1-ratio increment (85:13:2 %) of 20 ppm on top of the healthy background.
  const inc = { ch4: 17, c2h4: 2.6, c2h2: 0.4 };
  const current: GasPpm = {
    ...BG,
    ch4: BG.ch4 + inc.ch4,
    c2h4: BG.c2h4 + inc.c2h4,
    c2h2: BG.c2h2 + inc.c2h2,
  };

  it('an early T1 increment classifies T1 incrementally, while the cumulative point does not', () => {
    // Cumulative (37, 12.6, 0.7) → 25 % C₂H₄ → T2: the background masks the early T1 (§4.4).
    const r = evaluateDuval(
      { current, baseline: BG, status: 2, rateExceeded: true, abnormalRunSamples: onDelay },
      duval,
    );
    const i = must(r.incremental, 'incremental point');
    expect(i.evaluated).toBe(true);
    expect(i.zone).toBe('T1');
    expectWithin(i.sumPpm, 20, 1e-9, 'incremental sum');
    expectWithin(must(i.pct, 'pct').ch4, 85, 1e-9, 'inc %CH4');
    expectWithin(must(i.pct, 'pct').c2h4, 13, 1e-9, 'inc %C2H4');
    expect(r.cumulative.evaluated).toBe(true);
    expect(r.cumulative.zone).toBe('T2');
    expect(r.cumulative.zone).not.toBe('T1');
  });

  it('per-point sum gate: a small increment (< 10 ppm) is not evaluated; the cumulative one is', () => {
    const small: GasPpm = { ...BG, ch4: BG.ch4 + 4.25, c2h4: BG.c2h4 + 0.65, c2h2: BG.c2h2 + 0.1 };
    const r = evaluateDuval(
      { current: small, baseline: BG, status: 2, rateExceeded: true, abnormalRunSamples: onDelay },
      duval,
    );
    const i = must(r.incremental, 'incremental point');
    expect(i.evaluated).toBe(false);
    expect(i.zone).toBeNull();
    expect(r.cumulative.evaluated).toBe(true);
  });

  it('no episode (baseline null) → no incremental point; healthy cumulative point not evaluated', () => {
    const r = evaluateDuval(
      { current: BG, baseline: null, status: 1, rateExceeded: false, abnormalRunSamples: 0 },
      duval,
    );
    expect(r.incremental).toBeNull();
    expect(r.cumulative.evaluated).toBe(false);
    expect(r.cumulative.zone).toBeNull();
    // The point itself is still computed so the UI can draw the hollow cumulative marker.
    expect(r.cumulative.xy).not.toBeNull();
  });

  it('increments below baseline are clamped, so they never pull the point negative', () => {
    const lower: GasPpm = { ...current, c2h2: 0 }; // C₂H₂ below the 0.3 ppm baseline
    const r = evaluateDuval(
      { current: lower, baseline: BG, status: 2, rateExceeded: true, abnormalRunSamples: onDelay },
      duval,
    );
    const pct = must(must(r.incremental, 'inc').pct, 'pct');
    expect(pct.c2h2).toBe(0);
  });
});
