/**
 * Health index (architecture §4.7, DECISIONS 28 Nov "P3 health-index rules").
 *
 *   HI_raw = 100 · Σ(w_j · s_j) / Σ(4 · w_j)      over the KNOWN factors only
 *   HI     = min(HI_raw, capIfAnyZero) if any known s_j = 0
 *   shown  = HI rounded to 1 decimal; band taken from the rounded value (upper-inclusive)
 *   restricted = caller's stale/quality flag, or any factor never known
 *
 * Also the rolling inputs: 24 h max θh (monotonic deque, exact) and the 7-day % of time with
 * load > overPu (duration-weighted, gap-capped, bounded memory via fixed-width buckets).
 *
 * Pure: every time is sim-time epoch ms passed in.
 */
import {
  LIFE_CODES,
  LOAD_HISTORY_CODES,
  RULE_CODES,
  dgaCodes,
  pdCodes,
  thermalCodes,
  type Codes,
} from './codes.js';
import type { StandardRef } from './alarms.js';
import type { TxConfig } from './config.js';
import { gasBand, type DgaStatus } from './dga.js';
import type { DuvalZone } from './duval.js';

const MS_PER_SEC = 1000;
const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
/**
 * HI is displayed and banded at 1 decimal (DECISIONS 28 Nov "Rounding before banding"). Exported so
 * the web formatter uses the same precision (DECISIONS 29 Nov, P9 e).
 */
export const HI_DECIMALS = 1;
const MAX_SCORE = 4;
/** Deque/bucket arrays are compacted once this many expired entries pile up (housekeeping only). */
const COMPACT_AFTER = 1024;

export type HiFactor = 'dga' | 'thermal' | 'pd' | 'life' | 'load';
export type HiScore = 0 | 1 | 2 | 3 | 4;
export type HiBand = 'Very Good' | 'Good' | 'Fair' | 'Poor' | 'Very Poor';

export interface DgaHiInput {
  readonly status: DgaStatus;
  /** Gated Duval zone (incremental while an episode is open, else cumulative); null if gated off. */
  readonly duvalZone: DuvalZone | null;
  readonly c2h2Ppm: number;
  readonly c2h2SlopePerDay: number | null;
  readonly paperInvolved?: boolean;
}

/** null = never known: the factor is left out of the index and `restricted` is set. */
export interface HiInputs {
  readonly dga: DgaHiInput | null;
  readonly maxHotSpot24hC: number | null;
  readonly pdRatio: number | null;
  readonly lifeConsumedPct: number | null;
  readonly loadAbovePct7d: number | null;
  /** Any input stale or quality-bad (COMMS.STALE or SENSOR.* active). */
  readonly restricted: boolean;
  readonly coolResidualActive?: boolean;
  readonly pdConfirmedByH2?: boolean;
  readonly evidence?: Partial<Readonly<Record<HiFactor, readonly string[]>>>;
}

export interface HiFactorResult {
  readonly factor: HiFactor;
  readonly weight: number;
  readonly score: HiScore | null;
  readonly deficit: number | null;
}

export interface HiFinding extends HiFactorResult {
  readonly codes: Codes;
  readonly standardRef: StandardRef;
  readonly evidence: readonly string[];
  readonly note?: string;
}

export interface HealthIndex {
  /** Rounded to 1 decimal, cap applied; null when no factor is known. */
  readonly hi: number | null;
  /** Unrounded, uncapped weighted sum. */
  readonly hiRaw: number | null;
  readonly band: HiBand | null;
  readonly capped: boolean;
  readonly restricted: boolean;
  readonly factors: readonly HiFactorResult[];
  readonly principalFinding: HiFinding | null;
  readonly findings: readonly HiFinding[];
}

// ---------------------------------------------------------------- factor scores

type Ladder = TxConfig['hi']['scores']['thermal'];
type Breakpoint = Ladder['s4'];

function ladderScore(x: number, l: Pick<Ladder, 's4' | 's3' | 's2' | 's1'>): HiScore {
  const pass = (b: Breakpoint): boolean => (b.op === 'lt' ? x < b.limit : x <= b.limit);
  if (pass(l.s4)) return 4;
  if (pass(l.s3)) return 3;
  if (pass(l.s2)) return 2;
  if (pass(l.s1)) return 1;
  return 0;
}

export const scoreThermal = (maxHotSpotC: number, cfg: TxConfig): HiScore =>
  ladderScore(maxHotSpotC, cfg.hi.scores.thermal);
export const scorePd = (rho: number, cfg: TxConfig): HiScore => ladderScore(rho, cfg.hi.scores.pd);
export const scoreLife = (pct: number, cfg: TxConfig): HiScore =>
  ladderScore(pct, cfg.hi.scores.life);
export const scoreLoad = (pct: number, cfg: TxConfig): HiScore =>
  ladderScore(pct, cfg.hi.scores.load);

/** "Rising" C₂H₂: 24 h OLS slope > dga.c2h2RisingPpmPerDay. Null (too few samples) is not. */
export function c2h2Rising(slopePerDay: number | null, cfg: TxConfig): boolean {
  return slopePerDay !== null && slopePerDay > cfg.dga.c2h2RisingPpmPerDay;
}

/** none/PD/T1/T2 → 0, T3/D1/DT → 1, D2 → 2. */
export function duvalSeverityRank(zone: DuvalZone | null): 0 | 1 | 2 {
  if (zone === 'D2') return 2;
  if (zone === 'T3' || zone === 'D1' || zone === 'DT') return 1;
  return 0;
}

/** §4.7 DGA factor: Status 1/2/3 → 4/3/2; 3 + T3/D1/DT → 1; 3 + D2, or C₂H₂ > L4 and rising → 0. */
export function scoreDga(d: DgaHiInput, cfg: TxConfig): HiScore {
  const c2h2Critical =
    gasBand('c2h2', d.c2h2Ppm, cfg.dga) === 4 && c2h2Rising(d.c2h2SlopePerDay, cfg);
  const rank = duvalSeverityRank(d.duvalZone);
  if ((d.status === 3 && rank === 2) || c2h2Critical) return 0;
  if (d.status === 3) return rank === 1 ? 1 : 2;
  return d.status === 2 ? 3 : 4;
}

// ---------------------------------------------------------------- bands

/** Band for an already-rounded HI; edges per hi.bands (upper-inclusive by config). */
export function hiBand(hi: number, cfg: TxConfig): HiBand {
  const b = cfg.hi.bands;
  const within = (max: number): boolean => (b.upperInclusive ? hi <= max : hi < max);
  if (within(b.veryPoorMax)) return 'Very Poor';
  if (within(b.poorMax)) return 'Poor';
  if (within(b.fairMax)) return 'Fair';
  if (within(b.goodMax)) return 'Good';
  return 'Very Good';
}

/** Round to the display precision, then band, so number and band always agree. */
export function presentHi(raw: number, cfg: TxConfig): { hi: number; band: HiBand } {
  const scale = 10 ** HI_DECIMALS;
  const hi = Math.round(raw * scale) / scale;
  return { hi, band: hiBand(hi, cfg) };
}

// ---------------------------------------------------------------- index

function ruleRef(cfg: TxConfig, ruleId: string): StandardRef {
  const r = cfg.alarms.rules.find((x) => x.id === ruleId);
  if (r === undefined) throw new Error(`config: no alarm rule ${ruleId}`);
  return r.standardRef;
}

const LIFE_REF: StandardRef = {
  id: 'IEC 60076-7',
  clause: 'ageing rate V, loss of life L',
  confidence: 'verified',
};
const LOAD_REF: StandardRef = { id: 'IEC 60076-7', clause: 'loading guide', confidence: 'check' };

export function computeHealthIndex(inputs: HiInputs, cfg: TxConfig): HealthIndex {
  const order = Object.keys(cfg.hi.weights) as HiFactor[];
  const scoreOf = (f: HiFactor): HiScore | null => {
    switch (f) {
      case 'dga':
        return inputs.dga === null ? null : scoreDga(inputs.dga, cfg);
      case 'thermal':
        return inputs.maxHotSpot24hC === null ? null : scoreThermal(inputs.maxHotSpot24hC, cfg);
      case 'pd':
        return inputs.pdRatio === null ? null : scorePd(inputs.pdRatio, cfg);
      case 'life':
        return inputs.lifeConsumedPct === null ? null : scoreLife(inputs.lifeConsumedPct, cfg);
      case 'load':
        return inputs.loadAbovePct7d === null ? null : scoreLoad(inputs.loadAbovePct7d, cfg);
    }
  };
  const factors: HiFactorResult[] = order.map((factor) => {
    const weight = cfg.hi.weights[factor];
    const score = scoreOf(factor);
    return { factor, weight, score, deficit: score === null ? null : weight * (MAX_SCORE - score) };
  });

  const known = factors.filter((f) => f.score !== null);
  const anyUnknown = known.length < factors.length;
  const restricted = inputs.restricted || anyUnknown;
  const findings = factors
    .filter((f) => f.score === null || f.score < MAX_SCORE)
    .map((f) => finding(f, inputs, cfg));

  if (known.length === 0) {
    return {
      hi: null,
      hiRaw: null,
      band: null,
      capped: false,
      restricted,
      factors,
      principalFinding: null,
      findings,
    };
  }
  const num = known.reduce((a, f) => a + f.weight * (f.score as number), 0);
  const den = known.reduce((a, f) => a + MAX_SCORE * f.weight, 0);
  const hiRaw = (100 * num) / den;
  const capped = known.some((f) => f.score === 0);
  const { hi, band } = presentHi(capped ? Math.min(hiRaw, cfg.hi.capIfAnyZero) : hiRaw, cfg);

  // Largest weighted deficit; ties → lower score; then config weight order (stable sort).
  const ranked = findings
    .filter((f) => f.deficit !== null && f.deficit > 0)
    .sort(
      (a, b) =>
        (b.deficit as number) - (a.deficit as number) || (a.score as number) - (b.score as number),
    );
  return {
    hi,
    hiRaw,
    band,
    capped,
    restricted,
    factors,
    principalFinding: ranked[0] ?? null,
    findings,
  };
}

function finding(f: HiFactorResult, inputs: HiInputs, cfg: TxConfig): HiFinding {
  const evidence = [...(inputs.evidence?.[f.factor] ?? [])];
  let codes: Codes;
  let standardRef: StandardRef;
  switch (f.factor) {
    case 'dga': {
      const d = inputs.dga;
      codes =
        d === null
          ? (RULE_CODES['DGA.STATUS'] as Codes)
          : dgaCodes(d.status, d.duvalZone, d.paperInvolved === true);
      standardRef = d?.duvalZone ? cfg.duval.standardRef : ruleRef(cfg, 'DGA.STATUS');
      if (d !== null) {
        evidence.push(`DGA status ${d.status}${d.duvalZone ? `, Duval ${d.duvalZone}` : ''}`);
        if (d.paperInvolved) evidence.push('PAPER_INVOLVED: CO₂/CO below limit with CO rising');
      }
      break;
    }
    case 'thermal':
      codes = thermalCodes(RULE_CODES['THERM.HS'] as Codes, inputs.coolResidualActive === true);
      standardRef = ruleRef(cfg, 'THERM.HS');
      if (inputs.maxHotSpot24hC !== null)
        evidence.push(
          `max hot spot ${cfg.hi.scores.thermal.windowH} h: ${inputs.maxHotSpot24hC.toFixed(1)} °C`,
        );
      if (inputs.coolResidualActive)
        evidence.push('COOL.RESIDUAL active: measured hot spot above model');
      break;
    case 'pd':
      codes = pdCodes(inputs.pdConfirmedByH2 === true);
      standardRef = ruleRef(cfg, 'PD.LEVEL');
      if (inputs.pdRatio !== null) evidence.push(`PD ratio ρ = ${inputs.pdRatio.toFixed(2)}`);
      if (inputs.pdConfirmedByH2)
        evidence.push('PD_CONFIRMED_BY_H2: H₂ slope above its rate limit');
      break;
    case 'life':
      codes = LIFE_CODES;
      standardRef = LIFE_REF;
      if (inputs.lifeConsumedPct !== null)
        evidence.push(`life consumed ${inputs.lifeConsumedPct.toFixed(1)} %`);
      break;
    case 'load':
      codes = LOAD_HISTORY_CODES;
      standardRef = LOAD_REF;
      if (inputs.loadAbovePct7d !== null)
        evidence.push(
          `${inputs.loadAbovePct7d.toFixed(2)} % of ${cfg.hi.scores.load.windowDays} d above ${cfg.hi.scores.load.overPu} pu`,
        );
      break;
  }
  return {
    ...f,
    codes,
    standardRef,
    evidence,
    ...(f.score === null ? { note: 'no data: factor excluded from the HI' } : {}),
  };
}

// ---------------------------------------------------------------- rolling helpers

/** Max over (now − windowMs, now], exact, O(1) amortised per push (monotonic deque). */
export class RollingMax {
  private ts: number[] = [];
  private vs: number[] = [];
  private head = 0;
  private lastTsMs: number | null = null;

  constructor(private readonly windowMs: number) {}

  static fromConfig(cfg: TxConfig): RollingMax {
    return new RollingMax(cfg.hi.scores.thermal.windowH * MS_PER_HOUR);
  }

  get size(): number {
    return this.ts.length - this.head;
  }

  push(tsMs: number, value: number): void {
    while (this.ts.length > this.head && (this.vs[this.vs.length - 1] as number) <= value) {
      this.ts.pop();
      this.vs.pop();
    }
    this.ts.push(tsMs);
    this.vs.push(value);
    this.lastTsMs = tsMs;
    this.expire(tsMs);
  }

  /** Max in (now − window, now]; now defaults to the latest push. */
  max(nowMs?: number): number | null {
    const now = nowMs ?? this.lastTsMs;
    if (now === null) return null;
    for (let i = this.head; i < this.ts.length; i++) {
      if ((this.ts[i] as number) > now - this.windowMs) return this.vs[i] as number;
    }
    return null;
  }

  private expire(nowMs: number): void {
    while (this.head < this.ts.length && (this.ts[this.head] as number) <= nowMs - this.windowMs)
      this.head++;
    if (this.head > COMPACT_AFTER && this.head * 2 > this.ts.length) {
      this.ts = this.ts.slice(this.head);
      this.vs = this.vs.slice(this.head);
      this.head = 0;
    }
  }
}

export interface TimeAboveOptions {
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly maxSampleGapMs: number;
  readonly thresholdPu: number;
}

/**
 * % of covered time in (now − window, now] with load > threshold. Sample i covers
 * min(tᵢ − tᵢ₋₁, maxSampleGap); its whole duration goes to the bucket of tᵢ.
 */
export class TimeAboveCounter {
  private starts: number[] = [];
  private totals: number[] = [];
  private aboves: number[] = [];
  private head = 0;
  private totalMs = 0;
  private aboveMs = 0;
  private prevTsMs: number | null = null;

  constructor(private readonly o: TimeAboveOptions) {}

  static fromConfig(cfg: TxConfig): TimeAboveCounter {
    const l = cfg.hi.scores.load;
    return new TimeAboveCounter({
      windowMs: l.windowDays * MS_PER_DAY,
      bucketMs: l.bucketMin * MS_PER_MIN,
      maxSampleGapMs: l.maxSampleGapS * MS_PER_SEC,
      thresholdPu: l.overPu,
    });
  }

  get bucketCount(): number {
    return this.starts.length - this.head;
  }

  push(tsMs: number, loadPu: number): void {
    const durMs =
      this.prevTsMs === null ? 0 : Math.min(tsMs - this.prevTsMs, this.o.maxSampleGapMs);
    this.prevTsMs = tsMs;
    const above = loadPu > this.o.thresholdPu ? durMs : 0;
    const start = Math.floor(tsMs / this.o.bucketMs) * this.o.bucketMs;
    const last = this.starts.length - 1;
    if (last >= this.head && this.starts[last] === start) {
      this.totals[last] = (this.totals[last] as number) + durMs;
      this.aboves[last] = (this.aboves[last] as number) + above;
    } else {
      this.starts.push(start);
      this.totals.push(durMs);
      this.aboves.push(above);
    }
    this.totalMs += durMs;
    this.aboveMs += above;
    this.expire(tsMs);
  }

  /** null until some duration is covered. */
  pctAbove(nowMs?: number): number | null {
    if (nowMs !== undefined) this.expire(nowMs);
    return this.totalMs > 0 ? (100 * this.aboveMs) / this.totalMs : null;
  }

  private expire(nowMs: number): void {
    // A bucket is gone once its end is at or before now − window (all its samples expired).
    while (
      this.head < this.starts.length &&
      (this.starts[this.head] as number) + this.o.bucketMs <= nowMs - this.o.windowMs
    ) {
      this.totalMs -= this.totals[this.head] as number;
      this.aboveMs -= this.aboves[this.head] as number;
      this.head++;
    }
    if (this.head > COMPACT_AFTER && this.head * 2 > this.starts.length) {
      this.starts = this.starts.slice(this.head);
      this.totals = this.totals.slice(this.head);
      this.aboves = this.aboves.slice(this.head);
      this.head = 0;
    }
  }
}
