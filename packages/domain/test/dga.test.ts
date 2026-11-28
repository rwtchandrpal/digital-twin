/**
 * P2 DGA tests: architecture §4.4 (level bands, 24 h OLS rates, C₂H₂ rule, IEEE-style status,
 * pre-onset baseline, incremental gases, episode open/close, CO₂/CO paper involvement).
 *
 * Every threshold is read from config through `tx01()`. Literal ppm values appear only where they
 * anchor a §4.4 table entry (e.g. H₂ = 80 / 200 / 320), so a changed config value is also caught.
 *
 * API under test (dga.ts):
 *   gasBand(gas, ppm, cfg.dga)                          → 1 | 2 | 3 | 4
 *   olsSlopePerDay(samples, cfg.dga.rate, nowMs?)       → ppm/day | null
 *       window = (nowMs − olsWindowH, nowMs], nowMs defaults to the latest sample
 *   gasRates(history, cfg.dga, nowMs?)                  → { h2, ch4, c2h6, c2h4, co: number | null }
 *   rateExceedances(rates, cfg.dga)                     → RateGas[] (slope > +limit only)
 *   c2h2Check(prevPpm | null, curPpm, cfg.dga)          → boolean
 *   dgaStatus(ppm, rates, c2h2Rise, cfg.dga)            → 1 | 2 | 3
 *   baselineMedian(history, onsetMs, cfg.duval)         → GasPpm | null   ([onset − 7 d, onset))
 *   incrementalGases(current, baseline)                 → GasPpm (clamped ≥ 0)
 *   episodeStep(state, { tsMs, status, rateExceeded }, cfg.duval) → EpisodeState
 *   co2CoRatio(current, baseline | null, coSlopePerDay | null, cfg.dga) → { ratio, basis, code }
 */
import { describe, expect, it } from 'vitest';
import {
  EPISODE_IDLE,
  GASES,
  baselineMedian,
  c2h2Check,
  co2CoRatio,
  dgaStatus,
  episodeStep,
  gasBand,
  gasRates,
  incrementalGases,
  olsSlopePerDay,
  rateExceedances,
  type BandedGas,
  type DgaSample,
  type EpisodeState,
  type GasPpm,
  type GasRates,
  type RateGas,
} from '../src/dga.js';
import {
  MS_PER_DAY,
  MS_PER_HOUR,
  T0_MS,
  expectWithin,
  at,
  must,
  mulberry32,
  noisyPpm,
  tx01,
} from './support.js';

const cfg = tx01();
const dga = cfg.dga;
const duval = cfg.duval;
const BG: GasPpm = dga.backgroundPpm;
const BANDED: readonly BandedGas[] = ['h2', 'ch4', 'c2h6', 'c2h4', 'c2h2'];
const RATED: readonly RateGas[] = ['h2', 'ch4', 'c2h6', 'c2h4', 'co'];
const NO_RATES: GasRates = { h2: null, ch4: null, c2h6: null, c2h4: null, co: null };
const DGA_PERIOD_MS = cfg.sim.clock.dgaPeriodMin * 60_000;

/** Hourly (dgaPeriodMin) series: value(tDays) sampled at T0 + i·period, i = 0..n−1. */
function series(n: number, value: (tDays: number) => number, startMs = T0_MS) {
  return Array.from({ length: n }, (_, i) => {
    const tsMs = startMs + i * DGA_PERIOD_MS;
    return { tsMs, ppm: value((tsMs - startMs) / MS_PER_DAY) };
  });
}

const withGas = (base: GasPpm, over: Partial<Record<keyof GasPpm, number>>): GasPpm => ({
  ...base,
  ...over,
});

// ---------------------------------------------------------------- bands

describe('gasBand: §4.4 level bands with dga.bandBoundaryInclusive', () => {
  // §4.4 table anchor: H₂ < 80 | 80–200 | 200–320 | > 320. DECISIONS 28 Nov: l2From and l3From
  // are inclusive (x ≥ edge → higher band), l4Above is exclusive (x > 320 → L4).
  it.each([
    [79.999, 1],
    [80, 2],
    [199.999, 2],
    [200, 3],
    [320, 3],
    [320.001, 4],
  ] as const)('H₂ %s ppm → L%s (literal §4.4 edges)', (ppm, band) => {
    expect(gasBand('h2', ppm, dga)).toBe(band);
  });

  it.each([
    ['ch4', 90, 150, 210],
    ['c2h6', 90, 170, 250],
    ['c2h4', 50, 100, 150],
    ['c2h2', 1, 2, 3],
  ] as const)('%s edges match the §4.4 table (%s / %s / %s)', (gas, l2, l3, l4) => {
    expect(gasBand(gas, l2 - 1e-6, dga)).toBe(1);
    expect(gasBand(gas, l2, dga)).toBe(2);
    expect(gasBand(gas, l3, dga)).toBe(3);
    expect(gasBand(gas, l4, dga)).toBe(3);
    expect(gasBand(gas, l4 + 1e-6, dga)).toBe(4);
  });

  it('every banded gas: edges come from config (not hard-coded)', () => {
    for (const gas of BANDED) {
      const b = dga.bandsPpm[gas];
      expect(gasBand(gas, b.l2From, dga), `${gas} at l2From`).toBe(2);
      expect(gasBand(gas, b.l3From, dga), `${gas} at l3From`).toBe(3);
      expect(gasBand(gas, b.l4Above, dga), `${gas} at l4Above`).toBe(3);
    }
  });

  it('honours the inclusive flags when they are flipped', () => {
    const flipped = {
      ...dga,
      bandBoundaryInclusive: { l2From: false, l3From: false, l4Above: true },
    };
    expect(gasBand('h2', 80, flipped)).toBe(1);
    expect(gasBand('h2', 200, flipped)).toBe(2);
    expect(gasBand('h2', 320, flipped)).toBe(4);
  });

  it('healthy background (§4.4 C_bg) is L1 for every banded gas', () => {
    for (const gas of BANDED) expect(gasBand(gas, BG[gas], dga), gas).toBe(1);
  });
});

// ---------------------------------------------------------------- OLS rates

describe('olsSlopePerDay: 24 h least-squares slope (§4.4 rates)', () => {
  const rate = dga.rate;

  it('exact linear +8 ppm/day ramp → 8 ± 0.5 (P2 criterion), and exact to 1e-6', () => {
    const s = series(24, (d) => 50 + 8 * d);
    const slope = olsSlopePerDay(s, rate);
    expectWithin(slope, 8, 0.5, 'ramp slope (P2 criterion)');
    expectWithin(slope, 8, 1e-6, 'ramp slope (exact)');
  });

  it('units: +1 ppm per hour = +24 ppm/day (ms timestamps → per day)', () => {
    expectWithin(
      olsSlopePerDay(
        series(dga.rate.olsWindowH, (d) => d * 24), // a full window (10 points < olsMinSamples)
        rate,
      ),
      24,
      1e-6,
      'slope',
    );
  });

  it('constant 50 ppm with σ = dgaRelSigma noise (fixed seed 42) → |slope| < 2 ppm/day', () => {
    const rng = mulberry32(42);
    const s = series(24, () => noisyPpm(cfg, 50, rng));
    const slope = must(olsSlopePerDay(s, rate), 'slope');
    expect(Math.abs(slope)).toBeLessThan(2);
  });

  it(`< olsMinSamples (${rate.olsMinSamples}) samples in the window → null; exactly that many → a number`, () => {
    // 12 hourly samples [revised 28 Nov, OLS cold-start fix; was 6]: the first slope after a cold
    // start or a DGA outage needs half a window of points (DECISIONS 28 Nov).
    expect(rate.olsMinSamples).toBe(12);
    const n = rate.olsMinSamples;
    expect(
      olsSlopePerDay(
        series(n - 1, (d) => 8 * d),
        rate,
      ),
    ).toBeNull();
    expect(olsSlopePerDay([], rate)).toBeNull();
    expectWithin(
      olsSlopePerDay(
        series(n, (d) => 8 * d),
        rate,
      ),
      8,
      1e-6,
      'slope at min samples',
    );
  });

  it('samples older than the window are ignored (half-open window (now − 24 h, now])', () => {
    // 25 hourly samples: the first sits exactly at now − 24 h and is an outlier. It must be
    // outside the window, so the slope is the clean ramp's.
    const s = series(25, (d) => 10 + 8 * d);
    const outlier = { tsMs: at(s, 0).tsMs, ppm: 10_000 };
    const slope = olsSlopePerDay([outlier, ...s.slice(1)], rate);
    expectWithin(slope, 8, 1e-6, 'slope ignoring the sample at now − 24 h');
  });

  it('few samples in the window but many older → null (the window counts, not the history)', () => {
    const old = series(48, () => 50);
    const lastMs = at(old, old.length - 1).tsMs;
    const recent = series(3, () => 50, lastMs + 2 * MS_PER_DAY);
    expect(olsSlopePerDay([...old, ...recent], rate)).toBeNull();
  });

  it('explicit nowMs sets the window end', () => {
    // Ramp for 24 h, then flat for 24 h. At the end of the ramp the slope is 8; at the end of
    // the flat segment it is 0.
    const s = series(48, (d) => (d <= 23 / 24 ? 8 * d : 8 * (23 / 24)));
    expectWithin(olsSlopePerDay(s, rate, at(s, 23).tsMs), 8, 1e-6, 'slope at end of ramp');
    expectWithin(olsSlopePerDay(s, rate, at(s, 47).tsMs), 0, 1e-6, 'slope at end of flat');
  });

  it('input order does not matter', () => {
    const s = series(24, (d) => 30 + 5 * d);
    expectWithin(olsSlopePerDay([...s].reverse(), rate), 5, 1e-6, 'reversed');
  });

  it('numerically stable at realistic epoch ms (timestamps are centred)', () => {
    // 2026 epoch ms ≈ 1.8e12; Σt² ≈ 8e25 would lose all precision without centring.
    const s = series(24, (d) => 1000 + 0.5 * d, Date.UTC(2026, 10, 28, 13, 7, 11));
    expectWithin(olsSlopePerDay(s, rate), 0.5, 1e-6, 'small slope on a large offset');
  });
});

describe('rateExceedances: rising gas only (slope > +limit)', () => {
  const lim = dga.rate.limitsPpmPerDay;

  it('slope above the limit is an exceedance; equal to the limit is not (strict >)', () => {
    expect(rateExceedances({ ...NO_RATES, ch4: lim.ch4 + 0.01 }, dga)).toEqual(['ch4']);
    expect(rateExceedances({ ...NO_RATES, ch4: lim.ch4 }, dga)).toEqual([]);
  });

  it('a falling gas at −20 ppm/day is never an exceedance (lets episodes close)', () => {
    for (const gas of RATED) {
      expect(rateExceedances({ ...NO_RATES, [gas]: -20 }, dga), gas).toEqual([]);
    }
  });

  it('null slopes (too few samples) are not exceedances', () => {
    expect(rateExceedances(NO_RATES, dga)).toEqual([]);
  });

  it('gasRates computes a slope per rated gas from DGA history', () => {
    const hist: DgaSample[] = series(24, (d) => d).map(({ tsMs, ppm: d }) => ({
      tsMs,
      ppm: withGas(BG, { ch4: BG.ch4 + 12 * d, co: BG.co - 30 * d }),
    }));
    const r = gasRates(hist, dga);
    expectWithin(r.ch4, 12, 1e-6, 'ch4 slope');
    expectWithin(r.co, -30, 1e-6, 'co slope');
    expectWithin(r.h2, 0, 1e-6, 'h2 slope');
    expect(rateExceedances(r, dga)).toEqual(['ch4']);
  });
});

// ---------------------------------------------------------------- noise sweeps (1,000 seeds)

describe('noise sweep, 1,000 seeds: σ = sim.noise.dgaRelSigma (P2 spec clarification)', () => {
  const SEEDS = 1000;
  const n = dga.rate.olsWindowH; // one full window of hourly samples per evaluation

  /** Fraction of seeds whose 24 h OLS slope exceeds the gas limit, gas held at `level`. */
  function exceedanceRate(gas: RateGas, level: number): number {
    let hits = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rng = mulberry32(seed * 7919 + RATED.indexOf(gas));
      const s = series(n, () => noisyPpm(cfg, level, rng));
      const slope = must(olsSlopePerDay(s, dga.rate), `${gas} slope`);
      if (slope > dga.rate.limitsPpmPerDay[gas]) hits++;
    }
    return hits / SEEDS;
  }

  /** Fraction of consecutive C₂H₂ pairs that trigger c2h2Check, gas held at `level`. */
  function c2h2TriggerRate(level: number): number {
    let hits = 0;
    let evals = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rng = mulberry32(seed * 104729);
      let prev: number | null = null;
      for (let i = 0; i < n; i++) {
        const cur = noisyPpm(cfg, level, rng, true);
        if (prev !== null) {
          evals++;
          if (c2h2Check(prev, cur, dga)) hits++;
        }
        prev = cur;
      }
    }
    return hits / evals;
  }

  it('at background (§4.4 C_bg): zero rising-rate exceedances for every rated gas, zero C₂H₂ triggers', () => {
    const report: Record<string, number> = {};
    for (const gas of RATED) report[gas] = exceedanceRate(gas, BG[gas]);
    report.c2h2 = c2h2TriggerRate(BG.c2h2);
    // eslint-disable-next-line no-console -- the background rates are reported for review (P2 spec)
    console.info('[P2 sweep] false-exceedance rate at background:', report);
    for (const [gas, r] of Object.entries(report)) expect(r, gas).toBe(0);
  });

  it('cold start at background: windows of n = olsMinSamples…24 hourly samples, zero exceedances [28 Nov]', () => {
    // Each seed is one cold start: the window fills from olsMinSamples to a full 24 h, and every
    // partial window is an evaluation (the case the full-window sweep above missed).
    const worst: Record<string, number> = {};
    const worstAtMin: Record<string, number> = {};
    const hits: Record<string, number> = {};
    for (const gas of RATED) {
      const limit = dga.rate.limitsPpmPerDay[gas];
      worst[gas] = -Infinity;
      worstAtMin[gas] = -Infinity;
      hits[gas] = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const rng = mulberry32(seed * 7919 + RATED.indexOf(gas));
        const s = series(n, () => noisyPpm(cfg, BG[gas], rng));
        for (let k = dga.rate.olsMinSamples; k <= n; k++) {
          const frac = must(olsSlopePerDay(s.slice(0, k), dga.rate), `${gas} slope`) / limit;
          if (frac > 1) hits[gas] = (hits[gas] ?? 0) + 1;
          worst[gas] = Math.max(worst[gas] ?? -Infinity, frac);
          if (k === dga.rate.olsMinSamples)
            worstAtMin[gas] = Math.max(worstAtMin[gas] ?? -Infinity, frac);
        }
      }
    }
    const fmt = (r: Record<string, number>) =>
      Object.fromEntries(Object.entries(r).map(([g, v]) => [g, Number(v.toFixed(3))]));
    // eslint-disable-next-line no-console -- worst slope / limit is reported for review (28 Nov)
    console.info(
      '[P2 cold-start sweep] worst slope / limit, all n:',
      fmt(worst),
      'at n = min:',
      fmt(worstAtMin),
    );
    for (const gas of RATED) expect(hits[gas], gas).toBe(0);
  });

  it('at each gas’s L3 lower edge: per-evaluation false-exceedance rate ≤ 1 % (reported)', () => {
    // CO has a rate limit but no level band (§4.4), so it has no L3 edge and is swept only at
    // background above. C₂H₂ has no OLS limit; its false-trigger rate is for c2h2Check.
    const report: Record<string, number> = {};
    for (const gas of ['h2', 'ch4', 'c2h6', 'c2h4'] as const) {
      report[gas] = exceedanceRate(gas, dga.bandsPpm[gas].l3From);
    }
    report.c2h2 = c2h2TriggerRate(dga.bandsPpm.c2h2.l3From);
    // eslint-disable-next-line no-console -- the L3-edge rates are reported for review (P2 spec)
    console.info('[P2 sweep] false-exceedance rate at L3 lower edge:', report);
    for (const [gas, r] of Object.entries(report)) expect(r, gas).toBeLessThanOrEqual(0.01);
  });
});

// ---------------------------------------------------------------- C₂H₂

describe('c2h2Check: rise ≥ 1 ppm between consecutive samples, or > 3 ppm absolute', () => {
  it('0.3 → 1.4 ppm triggers (P2 criterion)', () => {
    expect(c2h2Check(0.3, 1.4, dga)).toBe(true);
  });
  it('0.3 → 0.5 ppm does not (P2 criterion)', () => {
    expect(c2h2Check(0.3, 0.5, dga)).toBe(false);
  });
  it('a rise of exactly consecutiveRisePpm triggers (≥)', () => {
    expect(c2h2Check(0.5, 0.5 + dga.c2h2Rule.consecutiveRisePpm, dga)).toBe(true);
  });
  it('absolute: exactly absoluteAbovePpm does not trigger (>), just above does', () => {
    const a = dga.c2h2Rule.absoluteAbovePpm;
    expect(c2h2Check(a - 0.5, a, dga)).toBe(false);
    expect(c2h2Check(a, a + 0.01, dga)).toBe(true);
  });
  it('absolute rule applies even while falling', () => {
    expect(c2h2Check(4.5, 3.5, dga)).toBe(true);
  });
  it('first sample (no previous): absolute rule only', () => {
    expect(c2h2Check(null, 0.3, dga)).toBe(false);
    expect(c2h2Check(null, 3.1, dga)).toBe(true);
  });
  it('a large fall is not a rise', () => {
    expect(c2h2Check(2.9, 0.3, dga)).toBe(false);
  });
});

// ---------------------------------------------------------------- status

describe('dgaStatus: IEEE C57.104-2019-style status (§4.4)', () => {
  const lim = dga.rate.limitsPpmPerDay;

  it('all L1, no rate exceedance → 1', () => {
    expect(dgaStatus(BG, NO_RATES, false, dga)).toBe(1);
  });
  it('one gas in L2 → 2', () => {
    expect(dgaStatus(withGas(BG, { h2: 100 }), NO_RATES, false, dga)).toBe(2);
  });
  it('one gas above L3 (L4) → 3', () => {
    expect(dgaStatus(withGas(BG, { c2h4: 151 }), NO_RATES, false, dga)).toBe(3);
  });
  it('one gas in L3 (not above it) → 2', () => {
    expect(dgaStatus(withGas(BG, { h2: 250 }), NO_RATES, false, dga)).toBe(2);
  });
  it('L2 + a rate exceedance → 3', () => {
    expect(dgaStatus(withGas(BG, { h2: 100 }), { ...NO_RATES, ch4: lim.ch4 + 1 }, false, dga)).toBe(
      3,
    );
  });
  it('all L1 + a rate exceedance → 2 [D] (P2 spec clarification, 28 Nov)', () => {
    // §4.4 leaves this undefined: Status 1 needs "no rate exceedance", Status 2/3 need a gas
    // above L1. This is the THERMAL_FAULT path before any gas leaves L1.
    // TODO(P3): whether DGA.STATUS raises at 2 here, or only at 3, is an alarm-budget decision.
    expect(dgaStatus(BG, { ...NO_RATES, ch4: lim.ch4 + 1 }, false, dga)).toBe(2);
  });
  it('any C₂H₂ rise → 3, even with every gas in L1', () => {
    expect(dgaStatus(BG, NO_RATES, true, dga)).toBe(3);
  });
  it('a falling gas (−20 ppm/day) does not lift status', () => {
    expect(dgaStatus(BG, { ...NO_RATES, ch4: -20, co: -20 }, false, dga)).toBe(1);
  });
  it('exact band edges: H₂ = 80 → 2, H₂ = 320 → 2 (L3), H₂ = 320.001 → 3 (L4)', () => {
    expect(dgaStatus(withGas(BG, { h2: 79.999 }), NO_RATES, false, dga)).toBe(1);
    expect(dgaStatus(withGas(BG, { h2: 80 }), NO_RATES, false, dga)).toBe(2);
    expect(dgaStatus(withGas(BG, { h2: 320 }), NO_RATES, false, dga)).toBe(2);
    expect(dgaStatus(withGas(BG, { h2: 320.001 }), NO_RATES, false, dga)).toBe(3);
  });
  it('CO and CO₂ have no level bands: huge values alone stay Status 1', () => {
    expect(dgaStatus(withGas(BG, { co: 5000, co2: 40_000 }), NO_RATES, false, dga)).toBe(1);
  });
});

// ---------------------------------------------------------------- baseline + incremental

describe('baselineMedian: per-gas median over [onset − 7 d, onset)', () => {
  const onsetMs = T0_MS + 10 * MS_PER_DAY;
  const at = (offsetH: number, ch4: number): DgaSample => ({
    tsMs: onsetMs + offsetH * MS_PER_HOUR,
    ppm: withGas(BG, { ch4 }),
  });

  it('odd count → middle value; per gas', () => {
    const b = must(baselineMedian([at(-3, 10), at(-2, 30), at(-1, 20)], onsetMs, duval), 'b');
    expect(b.ch4).toBe(20);
    expect(b.h2).toBe(BG.h2);
  });

  it('even count → mean of the two middle values', () => {
    const b = must(
      baselineMedian([at(-4, 10), at(-3, 40), at(-2, 20), at(-1, 30)], onsetMs, duval),
      'b',
    );
    expect(b.ch4).toBe(25);
  });

  it('excludes samples at/after onset and before onset − 7 d', () => {
    const wH = duval.baseline.windowDays * 24;
    const b = must(
      baselineMedian(
        [at(-wH - 1, 999), at(-wH, 20), at(-1, 20), at(0, 999), at(1, 999)],
        onsetMs,
        duval,
      ),
      'b',
    );
    expect(b.ch4).toBe(20);
  });

  it('no samples in the window → null', () => {
    expect(baselineMedian([at(0, 20), at(5, 20)], onsetMs, duval)).toBeNull();
  });

  it('robust to a one-sample spike (median, not mean)', () => {
    const hist = Array.from({ length: 24 * 7 }, (_, i) => at(-1 - i, i === 50 ? 500 : 20));
    expect(must(baselineMedian(hist, onsetMs, duval), 'b').ch4).toBe(20);
  });
});

describe('incrementalGases: current − baseline, clamped ≥ 0', () => {
  it('subtracts per gas', () => {
    const inc = incrementalGases(withGas(BG, { ch4: BG.ch4 + 17, c2h4: BG.c2h4 + 2.6 }), BG);
    expectWithin(inc.ch4, 17, 1e-9, 'ch4');
    expectWithin(inc.c2h4, 2.6, 1e-9, 'c2h4');
    expect(inc.h2).toBe(0);
  });
  it('clamps negatives (noise below baseline) to 0, for every gas', () => {
    const below = Object.fromEntries(GASES.map((g) => [g, BG[g] * 0.9])) as unknown as GasPpm;
    const inc = incrementalGases(below, BG);
    for (const g of GASES) expect(inc[g], g).toBe(0);
  });
});

// ---------------------------------------------------------------- episode

describe('episodeStep: open on a 2-sample abnormal run, close after 48 h normal (sim time)', () => {
  const onDelay = duval.gate.onDelaySamples;
  const closeMs = duval.episode.closeAfterNormalH * MS_PER_HOUR;
  type Obs = { status: 1 | 2 | 3; rateExceeded: boolean };
  const NORMAL: Obs = { status: 1, rateExceeded: false };
  const RATE: Obs = { status: 2, rateExceeded: true };
  const STATUS2: Obs = { status: 2, rateExceeded: false };

  function run(obs: readonly Obs[], start: EpisodeState = EPISODE_IDLE): EpisodeState[] {
    const out: EpisodeState[] = [];
    let st = start;
    obs.forEach((o, i) => {
      st = episodeStep(st, { tsMs: T0_MS + i * DGA_PERIOD_MS, ...o }, duval);
      out.push(st);
    });
    return out;
  }

  it('config: on-delay is 2 samples, close after 48 h', () => {
    expect(onDelay).toBe(2);
    expect(duval.episode.closeAfterNormalH).toBe(48);
  });

  it('a healthy stream never opens an episode', () => {
    expect(run(Array(200).fill(NORMAL)).some((s) => s.open)).toBe(false);
  });

  it('one abnormal sample does not open (on-delay); two consecutive do', () => {
    const s = run([NORMAL, STATUS2, NORMAL, STATUS2, STATUS2]);
    expect(s.map((x) => x.open)).toEqual([false, false, false, false, true]);
  });

  it('onset = timestamp of the FIRST sample of the opening run', () => {
    const s = run([NORMAL, NORMAL, RATE, RATE, RATE]);
    expect(at(s, 3).open).toBe(true);
    expect(at(s, 3).onsetMs).toBe(T0_MS + 2 * DGA_PERIOD_MS);
    expect(at(s, 4).onsetMs).toBe(T0_MS + 2 * DGA_PERIOD_MS); // onset is fixed once open
  });

  it('rate exceedance alone opens (openOnRateExceedance)', () => {
    const rateOnly: Obs = { status: 1, rateExceeded: true };
    expect(at(run([rateOnly, rateOnly]), -1).open).toBe(true);
  });

  it('closes exactly closeAfterNormalH after the first normal sample, not before', () => {
    const periodsTo48h = closeMs / DGA_PERIOD_MS; // 48 hourly samples
    const obs = [RATE, RATE, RATE, ...Array<Obs>(periodsTo48h + 2).fill(NORMAL)];
    const s = run(obs);
    const firstNormal = 3;
    expect(at(s, firstNormal + periodsTo48h - 1).open).toBe(true); // 47 h after first normal
    expect(at(s, firstNormal + periodsTo48h).open).toBe(false); // 48 h after first normal
    expect(at(s, firstNormal + periodsTo48h).onsetMs).toBeNull();
  });

  it('an abnormal sample during the normal stretch restarts the 48 h clock', () => {
    const p = closeMs / DGA_PERIOD_MS;
    const obs = [
      RATE,
      RATE,
      ...Array<Obs>(30).fill(NORMAL),
      STATUS2,
      ...Array<Obs>(p + 1).fill(NORMAL),
    ];
    const s = run(obs);
    const oldFirstNormal = 2;
    const newFirstNormal = 33;
    expect(at(s, oldFirstNormal + p).open).toBe(true); // 48 h after the old first-normal: still open
    expect(at(s, newFirstNormal + p - 1).open).toBe(true); // 47 h after the new first-normal
    expect(at(s, newFirstNormal + p).open).toBe(false); // 48 h after the new first-normal
  });

  it('a gas decaying at −20 ppm/day after a fault is not an exceedance, and the episode closes after 48 h', () => {
    // Noise-free CH₄ (stays in L1 throughout): background → +40 ppm/day for 1 day (rising fault)
    // → −20 ppm/day back to background → flat. Status and rates come from the real functions.
    const peakD = 1;
    const ch4 = (d: number): number =>
      d <= peakD ? BG.ch4 + 40 * d : Math.max(BG.ch4, BG.ch4 + 40 * peakD - 20 * (d - peakD));
    const n = 24 * 8;
    const hist: DgaSample[] = series(n, ch4).map(({ tsMs, ppm }) => ({
      tsMs,
      ppm: withGas(BG, { ch4: ppm }),
    }));

    let st = EPISODE_IDLE;
    let opened = false;
    let firstNormalIdx: number | null = null;
    let closedIdx: number | null = null;
    for (let i = 0; i < n; i++) {
      const sample = at(hist, i);
      const rates = gasRates(hist.slice(0, i + 1), dga);
      const exceeded = rateExceedances(rates, dga).length > 0;
      const status = dgaStatus(sample.ppm, rates, false, dga);
      expect(gasBand('ch4', sample.ppm.ch4, dga), `ch4 band @${i}`).toBe(1);
      st = episodeStep(st, { tsMs: sample.tsMs, status, rateExceeded: exceeded }, duval);
      opened ||= st.open;

      const d = (sample.tsMs - T0_MS) / MS_PER_DAY;
      // A full 24 h window inside the decay: slope is −20, and that is not an exceedance.
      if (d >= peakD + 1 && d <= peakD + 2) {
        expectWithin(rates.ch4, -20, 1e-6, `decay slope @${i}`);
        expect(exceeded, `decay exceedance @${i}`).toBe(false);
      }
      if (opened && firstNormalIdx === null && status === 1 && !exceeded) firstNormalIdx = i;
      if (opened && closedIdx === null && !st.open) closedIdx = i;
    }

    expect(opened).toBe(true);
    const fn = must(firstNormalIdx, 'first normal sample');
    const cl = must(closedIdx, 'episode close');
    expect(at(hist, cl).tsMs - at(hist, fn).tsMs).toBe(closeMs);
  });
});

// ---------------------------------------------------------------- CO₂/CO

describe('co2CoRatio: PAPER_INVOLVED when CO₂/CO < 3 and CO rising (§4.4, DECISIONS 28 Nov)', () => {
  const pi = dga.paperInvolvement;
  const coRising = pi.coRisingAbovePpmPerDay + 1;

  it('healthy cumulative ratio 3000/300 = 10 → not flagged (no episode → cumulative basis)', () => {
    const r = co2CoRatio(BG, null, coRising, dga);
    expect(r.basis).toBe('cumulative');
    expectWithin(r.ratio, 10, 1e-9, 'ratio');
    expect(r.code).toBeNull();
  });

  it('DECISIONS example: incremental CO +40, CO₂ +80 → ratio 2, CO rising → PAPER_INVOLVED', () => {
    const cur = withGas(BG, { co: BG.co + 40, co2: BG.co2 + 80 });
    const r = co2CoRatio(cur, BG, 40, dga);
    expect(r.basis).toBe('incremental');
    expectWithin(r.ratio, 2, 1e-9, 'ratio');
    expect(r.code).toBe('PAPER_INVOLVED');
    // The same gases on a cumulative basis read (3080/340 ≈ 9.1) and mask the fault:
    expect(co2CoRatio(cur, null, 40, dga).code).toBeNull();
  });

  it('ratio < 3 but CO not rising (slope ≤ 10, or null) → not flagged', () => {
    const cur = withGas(BG, { co: BG.co + 40, co2: BG.co2 + 80 });
    expect(co2CoRatio(cur, BG, pi.coRisingAbovePpmPerDay, dga).code).toBeNull();
    expect(co2CoRatio(cur, BG, null, dga).code).toBeNull();
  });

  it('ratio exactly 3 → not flagged (strict <)', () => {
    const cur = withGas(BG, { co: BG.co + 40, co2: BG.co2 + 120 });
    const r = co2CoRatio(cur, BG, coRising, dga);
    expectWithin(r.ratio, 3, 1e-9, 'ratio');
    expect(r.code).toBeNull();
  });

  it('incremental CO ≤ 0 → ratio null, not flagged', () => {
    const r = co2CoRatio(withGas(BG, { co2: BG.co2 + 500 }), BG, coRising, dga);
    expect(r.ratio).toBeNull();
    expect(r.code).toBeNull();
  });

  it('incremental CO₂ = 0 with CO rising → ratio 0 → flagged', () => {
    const r = co2CoRatio(withGas(BG, { co: BG.co + 30 }), BG, coRising, dga);
    expect(r.ratio).toBe(0);
    expect(r.code).toBe('PAPER_INVOLVED');
  });
});
