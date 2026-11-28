/**
 * SimClock + TickLoop (architecture §2.3, §3.1; P4 checklist).
 *   n = ceil(speed / maxStepSec) substeps per wall tick, dt = speed / n sim-seconds.
 *   ×1 → 1 × 1 s, ×60 → 1 × 60 s, ×600 → 10 × 60 s, ×3600 → 60 × 60 s. Pause stops sim time.
 * TickLoop is the only code that reads wall time; here it runs on an injected fake clock.
 */
import { describe, expect, it } from 'vitest';
import { SimClock, TickLoop, substepPlan } from '../../src/sim/clock.js';
import { config, MON_T0_MS } from '../support.js';

const cfg = config();

describe('substep plan (§2.3)', () => {
  it.each([
    [1, 1, 1],
    [60, 1, 60],
    [600, 10, 60],
    [3600, 60, 60],
  ])('×%i → n = %i, dt = %i s', (speed, n, dtSec) => {
    expect(substepPlan(speed, cfg.sim.clock.maxStepSec)).toEqual({ n, dtSec });
  });

  it('dt never exceeds maxStepSec, and n·dt = speed', () => {
    for (let speed = 1; speed <= 7200; speed += 7) {
      const { n, dtSec } = substepPlan(speed, 60);
      expect(dtSec).toBeLessThanOrEqual(60);
      expect(n * dtSec).toBeCloseTo(speed, 9);
      expect(n).toBe(Math.ceil(speed / 60));
    }
  });
});

describe('SimClock', () => {
  const make = (speed: number): SimClock => SimClock.fromConfig(cfg, MON_T0_MS, speed);

  it('starts at t0 with the default speed (×60) unless told otherwise', () => {
    const c = SimClock.fromConfig(cfg, MON_T0_MS);
    expect(c.nowMs).toBe(MON_T0_MS);
    expect(c.speed).toBe(60);
    expect(c.paused).toBe(false);
  });

  it.each([1, 60, 600, 3600])('one tick at ×%i advances exactly speed sim-seconds', (speed) => {
    const c = make(speed);
    const steps: [number, number][] = [];
    c.tick((dtSec, tsMs) => steps.push([dtSec, tsMs]));
    const { n, dtSec } = substepPlan(speed, 60);
    expect(steps).toHaveLength(n);
    expect(c.nowMs).toBe(MON_T0_MS + speed * 1000);
    steps.forEach(([dt, ts], i) => {
      expect(dt).toBe(dtSec);
      expect(ts).toBe(MON_T0_MS + (i + 1) * dtSec * 1000);
    });
  });

  it('×1 runs 1-s substeps', () => {
    const c = make(1);
    const dts: number[] = [];
    for (let i = 0; i < 5; i++) c.tick((dt) => dts.push(dt));
    expect(dts).toEqual([1, 1, 1, 1, 1]);
  });

  it('pause stops sim time; resume continues from the same instant', () => {
    const c = make(60);
    c.tick();
    c.setPaused(true);
    let calls = 0;
    for (let i = 0; i < 10; i++) c.tick(() => calls++);
    expect(calls).toBe(0);
    expect(c.nowMs).toBe(MON_T0_MS + 60_000);
    c.setPaused(false);
    c.tick();
    expect(c.nowMs).toBe(MON_T0_MS + 120_000);
  });

  it('rejects a speed outside sim.clock.speeds', () => {
    const c = make(60);
    expect(() => c.setSpeed(120)).toThrow(/speed/);
    c.setSpeed(3600);
    expect(c.speed).toBe(3600);
  });

  it('advance(dtSec) moves sim time by one explicit step (seed tiers)', () => {
    const c = make(60);
    expect(c.advance(1)).toBe(MON_T0_MS + 1000);
    expect(c.advance(60)).toBe(MON_T0_MS + 61_000);
    expect(() => c.advance(61)).toThrow(/maxStepSec/);
    expect(() => c.advance(0)).toThrow();
  });
});

describe('TickLoop (drift-corrected 1 Hz, fake wall clock)', () => {
  /** Fake wall clock + timer queue. `work` is how long each tick takes on the wall clock. */
  function harness(workMs: (tick: number) => number) {
    let now = 1000;
    let pending: { at: number; fn: () => void } | null = null;
    const fired: number[] = [];
    const loop = new TickLoop(
      () => {
        fired.push(now);
        now += workMs(fired.length);
      },
      {
        periodMs: 1000,
        now: () => now,
        schedule: (fn, ms) => {
          pending = { at: now + ms, fn };
          return pending;
        },
        cancel: () => {
          pending = null;
        },
      },
    );
    const runUntil = (wall: number): void => {
      while (pending && pending.at <= wall) {
        const p: { at: number; fn: () => void } = pending;
        pending = null;
        now = Math.max(now, p.at);
        p.fn();
      }
    };
    return { loop, fired, runUntil };
  }

  it('fires on the 1 s grid even when each tick takes 300 ms (no drift)', () => {
    const h = harness(() => 300);
    h.loop.start();
    h.runUntil(1000 + 10_000);
    expect(h.fired.slice(0, 10)).toEqual([
      2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000,
    ]);
    expect(h.loop.stats.overruns).toBe(0);
  });

  it('an overrun > 1 tick is counted and not caught up (§8)', () => {
    const h = harness((i) => (i === 3 ? 3500 : 100));
    h.loop.start();
    h.runUntil(20_000);
    expect(h.loop.stats.overruns).toBe(1);
    // After the 3.5 s tick at wall 4000 (ends 7500), the next tick is one period later, not a burst.
    const after = h.fired.filter((t) => t > 4000);
    expect(after[0]).toBe(8500);
    expect(after[1]).toBe(9500);
  });

  it('stop() cancels the pending tick', () => {
    const h = harness(() => 0);
    h.loop.start();
    h.runUntil(3000);
    h.loop.stop();
    h.runUntil(10_000);
    expect(h.fired).toEqual([2000, 3000]);
  });
});
