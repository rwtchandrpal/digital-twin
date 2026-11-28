/**
 * Dissolved gas analysis: detection side (architecture §4.4).
 *
 *   Level bands L1–L4 per gas (arXiv 2504.15310 [V]); edges from dga.bandsPpm, inclusivity from
 *     dga.bandBoundaryInclusive (DECISIONS 28 Nov: x ≥ l2From → L2, x ≥ l3From → L3, x > l4Above → L4).
 *   Rates: least-squares slope over the last olsWindowH (≥ olsMinSamples samples), in ppm/day.
 *     An exceedance is slope > +limit (rising gas only).
 *   C₂H₂: rise ≥ consecutiveRisePpm between consecutive samples, or > absoluteAbovePpm.
 *   Status (IEEE C57.104-2019-style [C], L1/L3 as proxies for Tables 1/2):
 *     3: any gas above L3, or (above L1 and a rate exceedance), or any C₂H₂ rise
 *     2: any gas above L1, or a rate exceedance with every gas in L1 [D] (P2 clarification)
 *     1: otherwise
 *   Episode: opens after duval.gate.onDelaySamples consecutive abnormal samples (onset = the first
 *     of them); closes after duval.episode.closeAfterNormalH of normal samples (sim time).
 *   Baseline: per-gas median over [onset − baseline.windowDays, onset). Increments clamped ≥ 0.
 *   CO₂/CO: incremental while an episode is open, cumulative otherwise (DECISIONS 28 Nov).
 *
 * Units: timestamps are sim-time epoch ms; slopes are ppm/day, converted from ms in one place
 * (`olsSlopePerDay`). Pure: no I/O, no clock, no randomness.
 */
import type { TxConfig } from './config.js';
import { median } from './stats.js';

export type DgaConfig = TxConfig['dga'];
export type DuvalConfig = TxConfig['duval'];

export const GASES = ['h2', 'ch4', 'c2h6', 'c2h4', 'c2h2', 'co', 'co2'] as const;
export type Gas = (typeof GASES)[number];
/** Gases with an L1–L4 level band (§4.4 table). */
export const BANDED_GASES = ['h2', 'ch4', 'c2h6', 'c2h4', 'c2h2'] as const;
export type BandedGas = (typeof BANDED_GASES)[number];
/** Gases with a rate limit (§4.4 rates). */
export const RATE_GASES = ['h2', 'ch4', 'c2h6', 'c2h4', 'co'] as const;
export type RateGas = (typeof RATE_GASES)[number];

export type GasPpm = { readonly [G in Gas]: number };
export type GasRates = { readonly [G in RateGas]: number | null };
export type Band = 1 | 2 | 3 | 4;
export type DgaStatus = 1 | 2 | 3;

export interface TimedPpm {
  readonly tsMs: number;
  readonly ppm: number;
}
export interface DgaSample {
  readonly tsMs: number;
  readonly ppm: GasPpm;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

// ---------------------------------------------------------------- bands

/** L1–L4 for one gas. `inclusive` → the edge value itself belongs to the higher band. */
export function gasBand(gas: BandedGas, ppm: number, cfg: DgaConfig): Band {
  const b = cfg.bandsPpm[gas];
  const inc = cfg.bandBoundaryInclusive;
  const reaches = (edge: number, inclusive: boolean): boolean =>
    inclusive ? ppm >= edge : ppm > edge;
  if (reaches(b.l4Above, inc.l4Above)) return 4;
  if (reaches(b.l3From, inc.l3From)) return 3;
  if (reaches(b.l2From, inc.l2From)) return 2;
  return 1;
}

// ---------------------------------------------------------------- rates

/**
 * Least-squares slope in ppm/day over the window (nowMs − olsWindowH, nowMs].
 * `nowMs` defaults to the latest sample. Returns null with fewer than olsMinSamples in the window.
 * Times are taken relative to nowMs and centred, so large epoch-ms values lose no precision.
 */
export function olsSlopePerDay(
  samples: readonly TimedPpm[],
  rate: DgaConfig['rate'],
  nowMs?: number,
): number | null {
  if (samples.length === 0) return null;
  const endMs = nowMs ?? Math.max(...samples.map((s) => s.tsMs));
  const windowMs = rate.olsWindowH * MS_PER_HOUR;
  const inWindow = samples.filter((s) => s.tsMs > endMs - windowMs && s.tsMs <= endMs);
  const n = inWindow.length;
  if (n < rate.olsMinSamples) return null;

  const tDays = inWindow.map((s) => (s.tsMs - endMs) / MS_PER_DAY); // the one ms → day conversion
  let tSum = 0;
  let ySum = 0;
  for (let i = 0; i < n; i++) {
    tSum += tDays[i] as number;
    ySum += (inWindow[i] as TimedPpm).ppm;
  }
  const tMean = tSum / n;
  const yMean = ySum / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dt = (tDays[i] as number) - tMean;
    sxx += dt * dt;
    sxy += dt * ((inWindow[i] as TimedPpm).ppm - yMean);
  }
  return sxx > 0 ? sxy / sxx : null;
}

/** OLS slope per rated gas from DGA history. */
export function gasRates(history: readonly DgaSample[], cfg: DgaConfig, nowMs?: number): GasRates {
  const slope = (g: RateGas): number | null =>
    olsSlopePerDay(
      history.map((s) => ({ tsMs: s.tsMs, ppm: s.ppm[g] })),
      cfg.rate,
      nowMs,
    );
  return {
    h2: slope('h2'),
    ch4: slope('ch4'),
    c2h6: slope('c2h6'),
    c2h4: slope('c2h4'),
    co: slope('co'),
  };
}

/** Gases whose slope is above +limit. Falling gas and null (too few samples) never count. */
export function rateExceedances(rates: GasRates, cfg: DgaConfig): RateGas[] {
  return RATE_GASES.filter((g) => {
    const r = rates[g];
    return r !== null && r > cfg.rate.limitsPpmPerDay[g];
  });
}

// ---------------------------------------------------------------- C₂H₂ + status

/** C₂H₂ rule: consecutive rise ≥ consecutiveRisePpm, or level > absoluteAbovePpm. */
export function c2h2Check(prevPpm: number | null, curPpm: number, cfg: DgaConfig): boolean {
  const rule = cfg.c2h2Rule;
  const rise = prevPpm !== null && curPpm - prevPpm >= rule.consecutiveRisePpm;
  return rise || curPpm > rule.absoluteAbovePpm;
}

/** IEEE C57.104-2019-style status 1 | 2 | 3 (§4.4, plus the [D] L1 + rate → 2 clarification). */
export function dgaStatus(
  ppm: GasPpm,
  rates: GasRates,
  c2h2Rise: boolean,
  cfg: DgaConfig,
): DgaStatus {
  const worst = Math.max(...BANDED_GASES.map((g) => gasBand(g, ppm[g], cfg)));
  const rateExceeded = rateExceedances(rates, cfg).length > 0;
  if (c2h2Rise || worst === 4 || (worst >= 2 && rateExceeded)) return 3;
  // TODO(P3): whether DGA.STATUS raises at Status 2 from rate alone is an alarm-budget decision.
  if (worst >= 2 || rateExceeded) return 2;
  return 1;
}

// ---------------------------------------------------------------- baseline + increments

/** Per-gas median over [onsetMs − windowDays, onsetMs); null if no sample is in the window. */
export function baselineMedian(
  history: readonly DgaSample[],
  onsetMs: number,
  cfg: DuvalConfig,
): GasPpm | null {
  const fromMs = onsetMs - cfg.baseline.windowDays * MS_PER_DAY;
  const win = history.filter((s) => s.tsMs >= fromMs && s.tsMs < onsetMs);
  if (win.length === 0) return null;
  const med = (g: Gas): number => median(win.map((s) => s.ppm[g])) as number;
  return {
    h2: med('h2'),
    ch4: med('ch4'),
    c2h6: med('c2h6'),
    c2h4: med('c2h4'),
    c2h2: med('c2h2'),
    co: med('co'),
    co2: med('co2'),
  };
}

/** current − baseline per gas, clamped at ≥ 0. */
export function incrementalGases(current: GasPpm, baseline: GasPpm): GasPpm {
  const d = (g: Gas): number => Math.max(0, current[g] - baseline[g]);
  return {
    h2: d('h2'),
    ch4: d('ch4'),
    c2h6: d('c2h6'),
    c2h4: d('c2h4'),
    c2h2: d('c2h2'),
    co: d('co'),
    co2: d('co2'),
  };
}

// ---------------------------------------------------------------- episode

export interface EpisodeState {
  readonly open: boolean;
  /** First sample of the run that opened the episode; the baseline window ends here. */
  readonly onsetMs: number | null;
  /** Consecutive abnormal samples up to and including the latest one. */
  readonly abnormalRunSamples: number;
  readonly runStartMs: number | null;
  /** First normal sample since the last abnormal one, while open. */
  readonly normalSinceMs: number | null;
}

export const EPISODE_IDLE: EpisodeState = Object.freeze({
  open: false,
  onsetMs: null,
  abnormalRunSamples: 0,
  runStartMs: null,
  normalSinceMs: null,
});

export interface EpisodeObservation {
  readonly tsMs: number;
  readonly status: DgaStatus;
  readonly rateExceeded: boolean;
}

/** Abnormal = the episode-open (and Duval gate) condition: status ≥ N, or a rate exceedance. */
export function isAbnormal(status: DgaStatus, rateExceeded: boolean, cfg: DuvalConfig): boolean {
  const e = cfg.episode;
  return status >= e.openOnStatusAtLeast || (e.openOnRateExceedance && rateExceeded);
}

/** Advance the episode by one applied DGA sample (sim time). */
export function episodeStep(
  state: EpisodeState,
  obs: EpisodeObservation,
  cfg: DuvalConfig,
): EpisodeState {
  if (isAbnormal(obs.status, obs.rateExceeded, cfg)) {
    const run = state.abnormalRunSamples + 1;
    const runStartMs = state.runStartMs ?? obs.tsMs;
    const opens = !state.open && run >= cfg.gate.onDelaySamples;
    return {
      open: state.open || opens,
      onsetMs: opens ? runStartMs : state.onsetMs,
      abnormalRunSamples: run,
      runStartMs,
      normalSinceMs: null,
    };
  }

  const normal = obs.status === 1 && !obs.rateExceeded;
  const normalSinceMs = state.open && normal ? (state.normalSinceMs ?? obs.tsMs) : null;
  const closeMs = cfg.episode.closeAfterNormalH * MS_PER_HOUR;
  if (state.open && normalSinceMs !== null && obs.tsMs - normalSinceMs >= closeMs) {
    return EPISODE_IDLE;
  }
  return {
    open: state.open,
    onsetMs: state.onsetMs,
    abnormalRunSamples: 0,
    runStartMs: null,
    normalSinceMs,
  };
}

// ---------------------------------------------------------------- CO₂/CO

export interface Co2CoResult {
  /** CO₂/CO on the stated basis; null when the CO term is ≤ 0. */
  readonly ratio: number | null;
  readonly basis: 'incremental' | 'cumulative';
  readonly code: 'PAPER_INVOLVED' | null;
}

/**
 * PAPER_INVOLVED when CO₂/CO < co2CoBelow and the CO 24 h OLS slope > coRisingAbovePpmPerDay.
 * `baseline` is the open episode's pre-onset baseline (incremental basis), or null (cumulative).
 */
export function co2CoRatio(
  current: GasPpm,
  baseline: GasPpm | null,
  coSlopePerDay: number | null,
  cfg: DgaConfig,
): Co2CoResult {
  const basis = baseline === null ? 'cumulative' : 'incremental';
  const gas = baseline === null ? current : incrementalGases(current, baseline);
  const ratio = gas.co > 0 ? gas.co2 / gas.co : null;
  const pi = cfg.paperInvolvement;
  const flagged =
    ratio !== null &&
    ratio < pi.co2CoBelow &&
    coSlopePerDay !== null &&
    coSlopePerDay > pi.coRisingAbovePpmPerDay;
  return { ratio, basis, code: flagged ? 'PAPER_INVOLVED' : null };
}
