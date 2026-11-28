/**
 * Shared test support for the P1 domain tests.
 *
 * - `tx01()` loads the real config/tx-01.json through `loadConfig`, so every model parameter in
 *   the tests comes from config, not from literals.
 * - `a3AmbientC` and `weekdayLoadPu` are noise-free test copies of the §5 / A3 profiles. The
 *   simulator owns the real ones (apps/server/sim, P4). They are here only so the §4.1
 *   "normal Nov day" and "overload from 18:00" cases can run inside the pure domain tests.
 */
import { readFileSync } from 'node:fs';
import { loadConfig, type TxConfig } from '../src/config.js';

const CONFIG_PATH = new URL('../../../config/tx-01.json', import.meta.url);

let cached: TxConfig | undefined;

export function tx01(): TxConfig {
  cached ??= loadConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))).config;
  return cached;
}

/** THERM.HS / THERM.TO ladders, in ascending order, read from config.alarms.rules. */
export function setpoints(cfg: TxConfig, ruleId: string): number[] {
  const rule = cfg.alarms.rules.find((r) => r.id === ruleId);
  if (rule === undefined) throw new Error(`no alarm rule ${ruleId} in config`);
  return rule.ladder
    .flatMap((l) => (l.setpoint === undefined ? [] : [l.setpoint]))
    .sort((a, b) => a - b);
}

/**
 * §1.1 A3: mean ± daily amplitude, peak at `ambientPeakHour`. Cosine form, so the peak lands
 * exactly at the peak hour. `hour` is hours since midnight and may exceed 24.
 */
export function a3AmbientC(cfg: TxConfig, hour: number): number {
  const s = cfg.assumptions.site;
  return (
    s.ambientMeanC +
    s.ambientDailyAmplitudeK * Math.cos((2 * Math.PI * (hour - s.ambientPeakHour)) / 24)
  );
}

/** §5 weekday load K(h) in pu, without the AR(1) noise. */
export function weekdayLoadPu(cfg: TxConfig, hour: number): number {
  const l = cfg.sim.load;
  const h = ((hour % 24) + 24) % 24;
  const peak = (p: { amplitudePu: number; centreHour: number; widthH: number }): number =>
    p.amplitudePu * Math.exp(-(((h - p.centreHour) / p.widthH) ** 2));
  return l.basePu + peak(l.morningPeak) + peak(l.eveningPeak);
}

/** mulberry32 seeded PRNG in [0, 1). Test-only copy; the simulator owns the real one (P4). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal via Box–Muller (one value per call; the second is discarded for simplicity). */
export function gaussian(rng: () => number): number {
  const u = 1 - rng(); // (0, 1], so log(u) is finite
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * DGA measurement noise model for the tests (P2 spec clarification, 28 Nov):
 * Gaussian, σ = sim.noise.dgaRelSigma × true value. For C₂H₂, σ is floored at
 * sim.noise.c2h2FloorSigmaPpm. Both come from the §4.4 "±3 %, 0.1 ppm floor" spec read as ±2σ.
 * Clamped at 0 ppm, as an analyser cannot read negative. Test-only copy; P4 owns the real one.
 */
export function noisyPpm(
  cfg: TxConfig,
  trueValuePpm: number,
  rng: () => number,
  isC2h2 = false,
): number {
  const rel = cfg.sim.noise.dgaRelSigma * trueValuePpm;
  const sigma = isC2h2 ? Math.max(rel, cfg.sim.noise.c2h2FloorSigmaPpm) : rel;
  return Math.max(0, trueValuePpm + sigma * gaussian(rng));
}

export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;
/** A realistic sim-time epoch (2026-11-28T00:00Z) so tests exercise large epoch-ms values. */
export const T0_MS = Date.UTC(2026, 10, 28);

/** |actual − expected| ≤ tol, with a readable failure message. */
export function expectWithin(
  actual: number | null | undefined,
  expected: number,
  tol: number,
  label: string,
): void {
  if (actual === null || actual === undefined || !Number.isFinite(actual)) {
    throw new Error(`${label}: expected ${expected} ± ${tol}, got ${String(actual)}`);
  }
  if (Math.abs(actual - expected) > tol) {
    throw new Error(
      `${label}: expected ${expected} ± ${tol}, got ${actual.toFixed(4)} ` +
        `(off by ${(actual - expected).toFixed(4)})`,
    );
  }
}

/** Non-null with a named failure, instead of a `!` assertion. */
export function must<T>(v: T | null | undefined, label: string): T {
  if (v === null || v === undefined)
    throw new Error(`${label}: expected a value, got ${String(v)}`);
  return v;
}

/** `arr.at(i)` (negative counts from the end), non-undefined with a named failure. */
export function at<T>(arr: readonly T[], i: number): T {
  return must(arr.at(i), `element [${i}] of ${arr.length}`);
}
