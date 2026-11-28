/**
 * P1 ageing tests: architecture §4.2 (relative ageing rate, loss of life, nominal RUL,
 * illustrative DP). Parameters come from config.ageing through loadConfig.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { accumulate, ageingRate, dpIllustrative, lolPct, rulNominalYears } from '../src/ageing.js';
import { expectWithin, tx01 } from './support.js';

const cfg = tx01();
const ag = cfg.ageing;
const LIFE_H = ag.normalLifeH; // 180,000 h

describe('ageingRate V = 2^((θh − 98)/6) (§4.2 worked V)', () => {
  // §4.2 [✓ calc]: 92 → 0.50, 98 → 1.0, 104 → 2.0, 110 → 4.0, 120 → 12.7, 140 → 128.
  // Tolerance: ±0.005 (the two decimals §4.2 and the P1 checklist quote, "12.70").
  const cases: [number, number][] = [
    [92, 0.5],
    [98, 1.0],
    [104, 2.0],
    [110, 4.0],
    [120, 12.7],
    [140, 128],
  ];
  for (const [hotSpotC, v] of cases) {
    it(`V(${hotSpotC} °C) = ${v}`, () => {
      expectWithin(ageingRate(hotSpotC, ag), v, 0.005, `V(${hotSpotC})`);
    });
  }

  it('property: V doubles every doublingK (6 K) and is > 0', () => {
    fc.assert(
      fc.property(fc.double({ min: -40, max: 200, noNaN: true }), (hotSpotC) => {
        const v = ageingRate(hotSpotC, ag);
        expect(v).toBeGreaterThan(0);
        expect(ageingRate(hotSpotC + ag.doublingK, ag) / v).toBeCloseTo(2, 9);
      }),
    );
  });

  it('property: V is strictly increasing in θh', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -40, max: 200, noNaN: true }),
        fc.double({ min: 0.01, max: 50, noNaN: true }),
        (a, d) => {
          expect(ageingRate(a + d, ag)).toBeGreaterThan(ageingRate(a, ag));
        },
      ),
    );
  });

  it('mutation check (P1): the 6 K doubling constant is read from params, not hard-coded', () => {
    const mutated = { ...ag, doublingK: ag.doublingK + 1 };
    expect(Math.abs(ageingRate(104, mutated) - 2.0)).toBeGreaterThan(0.005);
    const mutatedRef = { ...ag, refHotSpotC: ag.refHotSpotC + 1 };
    expect(Math.abs(ageingRate(98, mutatedRef) - 1.0)).toBeGreaterThan(0.005);
  });
});

describe('accumulate L += V · dt_hours (§4.2)', () => {
  it('adds V × dtH to L', () => {
    expect(accumulate(0, 1, 24)).toBeCloseTo(24, 12);
    expect(accumulate(100, 4, 0.5)).toBeCloseTo(102, 12);
  });

  it('1 h at θh = 110 °C in 60-s steps consumes 4.0 equivalent hours (V(110) = 4.0, §4.2)', () => {
    const dtH = cfg.sim.clock.maxStepSec / 3600;
    let lH = 0;
    for (let i = 0; i < 1 / dtH; i++) lH = accumulate(lH, ageingRate(110, ag), dtH);
    expectWithin(lH, 4.0, 0.005, 'L after 1 h at 110 °C');
  });

  it('zero dt adds nothing', () => {
    expect(accumulate(1234, 128, 0)).toBe(1234);
  });
});

describe('lolPct = 100 · L / 180,000 h (§4.2)', () => {
  it('0 → 0 %, 36,000 h → 20 %, 50,400 h → 28 % (boot, §1.1), 180,000 h → 100 %', () => {
    expect(lolPct(0, ag)).toBe(0);
    expect(lolPct(0.2 * LIFE_H, ag)).toBeCloseTo(20, 9);
    expect(lolPct((cfg.assumptions.lifeConsumedAtBootPct / 100) * LIFE_H, ag)).toBeCloseTo(
      cfg.assumptions.lifeConsumedAtBootPct,
      9,
    );
    expect(lolPct(LIFE_H, ag)).toBeCloseTo(100, 9);
  });
});

describe('rulNominalYears = (180,000 − L) / 8,760 (§4.2, "at V = 1")', () => {
  // Not a [✓ calc] table value: derived by hand from the §4.2 formula and config.
  it('new: 180,000 / 8,760 = 20.55 years', () => {
    expectWithin(rulNominalYears(0, ag), 20.55, 0.005, 'RUL(L=0)');
  });
  it('at boot (28 % consumed): 129,600 / 8,760 = 14.79 years', () => {
    const lBoot = (cfg.assumptions.lifeConsumedAtBootPct / 100) * LIFE_H;
    expectWithin(rulNominalYears(lBoot, ag), 14.79, 0.005, 'RUL(boot)');
  });
  it('end of life: 0 years', () => {
    expect(rulNominalYears(LIFE_H, ag)).toBeCloseTo(0, 12);
  });
});

describe('dpIllustrative DP = 1 / (1/1000 + k·L), k = (1/200 − 1/1000)/180,000 (§4.2)', () => {
  // §4.2 DP mapping [✓ calc]: 0 % → 1000, 20 % → 556, 28 % (boot) → ≈ 472, 50 % → 333,
  // 100 % → 200. Tolerance ±0.5 (the integers §4.2 quotes).
  const cases: [number, number][] = [
    [0, 1000],
    [20, 556],
    [28, 472],
    [50, 333],
    [100, 200],
  ];
  for (const [pct, dp] of cases) {
    it(`LoL ${pct} % → DP ${dp}`, () => {
      expectWithin(dpIllustrative((pct / 100) * LIFE_H, ag), dp, 0.5, `DP(${pct} %)`);
    });
  }

  it('endpoints come from config (dpNew, dpEndOfLife)', () => {
    expect(dpIllustrative(0, ag)).toBeCloseTo(ag.dpNew, 9);
    expect(dpIllustrative(LIFE_H, ag)).toBeCloseTo(ag.dpEndOfLife, 9);
  });

  it('property: DP strictly decreases as L grows', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 2 * LIFE_H, noNaN: true }),
        fc.double({ min: 1, max: LIFE_H, noNaN: true }),
        (l, d) => {
          expect(dpIllustrative(l + d, ag)).toBeLessThan(dpIllustrative(l, ag));
        },
      ),
    );
  });
});
