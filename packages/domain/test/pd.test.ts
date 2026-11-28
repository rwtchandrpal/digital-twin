/**
 * P2 partial-discharge tests: architecture §4.5 (learned baseline, ratio ρ, PD_CONFIRMED_BY_H2).
 *
 * API under test (pd.ts):
 *   pdBaseline(samples, fromMs, toMs, meanWindowMs)  → median of the bucket means | null
 *       window [fromMs, toMs), buckets of meanWindowMs aligned to fromMs, empty buckets skipped
 *   new PdBaseline(bootMs, cfg.pd)                   → learner over [boot + fromDay, boot + toDay)
 *       .add(tsMs, pdMaxPc)  .value(): number | null  .fromMs  .toMs
 *   pdRatio(samples, nowMs, baselinePc | null, cfg.pd) → mean over (now − ratioMeanWindowH, now] / baseline
 *   pdConfirmedByH2(rho | null, h2SlopePerDay | null, cfg) → boolean
 *       ρ ≥ PD.LEVEL warning setpoint AND H₂ slope > dga.rate.limitsPpmPerDay.h2
 */
import { describe, expect, it } from 'vitest';
import { PdBaseline, pdBaseline, pdConfirmedByH2, pdRatio, type PdSample } from '../src/pd.js';
import {
  MS_PER_DAY,
  MS_PER_HOUR,
  T0_MS,
  expectWithin,
  gaussian,
  must,
  mulberry32,
  setpoints,
  tx01,
} from './support.js';

const cfg = tx01();
const pd = cfg.pd;
const MS_PER_MIN = 60_000;
const HOUR_MS = pd.baseline.meanWindowH * MS_PER_HOUR;

/** One sample per sim-minute from `startMs` for `hours`, value(minuteIndex). */
function perMinute(startMs: number, hours: number, value: (i: number) => number): PdSample[] {
  return Array.from({ length: hours * 60 }, (_, i) => ({
    tsMs: startMs + i * MS_PER_MIN,
    pdMaxPc: value(i),
  }));
}

describe('pdBaseline: median of 1-h means (§4.5)', () => {
  const from = T0_MS;
  const to = T0_MS + 7 * MS_PER_DAY;

  it('constant 20 pC → 20', () => {
    expect(
      pdBaseline(
        perMinute(from, 24 * 7, () => 20),
        from,
        to,
        HOUR_MS,
      ),
    ).toBe(20);
  });

  it('within an hour it is the MEAN (10/30 alternating → 20), across hours the MEDIAN', () => {
    expect(
      pdBaseline(
        perMinute(from, 24, (i) => (i % 2 ? 30 : 10)),
        from,
        to,
        HOUR_MS,
      ),
    ).toBe(20);
  });

  it('a noise burst (one hour at 3×) does not move the baseline', () => {
    const burst = pd.sim.noiseBurst.pdMaxMultiplier;
    const s = perMinute(from, 24 * 7, (i) => (Math.floor(i / 60) === 40 ? 20 * burst : 20));
    expect(pdBaseline(s, from, to, HOUR_MS)).toBe(20);
  });

  it('samples outside [from, to) are ignored', () => {
    const inside = perMinute(from, 24, () => 20);
    const before = perMinute(from - 2 * MS_PER_HOUR, 2, () => 999);
    const atEnd = perMinute(to, 2, () => 999);
    expect(pdBaseline([...before, ...inside, ...atEnd], from, to, HOUR_MS)).toBe(20);
  });

  it('buckets align to fromMs, not to the epoch hour', () => {
    // from at hh:30. Hour 1 = [from, from+1h): all 10 pC. Hour 2: all 50. Hour 3: all 50.
    const f = T0_MS + 30 * MS_PER_MIN;
    const s = perMinute(f, 3, (i) => (i < 60 ? 10 : 50));
    expect(pdBaseline(s, f, f + 3 * MS_PER_HOUR, HOUR_MS)).toBe(50);
  });

  it('no samples → null', () => {
    expect(pdBaseline([], from, to, HOUR_MS)).toBeNull();
  });

  it('log-normal PD (median 20 pC, σ = 0.4, seeded) → baseline ≈ mean = 20·e^(σ²/2) = 21.67 pC', () => {
    // The baseline is a median of hourly MEANS, so it estimates the log-normal mean, not its
    // median. Documented here so nobody "fixes" it to 20. Tolerance: ±0.4 pC (≈ 3 σ of the
    // median of 168 hourly means of 60 samples).
    const rng = mulberry32(7);
    const s = perMinute(
      from,
      24 * 7,
      () => pd.sim.medianPc * Math.exp(pd.sim.logSigma * gaussian(rng)),
    );
    const expected = pd.sim.medianPc * Math.exp(pd.sim.logSigma ** 2 / 2);
    expectWithin(pdBaseline(s, from, to, HOUR_MS), expected, 0.4, 'log-normal baseline');
  });
});

describe('PdBaseline learner: window from config, learned not configured (§4.5)', () => {
  const bootMs = T0_MS + 30 * MS_PER_DAY;

  it('window is [boot + fromDay, boot + toDay) = days −30…−23', () => {
    const b = new PdBaseline(bootMs, pd);
    expect(b.fromMs).toBe(bootMs + pd.baseline.fromDay * MS_PER_DAY);
    expect(b.toMs).toBe(bootMs + pd.baseline.toDay * MS_PER_DAY);
    expect(pd.baseline.fromDay).toBe(-30);
    expect(pd.baseline.toDay).toBe(-23);
  });

  it('learns from data: different seeded histories give different baselines', () => {
    const learn = (level: number): number | null => {
      const b = new PdBaseline(bootMs, pd);
      for (const s of perMinute(b.fromMs, 24 * 7, () => level)) b.add(s.tsMs, s.pdMaxPc);
      // Days −23…0 are outside the baseline window and must not count.
      for (const s of perMinute(b.toMs, 24, () => 10 * level)) b.add(s.tsMs, s.pdMaxPc);
      return b.value();
    };
    expect(learn(20)).toBe(20);
    expect(learn(35)).toBe(35);
  });

  it('no data yet → null', () => {
    expect(new PdBaseline(bootMs, pd).value()).toBeNull();
  });
});

describe('pdRatio: ρ = mean_1h(pd_max) / baseline (§4.5)', () => {
  const nowMs = T0_MS + 10 * MS_PER_HOUR;
  const lastHour = (v: number) => perMinute(nowMs - MS_PER_HOUR + MS_PER_MIN, 1, () => v);

  it('healthy: ρ = 1', () => {
    expectWithin(pdRatio(lastHour(20), nowMs, 20, pd), 1, 1e-12, 'ρ');
  });

  it('PD activity ×5 → ρ = 5 (alarm level)', () => {
    expectWithin(pdRatio(lastHour(100), nowMs, 20, pd), 5, 1e-12, 'ρ');
  });

  it('only the last ratioMeanWindowH counts: (now − 1 h, now]', () => {
    const old = perMinute(nowMs - 3 * MS_PER_HOUR, 2, () => 1000);
    const atEdge = { tsMs: nowMs - pd.ratioMeanWindowH * MS_PER_HOUR, pdMaxPc: 1000 };
    expectWithin(pdRatio([...old, atEdge, ...lastHour(40)], nowMs, 20, pd), 2, 1e-12, 'ρ');
  });

  it('baseline null or ≤ 0, or no samples in the window → null', () => {
    expect(pdRatio(lastHour(20), nowMs, null, pd)).toBeNull();
    expect(pdRatio(lastHour(20), nowMs, 0, pd)).toBeNull();
    expect(pdRatio([], nowMs, 20, pd)).toBeNull();
  });
});

describe('pdConfirmedByH2: ρ ≥ PD warning AND H₂ slope > H₂ rate limit (§4.5)', () => {
  const rhoWarn = must(setpoints(cfg, 'PD.LEVEL')[0], 'PD warning setpoint'); // 2
  const h2Lim = cfg.dga.rate.limitsPpmPerDay.h2; // 10 ppm/day

  it('both conditions met → true (ρ at the warning setpoint is inclusive, ≥)', () => {
    expect(pdConfirmedByH2(rhoWarn, h2Lim + 0.5, cfg)).toBe(true);
    expect(pdConfirmedByH2(5, 3 * h2Lim, cfg)).toBe(true);
  });

  it('either condition missing → false (H₂ slope at the limit is not an exceedance; null inputs)', () => {
    expect(pdConfirmedByH2(rhoWarn - 0.1, 3 * h2Lim, cfg)).toBe(false);
    expect(pdConfirmedByH2(rhoWarn, h2Lim, cfg)).toBe(false);
    expect(pdConfirmedByH2(rhoWarn, -20, cfg)).toBe(false);
    expect(pdConfirmedByH2(null, 3 * h2Lim, cfg)).toBe(false);
    expect(pdConfirmedByH2(5, null, cfg)).toBe(false);
  });
});
