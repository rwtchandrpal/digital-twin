/**
 * P3 data-quality tests: architecture §4.6, with the 28 Nov P3 data-quality decisions
 * (docs/DECISIONS.md): spike vs the last non-spike sample with a max(1, dtMin) scale and
 * re-baseline, stuck over the whole identical run, stale with the speed-scaled floor.
 */
import { describe, expect, it } from 'vitest';
import { SpikeDetector, StuckDetector, isStale, staleThresholdMs } from '../src/quality.js';
import { MS_PER_HOUR, T0_MS, mulberry32, gaussian, tx01 } from './support.js';

const cfg = tx01();
const SEC = 1000;
const MIN = 60 * SEC;
const SPIKE_K = cfg.quality.spike.maxDeltaKPerMin; // 5 K
const REBASELINE = cfg.quality.spike.rebaselineSamples; // 5
const STUCK_N = cfg.quality.stuck.windowSamples; // 30

describe('SpikeDetector: |θ − θref| > 5 K × max(1, dtMin), θref = last non-spike sample', () => {
  it('flags one 135 °C sample in a 90 °C, 1-min series; the return to 90 is not a spike', () => {
    const d = new SpikeDetector(cfg);
    const flags = [90, 90, 135, 90, 90].map((v, i) => d.check(T0_MS + i * MIN, v));
    expect(flags).toEqual([false, false, true, false, false]);
  });

  it('threshold is strict: exactly 5 K in 1 min is not a spike, 5.01 K is', () => {
    const a = new SpikeDetector(cfg);
    a.check(T0_MS, 90);
    expect(a.check(T0_MS + MIN, 90 + SPIKE_K)).toBe(false);
    const b = new SpikeDetector(cfg);
    b.check(T0_MS, 90);
    expect(b.check(T0_MS + MIN, 90 + SPIKE_K + 0.01)).toBe(true);
  });

  it('dtMin is the time since the previous sample, so a held step stays flagged', () => {
    // 90 at t0, then 100 every minute. If dt were measured from θref (t0), the allowance would
    // grow to 10 K at the 2nd sample and the step would be accepted without a re-baseline.
    const d = new SpikeDetector(cfg);
    d.check(T0_MS, 90);
    expect(d.check(T0_MS + MIN, 100)).toBe(true);
    expect(d.check(T0_MS + 2 * MIN, 100)).toBe(true);
  });

  it('scales with dtMin above 1 min: a 2-min gap allows 10 K', () => {
    const a = new SpikeDetector(cfg);
    a.check(T0_MS, 90);
    expect(a.check(T0_MS + 2 * MIN, 99.9)).toBe(false);
    const b = new SpikeDetector(cfg);
    b.check(T0_MS, 90);
    expect(b.check(T0_MS + 2 * MIN, 100.1)).toBe(true);
  });

  it('does not scale down below 1 min: FO noise at 1-s frames (σ 0.5 K) is never a spike', () => {
    // A literal per-minute rate would flag every 1-s frame (|Δ| ≈ 0.7 K / (1/60 min) ≈ 42 K/min).
    const d = new SpikeDetector(cfg);
    const rng = mulberry32(7);
    const sigma = cfg.sim.sensorNoise.hotSpotFoSigmaC;
    let flagged = 0;
    for (let i = 0; i < 3600; i++) {
      if (d.check(T0_MS + i * SEC, 95 + sigma * gaussian(rng))) flagged++;
    }
    expect(flagged).toBe(0);
  });

  it('compares against the last non-spike sample, not the previous raw sample', () => {
    // 90, 135 (spike), 131 (vs 90 → still a spike, though only 4 K from 135), 91 (vs 90 → ok).
    const d = new SpikeDetector(cfg);
    const flags = [90, 135, 131, 91].map((v, i) => d.check(T0_MS + i * MIN, v));
    expect(flags).toEqual([false, true, true, false]);
  });

  it(`re-baselines after ${REBASELINE} consecutive spikes: a real step is accepted afterwards`, () => {
    // 90, then a held 100 °C. Samples 1..5 at 100 are flagged; the 5th becomes θref.
    const d = new SpikeDetector(cfg);
    d.check(T0_MS, 90);
    const flags = Array.from({ length: REBASELINE + 2 }, (_, i) =>
      d.check(T0_MS + (i + 1) * MIN, 100),
    );
    expect(flags).toEqual([
      ...Array<boolean>(REBASELINE).fill(true),
      false, // 6th: compared with the 5th (100) → not a spike
      false,
    ]);
  });

  it('the first sample ever is never a spike', () => {
    expect(new SpikeDetector(cfg).check(T0_MS, 150)).toBe(false);
  });
});

describe('StuckDetector: ≥ 30 identical samples AND load moved > 0.1 pu over that run', () => {
  const ramp = (i: number): number => 0.5 + (0.2 * i) / (STUCK_N - 1); // 0.5 → 0.7 pu

  it(`flags the ${STUCK_N}th identical sample when the load ramps 0.5 → 0.7 pu`, () => {
    const d = new StuckDetector(cfg);
    const flags = Array.from({ length: STUCK_N }, (_, i) => d.check(88.4, ramp(i)));
    expect(flags.slice(0, STUCK_N - 1).every((f) => !f)).toBe(true);
    expect(flags[STUCK_N - 1]).toBe(true);
  });

  it(`negative: ${STUCK_N} identical samples with a flat load → not stuck`, () => {
    const d = new StuckDetector(cfg);
    const flags = Array.from({ length: STUCK_N * 2 }, () => d.check(88.4, 0.5));
    expect(flags.some((f) => f)).toBe(false);
  });

  it('negative: load moved only 0.05 pu over the run → not stuck', () => {
    const d = new StuckDetector(cfg);
    const flags = Array.from({ length: STUCK_N }, (_, i) =>
      d.check(88.4, 0.5 + (0.05 * i) / (STUCK_N - 1)),
    );
    expect(flags.some((f) => f)).toBe(false);
  });

  it('one changed value restarts the run', () => {
    const d = new StuckDetector(cfg);
    for (let i = 0; i < STUCK_N - 1; i++) d.check(88.4, ramp(i));
    expect(d.check(88.5, 0.7)).toBe(false); // value changed
    // Run lengths 2..29: not yet stuck. The next identical sample makes the run 30 long.
    const after = Array.from({ length: STUCK_N - 2 }, (_, i) => d.check(88.5, ramp(i)));
    expect(after.some((f) => f)).toBe(false);
    expect(d.check(88.5, 0.7)).toBe(true);
  });

  it('stays stuck after the load stops moving (range is over the whole run)', () => {
    const d = new StuckDetector(cfg);
    for (let i = 0; i < STUCK_N; i++) d.check(88.4, ramp(i));
    const later = Array.from({ length: 60 }, () => d.check(88.4, 0.7));
    expect(later.every((f) => f)).toBe(true);
  });
});

describe('stale: threshold = max(3 × period, (2 s + 2 s) × speed), §4.6', () => {
  it('edge-1: 4 s at ×1 (speed floor wins over 3 × 1 s)', () => {
    expect(staleThresholdMs(1 * SEC, 1, cfg)).toBe(4 * SEC);
  });
  it('edge-1: 240 s at ×60 (60-s frames; speed floor 4 s × 60)', () => {
    expect(staleThresholdMs(60 * SEC, 60, cfg)).toBe(240 * SEC);
  });
  it('edge-1: 4 h at ×3600 (speed floor 4 s × 3600 ≫ 3 × 60 s)', () => {
    expect(staleThresholdMs(60 * SEC, 3600, cfg)).toBe(4 * MS_PER_HOUR);
  });
  it('dga-1: 3 h at ×1 (3 × 1 h period wins)', () => {
    expect(staleThresholdMs(MS_PER_HOUR, 1, cfg)).toBe(3 * MS_PER_HOUR);
  });
  it('dga-1: 4 h at ×3600 (speed floor wins)', () => {
    expect(staleThresholdMs(MS_PER_HOUR, 3600, cfg)).toBe(4 * MS_PER_HOUR);
  });

  it('isStale is strict (> threshold); never applied → stale', () => {
    const thr = staleThresholdMs(1 * SEC, 1, cfg);
    expect(isStale(T0_MS, T0_MS + thr, thr)).toBe(false);
    expect(isStale(T0_MS, T0_MS + thr + 1, thr)).toBe(true);
    expect(isStale(null, T0_MS, thr)).toBe(true);
  });

  it('a 20-min outage goes stale at ×60 but not at ×3600 (P5/P7 demos run at ×60)', () => {
    const outageMs = cfg.sim.chaos.outageMin * MIN;
    expect(isStale(T0_MS, T0_MS + outageMs, staleThresholdMs(60 * SEC, 60, cfg))).toBe(true);
    expect(isStale(T0_MS, T0_MS + outageMs, staleThresholdMs(60 * SEC, 3600, cfg))).toBe(false);
  });
});
