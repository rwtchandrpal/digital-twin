/**
 * 30 sim-days of plant + devices at a 60 s step, timed (moved from sim/simulator.test.ts,
 * DECISIONS 29 Nov P8 f). Runs only via `npm run test:perf`, never in `npm test` or CI.
 * Expected: warm best < seed.budgetMs (200 ms). The frame count is also asserted, untimed, in
 * sim/simulator.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { Simulator } from '../../src/sim/simulator.js';
import { config, MON_T0_MS, report } from '../support.js';

const cfg = config();

describe('performance', () => {
  it('30 sim-days of plant + devices at a 60 s step (timed, reported)', () => {
    // Warm-up run, then best of 3: other test files run in parallel workers, and best-of is the
    // least contention-sensitive estimate. P5's whole seed (sim + core + DB) budget is seed.budgetMs.
    const once = (): { ms: number; n: number } => {
      let n = 0;
      const sim = new Simulator({ cfg, seed: 42, t0Ms: MON_T0_MS, speed: 60, deliver: () => n++ });
      const t = performance.now();
      for (let i = 0; i < 30 * 1440; i++) sim.step(60);
      return { ms: performance.now() - t, n };
    };
    const cold = once();
    const warm = [once(), once(), once()].map((r) => r.ms);
    const best = Math.min(...warm);
    report(
      `[perf] 30 sim-days plant + devices @ 60 s: cold ${cold.ms.toFixed(1)} ms, warm best ${best.toFixed(1)} ms ` +
        `(runs ${warm.map((m) => m.toFixed(1)).join(' / ')}), ${cold.n} frames`,
    );
    expect(cold.n).toBe(30 * 1440 + 30 * 24);
    expect(best).toBeLessThan(cfg.seed.budgetMs);
  });
});
