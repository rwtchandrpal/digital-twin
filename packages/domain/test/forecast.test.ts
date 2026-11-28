/**
 * P1 forecast + derate tests: architecture §4.3 (time-to-limit and load-guide derate).
 * Limits, horizon and tolerance come from config.forecast through loadConfig.
 *
 * Crossing convention matches §4.1 (revised 28 Nov): end time of the first step with θh ≥ limit.
 */
import { describe, expect, it } from 'vitest';
import { forecastTimeToLimits, recommendDerate } from '../src/forecast.js';
import { steadyState, thermalParams, ThermalModel } from '../src/thermal.js';
import { expectWithin, must, tx01 } from './support.js';

const cfg = tx01();
const twin = thermalParams(cfg, 'twin');
const DT_SEC = cfg.sim.clock.maxStepSec;
const BASE_MVA = cfg.assumptions.puBaseMva;
const LIMITS_C = [
  cfg.forecast.limitsC.warning,
  cfg.forecast.limitsC.alarm,
  cfg.forecast.limitsC.critical,
]; // [110, 120, 140], from THERM.HS
const HORIZON_MIN = cfg.forecast.horizonMin; // 360
const DERATE_LIMIT_C = cfg.forecast.derate.limitC; // 110
const DERATE_TOL_MVA = cfg.forecast.derate.toleranceMva; // 0.1
const TOL_MIN = 1;

/** A twin model initialised at steady state for (pu, ambient, fanCmd). */
function modelAt(loadPu: number, ambientC: number, fanCmd: boolean): ThermalModel {
  const m = new ThermalModel(twin);
  m.step({ loadMva: loadPu * BASE_MVA, ambientC, fanCmd }, DT_SEC);
  return m;
}

const minutesTo = (
  res: readonly { limitC: number; minutes: number | null }[],
  limitC: number,
): number | null =>
  must(
    res.find((r) => r.limitC === limitC),
    `limit ${limitC}`,
  ).minutes;

describe('forecastTimeToLimits (§4.3)', () => {
  const opts = (loadPu: number, ambientC: number, horizonMin = HORIZON_MIN) => ({
    loadPu,
    ambientC,
    horizonMin,
    limitsC: LIMITS_C,
    dtSec: DT_SEC,
  });

  it('returns one entry per configured limit, in order (110 / 120 / 140 °C)', () => {
    const res = forecastTimeToLimits(modelAt(0.8, 30, true), opts(0.8, 30));
    expect(res.map((r) => r.limitC)).toEqual(LIMITS_C);
  });

  it('holding 1.3 pu from steady 0.8 pu (ONAF, 30 °C): 110 °C at 12 min, 120 °C at 22 min (§4.1 step table, ±1 min)', () => {
    const res = forecastTimeToLimits(modelAt(0.8, 30, true), opts(1.3, 30));
    expectWithin(minutesTo(res, 110), 12, TOL_MIN, '110 °C');
    expectWithin(minutesTo(res, 120), 22, TOL_MIN, '120 °C');
    // Steady θh at 1.3 pu is 142.0 °C (§4.1), so 140 °C is reached, later than 120 °C.
    const t140 = minutesTo(res, 140);
    expect(t140).not.toBeNull();
    expect(must(t140, '140 °C')).toBeGreaterThan(must(minutesTo(res, 120), '120 °C'));
    expect(must(t140, '140 °C')).toBeLessThanOrEqual(HORIZON_MIN);
  });

  it('no crossing inside the horizon → null (0.8 pu holds at θh 88.2 °C)', () => {
    const res = forecastTimeToLimits(modelAt(0.8, 30, true), opts(0.8, 30));
    for (const r of res) expect(r.minutes).toBeNull();
  });

  it('respects the horizon: 20 min ahead at 1.3 pu sees 110 °C but not 120 °C', () => {
    const res = forecastTimeToLimits(modelAt(0.8, 30, true), opts(1.3, 30, 20));
    expectWithin(minutesTo(res, 110), 12, TOL_MIN, '110 °C');
    expect(minutesTo(res, 120)).toBeNull();
  });

  it('already above a limit → 0 min', () => {
    // Steady 1.3 pu at 30 °C: θh = 142.0 °C (§4.1), above every limit.
    const res = forecastTimeToLimits(modelAt(1.3, 30, true), opts(1.3, 30));
    for (const r of res) expect(r.minutes).toBe(0);
  });

  it('uses the model’s active cooling stage: 85 MVA at 18 °C stays below 110 °C on ONAF but not on ONAN', () => {
    const pu = 85 / BASE_MVA;
    const onaf = forecastTimeToLimits(modelAt(pu, 18, true), opts(pu, 18));
    expect(minutesTo(onaf, 110)).toBeNull();
    // Fans off, same start state reached via ONAF steady state then fan_cmd = false.
    const m = modelAt(pu, 18, true);
    m.step({ loadMva: 85, ambientC: 18, fanCmd: false }, DT_SEC);
    const onan = forecastTimeToLimits(m, opts(pu, 18));
    expect(minutesTo(onan, 110)).not.toBeNull();
  });

  it('does not mutate the live model', () => {
    const m = modelAt(0.8, 30, true);
    const before = { state: m.state, stage: m.stage };
    forecastTimeToLimits(m, opts(1.3, 30));
    expect(m.state).toEqual(before.state);
    expect(m.stage).toBe(before.stage);
  });

  it('throws on an uninitialised model', () => {
    expect(() => forecastTimeToLimits(new ThermalModel(twin), opts(1.0, 30))).toThrow();
  });
});

describe('recommendDerate (§4.3 load guide, bisection to steady θh ≤ 110 °C)', () => {
  const derate = (ambientC: number, conservative: boolean): number =>
    recommendDerate(twin, {
      ambientC,
      limitC: DERATE_LIMIT_C,
      conservative,
      toleranceMva: DERATE_TOL_MVA,
    });

  it('@ 18 °C, normal (ONAF oil): 112.9 MVA (±0.5)', () => {
    expectWithin(derate(18, false), 112.9, 0.5, 'derate normal');
  });

  it('@ 18 °C, cooling suspect (ONAN oil, conservative): 76.7 MVA = 0.77 pu (±0.5)', () => {
    const s = derate(18, true);
    expectWithin(s, 76.7, 0.5, 'derate conservative');
    expect(Math.round((s / BASE_MVA) * 100) / 100).toBe(0.77); // §4.3 / §5 "derate to 0.77 pu"
  });

  it('result satisfies the limit and is the largest such S within the tolerance', () => {
    for (const conservative of [false, true]) {
      const stage = conservative ? 'onan' : 'onaf';
      const s = derate(18, conservative);
      expect(steadyState(twin, s, 18, stage).hotSpotC).toBeLessThanOrEqual(DERATE_LIMIT_C);
      expect(steadyState(twin, s + 2 * DERATE_TOL_MVA, 18, stage).hotSpotC).toBeGreaterThan(
        DERATE_LIMIT_C,
      );
    }
  });

  it('hotter ambient → lower recommendation; conservative is always lower', () => {
    for (const amb of [0, 18, 30, 40]) {
      expect(derate(amb, true)).toBeLessThan(derate(amb, false));
    }
    expect(derate(30, false)).toBeLessThan(derate(18, false));
  });
});
