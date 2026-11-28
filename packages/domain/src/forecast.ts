/**
 * Time-to-limit forecast and derate recommendation (architecture §4.3).
 *
 * - Forecast: run a copy of the twin forward holding the current load and ambient, in the
 *   model's active cooling stage. A crossing is the end time of the first step at which
 *   θh ≥ limit (§4.1 test conventions); 0 if already at or above the limit.
 * - Derate: bisection for the largest S whose steady θh ≤ limit at the given ambient. ONAF oil
 *   parameters normally; ONAN oil parameters when cooling is suspect (conservative).
 *
 * Pure. Limits, horizon, step and tolerance are passed in from config by the caller.
 */
import { steadyState, step, type ThermalModel, type ThermalParams } from './thermal.js';

export interface ForecastOptions {
  readonly loadPu: number;
  readonly ambientC: number;
  readonly horizonMin: number;
  readonly limitsC: readonly number[];
  readonly dtSec: number;
}

export interface LimitForecast {
  readonly limitC: number;
  /** Sim minutes from now until θh ≥ limitC, or null if not reached within the horizon. */
  readonly minutes: number | null;
}

export function forecastTimeToLimits(model: ThermalModel, opts: ForecastOptions): LimitForecast[] {
  const s0 = model.state;
  if (s0 === null) throw new Error('forecastTimeToLimits: thermal model is not initialised');
  const params = model.params;
  const loadMva = opts.loadPu * params.puBaseMva;
  const inputs = { loadMva, ambientC: opts.ambientC, stage: model.stage };

  const minutes = new Map<number, number | null>(
    opts.limitsC.map((l) => [l, s0.hotSpotC >= l ? 0 : null]),
  );
  const n = Math.round((opts.horizonMin * 60) / opts.dtSec);
  let s = s0;
  for (let i = 1; i <= n; i++) {
    if ([...minutes.values()].every((m) => m !== null)) break;
    s = step(s, inputs, opts.dtSec, params);
    const tMin = (i * opts.dtSec) / 60;
    for (const l of opts.limitsC) {
      if (minutes.get(l) === null && s.hotSpotC >= l) minutes.set(l, tMin);
    }
  }
  return opts.limitsC.map((limitC) => ({ limitC, minutes: minutes.get(limitC) ?? null }));
}

export interface DerateOptions {
  readonly ambientC: number;
  readonly limitC: number;
  /** Cooling fault suspected → assume ONAN oil parameters. */
  readonly conservative: boolean;
  readonly toleranceMva: number;
}

/** Largest load (MVA) whose steady-state hot spot is ≤ limitC, to within toleranceMva. */
export function recommendDerate(params: ThermalParams, opts: DerateOptions): number {
  const stage = opts.conservative ? 'onan' : 'onaf';
  const ok = (mva: number): boolean =>
    steadyState(params, mva, opts.ambientC, stage).hotSpotC <= opts.limitC;
  if (!ok(0)) return 0;
  // Bracket: grow the upper bound from the ONAF rating until it violates the limit.
  let lo = 0;
  let hi = params.ratingMva.onaf;
  while (ok(hi)) {
    lo = hi;
    hi *= 2;
  }
  while (hi - lo > opts.toleranceMva) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
