/**
 * Gap substeps (DECISIONS 28 Nov P5 (e), architecture §7.2 [revised]):
 * across a gap > maxStepSec the twin runs ⌈gap / maxStepSec⌉ substeps holding the PREVIOUS
 * frame's inputs, the new frame's inputs on the final substep only; ageing integrates over the
 * same substeps, the held ones at the held last good FO hot spot (model θh if that frame's FO
 * was bad) [D, AI choice, for review; revised 28 Nov on review, was the model θh].
 *
 * Expected values:
 *  (1) 5 sim-h gap at constant inputs, starting mid-transient (load step 0.6 → 1.0 pu just
 *      before the gap) → θh finite and within 0.3 K of a gap-free run at 60 s frames (user
 *      criterion). With identical inputs the substeps reproduce the gap-free run, so ageing
 *      matches 299·V(FO of the frame before the gap)·Δt + V(θh of the new frame)·Δt to 1e-9
 *      relative (300 substeps of 60 s).
 *  (2) ×3600 with chaos late (and reorder) on for 30 wall-s → gaps occur, no NaN/NULL model
 *      value on any applied row, no THERM.* alarm of warning severity or above (normal state).
 * Mutation: a single Euler step over the whole gap → (1) fails (dt/(k22·τw) ≈ 21 → divergence).
 */
import { describe, expect, it } from 'vitest';
import { ageingRate, type EdgeFrame } from '@twin/domain';
import { TwinCore, type EdgeApplied } from '../../src/core/twinCore.js';
import { config, MON_T0_MS, MS_PER_HOUR, MS_PER_MIN } from '../support.js';
import { count, edgeFrame, makeServer, tickN, nn } from './support.js';

const cfg = config();
const STEP_MS = MS_PER_MIN;
const PRE = 30; // frames at 0.6 pu
const GAP_FRAMES = 300; // 5 h at 60 s

/** FO with a small deterministic wobble so the STUCK detector never trips. */
const fo = (i: number): number => 75 + 0.05 * (i % 7);

function frame(i: number, loadPu: number): EdgeFrame {
  return edgeFrame(i, MON_T0_MS + i * STEP_MS, { load_pu: loadPu, hotspot_fo_c: fo(i) });
}

function applied(o: ReturnType<TwinCore['applyEdge']>): EdgeApplied {
  if (o === null) throw new Error('frame not applied');
  return o;
}

describe('gap substeps (§7.2 [revised 28 Nov])', () => {
  it('(1) 5 sim-h gap mid-transient → θh within 0.3 K of the gap-free run; ageing over the same substeps', () => {
    const a = new TwinCore(cfg, { speed: 60 });
    const b = new TwinCore(cfg, { speed: 60 });
    for (let i = 1; i <= PRE; i++) {
      applied(a.applyEdge(frame(i, 0.6)));
      applied(b.applyEdge(frame(i, 0.6)));
    }
    // Load step: the frame right before the gap already carries 1.0 pu.
    const stepA = applied(a.applyEdge(frame(PRE + 1, 1.0)));
    const lastB = applied(b.applyEdge(frame(PRE + 1, 1.0)));
    expect(lastB.model.hotSpotC).toBe(stepA.model.hotSpotC);

    const gapFree: EdgeApplied[] = [];
    for (let i = PRE + 2; i <= PRE + 1 + GAP_FRAMES; i++)
      gapFree.push(applied(a.applyEdge(frame(i, 1.0))));
    const endA = nn(gapFree.at(-1));

    const lolBefore = lastB.lolH;
    const endB = applied(b.applyEdge(frame(PRE + 1 + GAP_FRAMES, 1.0)));

    expect(Number.isFinite(endB.model.hotSpotC)).toBe(true);
    expect(Number.isFinite(endB.model.topOilC)).toBe(true);
    expect(Math.abs(endB.model.hotSpotC - endA.model.hotSpotC)).toBeLessThanOrEqual(0.3);
    expect(Math.abs(endB.model.topOilC - endA.model.topOilC)).toBeLessThanOrEqual(0.3);

    // Ageing: held substeps at the held last good FO (the frame before the gap, FO good), the
    // final substep at the new frame's θh source.
    expect(lastB.hotSpotSource).toBe('fo');
    const dtH = STEP_MS / MS_PER_HOUR;
    const expected =
      lolBefore +
      (GAP_FRAMES - 1) * ageingRate(fo(PRE + 1), cfg.ageing) * dtH +
      ageingRate(endB.hotSpotC, cfg.ageing) * dtH;
    expect(Math.abs(endB.lolH - expected) / expected).toBeLessThan(1e-9);
  });

  it('(2) ×3600, chaos late + reorder for 30 wall-s → gaps, no NaN, no THERM.* warning or above', () => {
    const { srv, wall } = makeServer({ speed: 3600 });
    try {
      srv.sim.configureChaos({ enabled: true, lateRate: 0.3, reorderRate: 0.1, dupRate: 0 });
      tickN(srv, wall, 30);
      const st = srv.stats();
      expect(st.gaps).toBeGreaterThan(0);
      expect(st.late).toBeGreaterThan(0);
      expect(
        count(
          srv,
          "SELECT count(*) FROM telemetry WHERE arrival <> 'late' AND (hotspot_model_c IS NULL OR top_oil_model_c IS NULL OR lol_h IS NULL)",
        ),
      ).toBe(0);
      for (const h of srv.core.history) {
        expect(Number.isFinite(h.model.hotSpotC)).toBe(true);
        expect(Number.isFinite(h.lolH)).toBe(true);
      }
      const thermal = srv.core.events.filter(
        (e) =>
          e.ruleId.startsWith('THERM.') &&
          ['RAISE', 'ESCALATE', 'REACTIVATE'].includes(e.transition) &&
          e.severity !== 'info',
      );
      expect(thermal).toEqual([]);
    } finally {
      srv.close();
    }
  });
});
