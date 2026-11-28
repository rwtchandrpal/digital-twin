/**
 * Seed budget (architecture §3.2 [revised 28 Nov], DECISIONS 28 Nov P4 item 4 and P5 (l)).
 *
 * Expected: seed_ms best of 3 warm runs ≤ seed.budgetMs (200). If over, ≤ seed.relaxedBudgetMs
 * (1,500, user decision 28 Nov) AND the server logged a reason (`seed.budgetNote`). History is never cut: every run
 * still has 46,740 edge frames and the day −21 THERM.HS alarm history.
 * The cold run is reported, not asserted (a single cold run was flaky under parallel load in P4).
 */
import { describe, expect, it } from 'vitest';
import { config, report } from '../support.js';
import { count, makeServer, nn } from './support.js';

const cfg = config();

describe('seed budget', () => {
  it('best of 3 warm ≤ 200 ms, else ≤ 1.5 s with a logged reason; history never cut', () => {
    const runs: { ms: number; note: string | null }[] = [];
    for (let i = 0; i < 4; i++) {
      const { srv } = makeServer({ seed: true });
      try {
        expect(srv.seed.edgeFrames).toBe(46_740);
        expect(
          count(srv, "SELECT count(*) FROM alarms WHERE rule_id = 'THERM.HS'"),
        ).toBeGreaterThan(0);
        runs.push({ ms: srv.seed.seedMs, note: srv.seed.budgetNote });
      } finally {
        srv.close();
      }
    }
    const [cold, ...warm] = runs;
    const best = Math.min(...warm.map((r) => r.ms));
    report(
      `P5 seed_ms cold ${nn(cold).ms.toFixed(1)}, warm ${warm.map((r) => r.ms.toFixed(1)).join(' / ')}, best ${best.toFixed(1)}`,
    );
    if (best <= cfg.seed.budgetMs) return;
    expect(best).toBeLessThanOrEqual(cfg.seed.relaxedBudgetMs);
    const bestRun = nn(warm.find((r) => r.ms === best));
    expect(bestRun.note).toMatch(/budget/i);
  });
});
