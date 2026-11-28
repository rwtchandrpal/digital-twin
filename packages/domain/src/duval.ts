/**
 * Duval Triangle 1 (IEC 60599 Annex; architecture §4.4): classifier, projection, zone polygons,
 * the normal-threshold gate and incremental Duval.
 *
 *   s = CH4 + C2H4 + C2H2;  p_i = 100·C_i/s
 *   PD  if pCH4 ≥ 98
 *   T1  if pC2H2 < 4  and pC2H4 < 20
 *   T2  if pC2H2 < 4  and pC2H4 < 50
 *   T3  if pC2H2 < 15 and pC2H4 ≥ 50
 *   D1  if pC2H2 ≥ 13 and pC2H4 < 23
 *   D2  if pC2H2 ≥ 13 and pC2H4 < 40,  or  pC2H2 ≥ 29 and pC2H4 ≥ 40
 *   DT  otherwise
 *   x = pC2H4 + pCH4/2,  y = pCH4·√3/2   (C2H2 bottom-left, C2H4 bottom-right, CH4 top)
 *
 * Gate: (status ≥ 2 or a rate exceedance) for ≥ duval.gate.onDelaySamples consecutive samples,
 * and s ≥ duval.gate.minSumPpm, checked per point (incremental sum for the incremental point,
 * cumulative sum for the cumulative point).
 *
 * Shared with the web app: imports only types plus pure helpers from dga.ts, never config loading.
 */
import type { DgaStatus, DuvalConfig, GasPpm } from './dga.js';
import { incrementalGases, isAbnormal } from './dga.js';

export type DuvalZone = 'PD' | 'T1' | 'T2' | 'T3' | 'D1' | 'D2' | 'DT';
/** (CH₄, C₂H₄, C₂H₂) in percent. */
export type DuvalVertex = readonly [ch4: number, c2h4: number, c2h2: number];

export interface DuvalPct {
  readonly ch4: number;
  readonly c2h4: number;
  readonly c2h2: number;
}
export interface DuvalXY {
  readonly x: number;
  readonly y: number;
}

/**
 * Duval Triangle 1 zone boundaries in percent: IEC 60599 Annex percentages [V], boundary
 * placement [C] (architecture §4.4). These are the standard's geometry, not tuning values, so
 * they live here rather than in config: the web app draws the triangle from DUVAL_ZONES without
 * loading config, and the polygons below must agree with these lines exactly.
 */
export const DUVAL_BOUNDS = Object.freeze({
  /** PD: pCH4 ≥ 98. */
  pdMinCh4: 98,
  /** T1/T2: pC2H2 < 4. */
  thermalMaxC2h2: 4,
  /** T1: pC2H4 < 20. */
  t1MaxC2h4: 20,
  /** T2: pC2H4 < 50; T3: pC2H4 ≥ 50. */
  t2MaxC2h4: 50,
  /** T3: pC2H2 < 15. */
  t3MaxC2h2: 15,
  /** D1/D2: pC2H2 ≥ 13. */
  dMinC2h2: 13,
  /** D1: pC2H4 < 23. */
  d1MaxC2h4: 23,
  /** D2 (lower part): pC2H4 < 40. */
  d2MaxC2h4: 40,
  /** D2 (upper part, pC2H4 ≥ 40): pC2H2 ≥ 29. */
  d2HighMinC2h2: 29,
});

const v = (ch4: number, c2h4: number, c2h2: number): DuvalVertex =>
  Object.freeze([ch4, c2h4, c2h2]);

/** Zone polygons as (CH₄, C₂H₄, C₂H₂) % vertices, §4.4 table. Used by the UI to draw zones. */
export const DUVAL_ZONES: Readonly<Record<DuvalZone, readonly DuvalVertex[]>> = Object.freeze({
  PD: Object.freeze([v(98, 2, 0), v(100, 0, 0), v(98, 0, 2)]),
  T1: Object.freeze([v(98, 0, 2), v(98, 2, 0), v(80, 20, 0), v(76, 20, 4), v(96, 0, 4)]),
  T2: Object.freeze([v(80, 20, 0), v(50, 50, 0), v(46, 50, 4), v(76, 20, 4)]),
  T3: Object.freeze([v(50, 50, 0), v(0, 100, 0), v(0, 85, 15), v(35, 50, 15)]),
  D1: Object.freeze([v(87, 0, 13), v(64, 23, 13), v(0, 23, 77), v(0, 0, 100)]),
  D2: Object.freeze([v(64, 23, 13), v(47, 40, 13), v(31, 40, 29), v(0, 71, 29), v(0, 23, 77)]),
  DT: Object.freeze([
    v(96, 0, 4),
    v(76, 20, 4),
    v(46, 50, 4),
    v(35, 50, 15),
    v(0, 85, 15),
    v(0, 71, 29),
    v(31, 40, 29),
    v(47, 40, 13),
    v(87, 0, 13),
  ]),
});

/** Normalised composition in percent; null when s ≤ 0 or any input is negative / non-finite. */
export function duvalPercent(ch4: number, c2h4: number, c2h2: number): DuvalPct | null {
  if (!(ch4 >= 0 && c2h4 >= 0 && c2h2 >= 0)) return null;
  const s = ch4 + c2h4 + c2h2;
  if (!(s > 0) || !Number.isFinite(s)) return null;
  return { ch4: (100 * ch4) / s, c2h4: (100 * c2h4) / s, c2h2: (100 * c2h2) / s };
}

/** Rule classifier (authoritative on boundaries). Inputs in ppm or %, any scale. */
export function duvalClassify(ch4: number, c2h4: number, c2h2: number): DuvalZone | null {
  const p = duvalPercent(ch4, c2h4, c2h2);
  if (p === null) return null;
  const B = DUVAL_BOUNDS;
  if (p.ch4 >= B.pdMinCh4) return 'PD';
  if (p.c2h2 < B.thermalMaxC2h2 && p.c2h4 < B.t1MaxC2h4) return 'T1';
  if (p.c2h2 < B.thermalMaxC2h2 && p.c2h4 < B.t2MaxC2h4) return 'T2';
  if (p.c2h2 < B.t3MaxC2h2 && p.c2h4 >= B.t2MaxC2h4) return 'T3';
  if (p.c2h2 >= B.dMinC2h2 && p.c2h4 < B.d1MaxC2h4) return 'D1';
  if (
    (p.c2h2 >= B.dMinC2h2 && p.c2h4 < B.d2MaxC2h4) ||
    (p.c2h2 >= B.d2HighMinC2h2 && p.c2h4 >= B.d2MaxC2h4)
  ) {
    return 'D2';
  }
  return 'DT';
}

/** Cartesian plot point: x = pC2H4 + pCH4/2, y = pCH4·√3/2. */
export function duvalXY(ch4: number, c2h4: number, c2h2: number): DuvalXY | null {
  const p = duvalPercent(ch4, c2h4, c2h2);
  if (p === null) return null;
  return { x: p.c2h4 + p.ch4 / 2, y: (p.ch4 * Math.sqrt(3)) / 2 };
}

/**
 * Normal-threshold gate (IEC 60599: interpret only abnormal DGA). `abnormalRunSamples` is the
 * episode's consecutive-abnormal count including the current sample.
 */
export function duvalGate(
  status: DgaStatus,
  rateExceeded: boolean,
  sumPpm: number,
  abnormalRunSamples: number,
  cfg: DuvalConfig,
): boolean {
  return (
    isAbnormal(status, rateExceeded, cfg) &&
    abnormalRunSamples >= cfg.gate.onDelaySamples &&
    sumPpm >= cfg.gate.minSumPpm
  );
}

export interface DuvalPoint {
  /** True when the gate passed for this point and the zone is meaningful. */
  readonly evaluated: boolean;
  readonly sumPpm: number;
  /** Always computed (when s > 0) so the UI can still draw the marker. */
  readonly pct: DuvalPct | null;
  readonly xy: DuvalXY | null;
  /** Null unless evaluated. */
  readonly zone: DuvalZone | null;
}

export interface DuvalInput {
  readonly current: GasPpm;
  /** Open episode's pre-onset baseline, or null when no episode is open. */
  readonly baseline: GasPpm | null;
  readonly status: DgaStatus;
  readonly rateExceeded: boolean;
  readonly abnormalRunSamples: number;
}

export interface DuvalResult {
  readonly cumulative: DuvalPoint;
  /** Null when no episode is open. */
  readonly incremental: DuvalPoint | null;
}

/** Cumulative point always; incremental point while an episode is open. Each gated on its own sum. */
export function evaluateDuval(input: DuvalInput, cfg: DuvalConfig): DuvalResult {
  const point = (g: GasPpm): DuvalPoint => {
    const sumPpm = g.ch4 + g.c2h4 + g.c2h2;
    const evaluated = duvalGate(
      input.status,
      input.rateExceeded,
      sumPpm,
      input.abnormalRunSamples,
      cfg,
    );
    return {
      evaluated,
      sumPpm,
      pct: duvalPercent(g.ch4, g.c2h4, g.c2h2),
      xy: duvalXY(g.ch4, g.c2h4, g.c2h2),
      zone: evaluated ? duvalClassify(g.ch4, g.c2h4, g.c2h2) : null,
    };
  };
  return {
    cumulative: point(input.current),
    incremental:
      input.baseline === null ? null : point(incrementalGases(input.current, input.baseline)),
  };
}
