/**
 * P1 thermal tests: architecture §4.1 (IEC 60076-7 differential method, two-stage cooling).
 *
 * Every model parameter is read from config/tx-01.json through loadConfig. Literals in this file
 * are either test-case inputs (loads, ambients, durations named in the §4.1 table) or expected
 * values copied from the §4.1 [✓ calc] table.
 *
 * Test conventions (§4.1 "Test conventions" [revised 28 Nov, independent re-implementation]):
 * - Physics step dtSec = config.sim.clock.maxStepSec (60 s).
 * - A run starts from the steady state at its initial conditions.
 * - A "crossing at t min" is the end time of the first step at which θh ≥ threshold.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  steadyState,
  step,
  thermalParams,
  ThermalModel,
  type CoolingStage,
  type ThermalParams,
  type ThermalState,
} from '../src/thermal.js';
import { a3AmbientC, expectWithin, must, setpoints, tx01, weekdayLoadPu } from './support.js';

const cfg = tx01();
const twin = thermalParams(cfg, 'twin');
const plant = thermalParams(cfg, 'plant');
const DT_SEC = cfg.sim.clock.maxStepSec;
const BASE_MVA = cfg.assumptions.puBaseMva;
const HS_LADDER = setpoints(cfg, 'THERM.HS'); // [98, 110, 120, 140]
const TO_LADDER = setpoints(cfg, 'THERM.TO'); // [95, 105, 115]

/** §4.1 table tolerances, per implementation_plan P1: ±0.2 °C or ±1 min. Fan failure: ±0.3 K. */
const TOL_C = 0.2;
const TOL_MIN = 1;
const TOL_RESIDUAL_K = 0.3;

const mva = (pu: number): number => pu * BASE_MVA;

interface Inputs {
  loadMva: number;
  ambientC: number;
  stage: CoolingStage;
}

/** Run `minutes` of sim time from `s0`; `inputsAt(tMin)` gives inputs for the step starting at tMin. */
function run(
  s0: ThermalState,
  params: ThermalParams,
  inputsAt: (tMin: number) => Inputs,
  dtSec: number,
  minutes: number,
  onStep?: (tEndMin: number, s: ThermalState) => void,
): ThermalState {
  const n = Math.round((minutes * 60) / dtSec);
  let s = s0;
  for (let i = 1; i <= n; i++) {
    s = step(s, inputsAt(((i - 1) * dtSec) / 60), dtSec, params);
    onStep?.((i * dtSec) / 60, s);
  }
  return s;
}

/** First step-end time (min) at which θh ≥ limit, for each limit; null if never in the run. */
function crossings(
  s0: ThermalState,
  params: ThermalParams,
  inputsAt: (tMin: number) => Inputs,
  minutes: number,
  limits: readonly number[],
): { at: Map<number, number | null>; end: ThermalState } {
  const at = new Map<number, number | null>(limits.map((l) => [l, null]));
  const end = run(s0, params, inputsAt, DT_SEC, minutes, (t, s) => {
    for (const l of limits) if (at.get(l) === null && s.hotSpotC >= l) at.set(l, t);
  });
  return { at, end };
}

const constInputs = (loadMva: number, ambientC: number, stage: CoolingStage) => (): Inputs => ({
  loadMva,
  ambientC,
  stage,
});

// ------------------------------------------------------------------------------------------------

describe('thermalParams: parameters come from config', () => {
  it('twin and plant parameter sets are read from config.thermal (§4.1 parameter table)', () => {
    expect(twin.tauWMin).toBe(cfg.thermal.twin.tauWMin);
    expect(twin.stages.onaf.tauOMin).toBe(cfg.thermal.twin.stages.onaf.tauOMin);
    expect(plant.stages.onan.tauOMin).toBe(cfg.thermal.plant.stages.onan.tauOMin);
    expect(plant.dThetaHrK).toBe(cfg.thermal.plant.dThetaHrK);
  });

  it('stage ratings come from the nameplate (ONAN 60 MVA, ONAF 100 MVA, §1.1 A1)', () => {
    expect(twin.ratingMva.onan).toBe(cfg.assumptions.nameplate.ratingOnanMva);
    expect(twin.ratingMva.onaf).toBe(cfg.assumptions.nameplate.ratingOnafMva);
  });
});

describe('steadyState (§4.1 table: steady K = 0.8 / 1.0 / 1.3, ONAF, θa = 30 °C)', () => {
  const cases = [
    { k: 0.8, topOil: 68.7, hotSpot: 88.2 },
    { k: 1.0, topOil: 82.0, hotSpot: 108.0 },
    { k: 1.3, topOil: 105.4, hotSpot: 142.0 },
  ];
  for (const c of cases) {
    it(`K = ${c.k}: θo ${c.topOil} °C, θh ${c.hotSpot} °C (±${TOL_C})`, () => {
      const s = steadyState(twin, mva(c.k), 30, 'onaf');
      expectWithin(s.topOilC, c.topOil, TOL_C, 'θo');
      expectWithin(s.hotSpotC, c.hotSpot, TOL_C, 'θh');
    });
  }

  it('θh = θo + Δθh1 − Δθh2 (§4.1)', () => {
    const s = steadyState(twin, mva(1.0), 30, 'onaf');
    expect(s.hotSpotC).toBeCloseTo(s.topOilC + s.dThetaH1K - s.dThetaH2K, 9);
  });

  it('is a fixed point of step (initialised at steady state, nothing drifts)', () => {
    for (const stage of ['onan', 'onaf'] as const) {
      const s0 = steadyState(twin, mva(0.7), 18, stage);
      const s1 = run(s0, twin, constInputs(mva(0.7), 18, stage), DT_SEC, 120);
      expect(s1.topOilC).toBeCloseTo(s0.topOilC, 9);
      expect(s1.hotSpotC).toBeCloseTo(s0.hotSpotC, 9);
    }
  });

  it('two-stage: oil side uses the active stage rating (Ks = S / S_stage)', () => {
    // At each stage's own rating Ks = 1, so the top-oil rise equals that stage's Δθor.
    const onan = steadyState(twin, twin.ratingMva.onan, 30, 'onan');
    const onaf = steadyState(twin, twin.ratingMva.onaf, 30, 'onaf');
    expect(onan.topOilC - 30).toBeCloseTo(twin.stages.onan.dThetaOrK, 9);
    expect(onaf.topOilC - 30).toBeCloseTo(twin.stages.onaf.dThetaOrK, 9);
    // Same load, fans off → hotter oil.
    expect(steadyState(twin, mva(0.85), 18, 'onan').topOilC).toBeGreaterThan(
      steadyState(twin, mva(0.85), 18, 'onaf').topOilC,
    );
  });

  it('two-stage: winding gradient always uses K = S / 100 MVA, in both stages', () => {
    for (const pu of [0.4, 0.85, 1.0, 1.3]) {
      const onan = steadyState(twin, mva(pu), 18, 'onan');
      const onaf = steadyState(twin, mva(pu), 18, 'onaf');
      const expectedGradient = twin.dThetaHrK * (mva(pu) / twin.ratingMva.onaf) ** twin.y;
      expect(onan.hotSpotC - onan.topOilC).toBeCloseTo(expectedGradient, 9);
      expect(onaf.hotSpotC - onaf.topOilC).toBeCloseTo(expectedGradient, 9);
    }
  });
});

describe('step: dynamic cases from the §4.1 table', () => {
  it('step 0.8 → 1.3 pu (ONAF, 30 °C): θh crosses 98 / 110 / 120 °C at 5 / 12 / 22 min (±1 min)', () => {
    const s0 = steadyState(twin, mva(0.8), 30, 'onaf');
    const { at } = crossings(s0, twin, constInputs(mva(1.3), 30, 'onaf'), 120, [98, 110, 120]);
    expectWithin(at.get(98), 5, TOL_MIN, '98 °C crossing');
    expectWithin(at.get(110), 12, TOL_MIN, '110 °C crossing');
    expectWithin(at.get(120), 22, TOL_MIN, '120 °C crossing');
  });

  it('step 0.8 → 1.3 pu: after 120 min θh = 138.1 °C, θo = 98.1 °C (±0.2)', () => {
    const s0 = steadyState(twin, mva(0.8), 30, 'onaf');
    const end = run(s0, twin, constInputs(mva(1.3), 30, 'onaf'), DT_SEC, 120);
    expectWithin(end.hotSpotC, 138.1, TOL_C, 'θh(120 min)');
    expectWithin(end.topOilC, 98.1, TOL_C, 'θo(120 min)');
  });

  it('normal Nov weekday, twin, fans always on (§5 load, A3 ambient): peak θh 88.7 °C (±0.2), zero thermal alarms', () => {
    // Three warm-up days to reach the periodic state, then measure day 4.
    const atMin = (tMin: number): Inputs => {
      const h = tMin / 60;
      return { loadMva: mva(weekdayLoadPu(cfg, h)), ambientC: a3AmbientC(cfg, h), stage: 'onaf' };
    };
    const s0 = steadyState(twin, atMin(0).loadMva, atMin(0).ambientC, 'onaf');
    let peakHotSpot = -Infinity;
    let peakTopOil = -Infinity;
    run(s0, twin, atMin, DT_SEC, 4 * 1440, (t, s) => {
      if (t > 3 * 1440) {
        peakHotSpot = Math.max(peakHotSpot, s.hotSpotC);
        peakTopOil = Math.max(peakTopOil, s.topOilC);
      }
    });
    expectWithin(peakHotSpot, 88.7, TOL_C, 'peak θh');
    expect(peakHotSpot).toBeLessThan(must(HS_LADDER[0], 'THERM.HS lowest setpoint')); // below THERM.HS info (98)
    expect(peakTopOil).toBeLessThan(must(TO_LADDER[0], 'THERM.TO lowest setpoint')); // below THERM.TO warning (95)
  });

  it('normal Nov weekday, twin with the 65/50 °C fan controller: peak θh 93.4 °C (±0.2), zero thermal alarms [revised 28 Nov]', () => {
    // Hysteresis from config.thermal.fanController, driven off the twin's own top oil, applied
    // through ThermalModel's fan_cmd so the stage switches without a state reset.
    const fan = cfg.thermal.fanController;
    const m = new ThermalModel(twin);
    m.step(
      { loadMva: mva(weekdayLoadPu(cfg, 0)), ambientC: a3AmbientC(cfg, 0), fanCmd: true },
      DT_SEC,
    );
    let fanCmd = true;
    let peakHotSpot = -Infinity;
    let peakTopOil = -Infinity;
    const steps = (4 * 1440 * 60) / DT_SEC;
    for (let i = 0; i < steps; i++) {
      const topOil = must(m.state, 'model state').topOilC;
      if (topOil >= fan.onTopOilC) fanCmd = true;
      else if (topOil <= fan.offTopOilC) fanCmd = false;
      const h = (i * DT_SEC) / 3600;
      const s = m.step(
        { loadMva: mva(weekdayLoadPu(cfg, h)), ambientC: a3AmbientC(cfg, h), fanCmd },
        DT_SEC,
      ).state;
      if (h >= 3 * 24) {
        peakHotSpot = Math.max(peakHotSpot, s.hotSpotC);
        peakTopOil = Math.max(peakTopOil, s.topOilC);
      }
    }
    expectWithin(peakHotSpot, 93.4, TOL_C, 'peak θh with controller');
    expect(peakHotSpot).toBeLessThan(must(HS_LADDER[0], 'THERM.HS lowest setpoint'));
    expect(peakTopOil).toBeLessThan(must(TO_LADDER[0], 'THERM.TO lowest setpoint'));
  });

  it('overload 1.40 pu from 18:00 (A3 ambient, ONAF): 98 / 110 / 120 / 140 °C at 12 / 19 / 30 / 146 min [revised 28 Nov]', () => {
    const startHour = must(cfg.seed.incidents[0], 'seed overload incident').startHour; // 18:00
    const overloadPu = cfg.sim.scenarios.OVERLOAD.loadPu.default; // 1.4
    // §4.1 conditions: initial steady state at K(18:00) = 0.602 pu and θa = 21.95 °C.
    expectWithin(weekdayLoadPu(cfg, startHour), 0.602, 0.0005, 'K(18:00)');
    expectWithin(a3AmbientC(cfg, startHour), 21.95, 0.005, 'θa(18:00)');
    const s0 = steadyState(
      twin,
      mva(weekdayLoadPu(cfg, startHour)),
      a3AmbientC(cfg, startHour),
      'onaf',
    );
    const { at } = crossings(
      s0,
      twin,
      (tMin) => ({
        loadMva: mva(overloadPu),
        ambientC: a3AmbientC(cfg, startHour + tMin / 60),
        stage: 'onaf',
      }),
      240,
      HS_LADDER,
    );
    expectWithin(at.get(98), 12, TOL_MIN, '98 °C crossing');
    expectWithin(at.get(110), 19, TOL_MIN, '110 °C crossing');
    expectWithin(at.get(120), 30, TOL_MIN, '120 °C crossing');
    // ±3 min, not ±1 (§4.1): the 140 °C crossing is near-asymptotic and ill-conditioned
    // (dt = 1 s gives 147.8 min). Do not tighten.
    expectWithin(at.get(140), 146, 3, '140 °C crossing');
  });
});

describe('plant-vs-twin residual r = θh,plant − θh,twin (§4.1)', () => {
  it('healthy, steady: |r| ≤ 3.5 K across 40–150 MVA (ONAF)', () => {
    for (let s = 40; s <= 150; s += 1) {
      const r =
        steadyState(plant, s, 30, 'onaf').hotSpotC - steadyState(twin, s, 30, 'onaf').hotSpotC;
      expect(Math.abs(r), `r at ${s} MVA`).toBeLessThanOrEqual(3.5);
    }
  });

  it('healthy, throughout an 8 h 0.8 → 1.4 pu step (transient and steady): |r| ≤ 3.5 K (ONAF) [revised 28 Nov]', () => {
    let p = steadyState(plant, mva(0.8), 30, 'onaf');
    let t = steadyState(twin, mva(0.8), 30, 'onaf');
    const inputs: Inputs = { loadMva: mva(1.4), ambientC: 30, stage: 'onaf' };
    let maxR = 0;
    for (let i = 1; i <= (8 * 60 * 60) / DT_SEC; i++) {
      p = step(p, inputs, DT_SEC, plant);
      t = step(t, inputs, DT_SEC, twin);
      maxR = Math.max(maxR, Math.abs(p.hotSpotC - t.hotSpotC));
    }
    expect(maxR).toBeLessThanOrEqual(3.5);
  });

  describe('fan failure at 85 MVA, 18 °C: plant oil drops to ONAN, twin stays ONAF', () => {
    const LOAD = 85;
    const AMB = 18;
    let p = steadyState(plant, LOAD, AMB, 'onaf');
    let t = steadyState(twin, LOAD, AMB, 'onaf');
    const residualAt = new Map<number, number>();
    const plantHotSpotAt = new Map<number, number>();
    for (let i = 1; i <= (240 * 60) / DT_SEC; i++) {
      p = step(p, { loadMva: LOAD, ambientC: AMB, stage: 'onan' }, DT_SEC, plant);
      t = step(t, { loadMva: LOAD, ambientC: AMB, stage: 'onaf' }, DT_SEC, twin);
      const tMin = (i * DT_SEC) / 60;
      residualAt.set(tMin, p.hotSpotC - t.hotSpotC);
      plantHotSpotAt.set(tMin, p.hotSpotC);
    }

    it('residual 7.1 K @ 15 min (±0.3)', () => {
      expectWithin(residualAt.get(15), 7.1, TOL_RESIDUAL_K, 'r(15 min)');
    });
    it('residual 19.7 K @ 60 min (±0.3)', () => {
      expectWithin(residualAt.get(60), 19.7, TOL_RESIDUAL_K, 'r(60 min)');
    });
    it('residual 40.6 K @ 240 min (±0.3)', () => {
      expectWithin(residualAt.get(240), 40.6, TOL_RESIDUAL_K, 'r(240 min)');
    });
    it('measured (plant) θh 121.5 °C @ 4 h (±0.2)', () => {
      expectWithin(plantHotSpotAt.get(240), 121.5, TOL_C, 'plant θh(4 h)');
    });
    it('plant steady state after fan failure (ONAN oil): 127.05 °C (±0.3) [revised 28 Nov]', () => {
      const ss = steadyState(plant, LOAD, AMB, 'onan');
      expectWithin(ss.hotSpotC, 127.05, TOL_RESIDUAL_K, 'plant ONAN steady');
    });
    it('twin ONAN model predicts 124.59 °C (±0.3) [revised 28 Nov]', () => {
      const ss = steadyState(twin, LOAD, AMB, 'onan');
      expectWithin(ss.hotSpotC, 124.59, TOL_RESIDUAL_K, 'twin ONAN steady');
    });
  });
});

describe('step-size invariance (§4.1: 1 h at dt = 1 s vs dt = 60 s)', () => {
  const INVARIANCE_K = 0.3;
  const compare = (
    s0: ThermalState,
    params: ThermalParams,
    inputsAt: (tMin: number) => Inputs,
  ): number => {
    const fine = run(s0, params, inputsAt, 1, 60);
    const coarse = run(s0, params, inputsAt, 60, 60);
    return Math.abs(fine.hotSpotC - coarse.hotSpotC);
  };

  it('step 0.8 → 1.3 pu, ONAF, 30 °C', () => {
    const s0 = steadyState(twin, mva(0.8), 30, 'onaf');
    expect(compare(s0, twin, constInputs(mva(1.3), 30, 'onaf'))).toBeLessThanOrEqual(INVARIANCE_K);
  });

  it('fan failure (plant ONAN oil), 85 MVA, 18 °C', () => {
    const s0 = steadyState(plant, 85, 18, 'onaf');
    expect(compare(s0, plant, constInputs(85, 18, 'onan'))).toBeLessThanOrEqual(INVARIANCE_K);
  });

  it('overload 1.4 pu from 18:00 with the A3 ambient', () => {
    const h0 = must(cfg.seed.incidents[0], 'seed overload incident').startHour;
    const s0 = steadyState(twin, mva(weekdayLoadPu(cfg, h0)), a3AmbientC(cfg, h0), 'onaf');
    const inputsAt = (tMin: number): Inputs => ({
      loadMva: mva(cfg.sim.scenarios.OVERLOAD.loadPu.default),
      ambientC: a3AmbientC(cfg, h0 + tMin / 60),
      stage: 'onaf',
    });
    expect(compare(s0, twin, inputsAt)).toBeLessThanOrEqual(INVARIANCE_K);
  });

  it('ThermalModel gives the same result: 3600 × 1 s vs 60 × 60 s', () => {
    const drive = (dtSec: number): number => {
      const m = new ThermalModel(twin);
      m.step({ loadMva: mva(0.8), ambientC: 30, fanCmd: true }, dtSec); // initialises
      let last = 0;
      for (let i = 0; i < 3600 / dtSec; i++) {
        last = m.step({ loadMva: mva(1.3), ambientC: 30, fanCmd: true }, dtSec).state.hotSpotC;
      }
      return last;
    };
    expect(Math.abs(drive(1) - drive(60))).toBeLessThanOrEqual(INVARIANCE_K);
  });

  it('property over the operating envelope: within 0.5 K (load step 0–1.5 pu, θa −10…45 °C, either stage) [revised 28 Nov]', () => {
    // Explicit-Euler error grows with the size of the load step, hence 0.5 K here vs 0.3 K on the
    // documented cases. §4.1: extreme 0 → 2.0 pu steps reach 0.63 K and are outside this envelope.
    const ENVELOPE_K = 0.5;
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1.5, noNaN: true }),
        fc.double({ min: 0, max: 1.5, noNaN: true }),
        fc.double({ min: -10, max: 45, noNaN: true }),
        fc.constantFrom<CoolingStage>('onan', 'onaf'),
        (fromPu, toPu, ambientC, stage) => {
          const s0 = steadyState(twin, mva(fromPu), ambientC, stage);
          const d = compare(s0, twin, constInputs(mva(toPu), ambientC, stage));
          expect(d).toBeLessThanOrEqual(ENVELOPE_K);
        },
      ),
    );
  });
});

describe('ThermalModel (P1 checklist, §4.1, §8)', () => {
  it('first sample initialises at steady state, not at ambient', () => {
    const m = new ThermalModel(twin);
    expect(m.state).toBeNull();
    const { state, held } = m.step({ loadMva: mva(1.0), ambientC: 30, fanCmd: true }, DT_SEC);
    expect(held).toBe(false);
    const ss = steadyState(twin, mva(1.0), 30, 'onaf');
    expect(state.topOilC).toBeCloseTo(ss.topOilC, 9);
    expect(state.hotSpotC).toBeCloseTo(ss.hotSpotC, 9);
  });

  it('fan_cmd selects the oil stage: true → ONAF, false → ONAN', () => {
    const m = new ThermalModel(twin);
    m.step({ loadMva: mva(0.5), ambientC: 18, fanCmd: false }, DT_SEC);
    expect(m.stage).toBe('onan');
    m.step({ loadMva: mva(0.5), ambientC: 18, fanCmd: true }, DT_SEC);
    expect(m.stage).toBe('onaf');
  });

  it('switching stage does not reset state: the next state is one Euler step from the previous one', () => {
    const m = new ThermalModel(twin);
    m.step({ loadMva: 85, ambientC: 18, fanCmd: true }, DT_SEC);
    for (let i = 0; i < 30; i++) m.step({ loadMva: 85, ambientC: 18, fanCmd: true }, DT_SEC);
    const before = must(m.state, 'model state');
    const after = m.step({ loadMva: 85, ambientC: 18, fanCmd: false }, DT_SEC).state;
    const expected = step(before, { loadMva: 85, ambientC: 18, stage: 'onan' }, DT_SEC, twin);
    expect(after.topOilC).toBeCloseTo(expected.topOilC, 9);
    expect(after.dThetaH1K).toBeCloseTo(expected.dThetaH1K, 9);
    expect(after.dThetaH2K).toBeCloseTo(expected.dThetaH2K, 9);
    // And it is continuous: nowhere near the ONAN steady state after one minute.
    expect(Math.abs(after.topOilC - before.topOilC)).toBeLessThan(1);
  });

  it('NaN / non-finite inputs hold the previous state and report held = true (§8)', () => {
    const m = new ThermalModel(twin);
    m.step({ loadMva: mva(0.8), ambientC: 30, fanCmd: true }, DT_SEC);
    const before = must(m.state, 'model state');
    for (const bad of [
      { loadMva: Number.NaN, ambientC: 30, fanCmd: true },
      { loadMva: mva(0.8), ambientC: Number.NaN, fanCmd: true },
      { loadMva: Number.POSITIVE_INFINITY, ambientC: 30, fanCmd: true },
    ]) {
      const res = m.step(bad, DT_SEC);
      expect(res.held).toBe(true);
      expect(res.state).toEqual(before);
      expect(m.state).toEqual(before);
    }
    // A good frame afterwards steps normally from the held state.
    const res = m.step({ loadMva: mva(1.3), ambientC: 30, fanCmd: true }, DT_SEC);
    expect(res.held).toBe(false);
    expect(res.state.hotSpotC).toBeGreaterThan(before.hotSpotC);
  });

  it('a NaN first sample does not initialise the model', () => {
    const m = new ThermalModel(twin);
    const res = m.step({ loadMva: Number.NaN, ambientC: 30, fanCmd: true }, DT_SEC);
    expect(res.held).toBe(true);
    expect(m.state).toBeNull();
  });
});

describe('mutation check (P1: change τw or Δθhr and some expectation must move)', () => {
  it('τw is honoured: doubling it moves the 110 °C crossing of the 0.8 → 1.3 step off 12 min', () => {
    const slow = { ...twin, tauWMin: twin.tauWMin * 2 };
    const s0 = steadyState(slow, mva(0.8), 30, 'onaf');
    const { at } = crossings(s0, slow, constInputs(mva(1.3), 30, 'onaf'), 120, [110]);
    expect(at.get(110)).not.toBeNull();
    expect(Math.abs(must(at.get(110), '110 °C crossing') - 12)).toBeGreaterThan(TOL_MIN);
  });

  it('Δθhr is honoured: +1 K moves the K = 1.0 steady hot spot by 1 K', () => {
    const hotter = { ...twin, dThetaHrK: twin.dThetaHrK + 1 };
    expect(
      steadyState(hotter, mva(1.0), 30, 'onaf').hotSpotC -
        steadyState(twin, mva(1.0), 30, 'onaf').hotSpotC,
    ).toBeCloseTo(1, 9);
  });
});
