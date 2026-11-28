/**
 * Minimal twin core (pulled forward from P5, DECISIONS 28 Nov): per-frame orchestration of the
 * pure domain code. Unit checks of the wiring; the scenario criteria are in test/scenarios.
 */
import { describe, expect, it } from 'vitest';
import type { DgaFrame, EdgeFrame } from '@twin/domain';
import { TwinCore } from '../../src/core/twinCore.js';
import { config, MON_T0_MS, MS_PER_HOUR, MS_PER_MIN } from '../support.js';

const cfg = config();
let seq = 0;
const edge = (tsMs: number, ch: Partial<EdgeFrame['ch']> = {}, buffered?: boolean): EdgeFrame => ({
  v: 1,
  kind: 'edge',
  assetId: 'TX-01',
  deviceId: 'edge-1',
  seq: ++seq,
  eventTs: tsMs,
  ...(buffered === undefined ? {} : { buffered }),
  ch: {
    ambient_c: 18,
    load_pu: 0.85,
    top_oil_c: 60,
    hotspot_fo_c: 84,
    fan_cmd: 1,
    pd_max_pc: 20,
    pd_rate_pps: 5,
    ...ch,
  },
});
const dga = (tsMs: number, over: Partial<DgaFrame['ppm']> = {}): DgaFrame => ({
  v: 1,
  kind: 'dga',
  assetId: 'TX-01',
  deviceId: 'dga-1',
  seq: ++seq,
  eventTs: tsMs,
  ppm: { ...cfg.dga.backgroundPpm, ...over },
});

describe('TwinCore edge path', () => {
  it('initialises the thermal model at steady state on the first frame (no boot transient)', () => {
    const core = new TwinCore(cfg, { speed: 60 });
    const a = core.applyEdge(edge(MON_T0_MS));
    const b = core.applyEdge(edge(MON_T0_MS + MS_PER_MIN));
    expect(a?.model.hotSpotC).toBeCloseTo(b?.model.hotSpotC ?? NaN, 9);
    // Twin ONAF steady at 85 MVA, 18 °C (θo 59.8, θh ≈ 81.4): residual small vs 84 °C measured.
    expect(Math.abs(a?.residualK ?? NaN)).toBeLessThan(4);
    expect(a?.hotSpotSource).toBe('fo');
  });

  it('ageing accumulates from the boot life (28 % of 180,000 h) at V(θh source)', () => {
    const core = new TwinCore(cfg, { speed: 60 });
    const l0 = (cfg.assumptions.lifeConsumedAtBootPct / 100) * cfg.ageing.normalLifeH;
    // 1-min frames, no gap (≤ maxStepSec, one step each). The 1-h-gap input is its own test
    // below (§7.2 [revised 28 Nov] hold rule, DECISIONS 28 Nov (e)). Expected value unchanged.
    core.applyEdge(edge(MON_T0_MS, { hotspot_fo_c: 98 }));
    let r = null;
    for (let m = 1; m <= 60; m++)
      r = core.applyEdge(edge(MON_T0_MS + m * MS_PER_MIN, { hotspot_fo_c: 98 }));
    expect(r?.ageingV).toBeCloseTo(1, 9);
    expect((r?.lolH ?? 0) - l0).toBeCloseTo(1, 9); // 1 h at V = 1
  });

  // One frame after a 1-h gap (§7.2 [revised 28 Nov], DECISIONS 28 Nov (e)): ⌈3600 / 60⌉ = 60
  // substeps of 1 min; substeps 1…59 age at the HELD θh source (the previous frame's FO hot
  // spot if its quality was good, else the model θh), substep 60 at the new frame's θh.
  // V(θ) = 2^((θ − 98) / 6) (§4.2): V(98) = 1, V(104) = 2.
  describe('ageing across a 1-h gap (hold rule)', () => {
    const l0 = (cfg.assumptions.lifeConsumedAtBootPct / 100) * cfg.ageing.normalLifeH;
    const SUBSTEPS = 60;

    it('FO 98 → 98 (the original P4 input): ΔLoL = (59·1 + 1·1)/60 = 1 h', () => {
      const core = new TwinCore(cfg, { speed: 60 });
      core.applyEdge(edge(MON_T0_MS, { hotspot_fo_c: 98 }));
      const r = core.applyEdge(edge(MON_T0_MS + 60 * MS_PER_MIN, { hotspot_fo_c: 98 }));
      expect(r?.ageingV).toBeCloseTo(1, 9);
      expect((r?.lolH ?? 0) - l0).toBeCloseTo(1, 9);
    });

    it('FO 98 → 104: ΔLoL = (59·V(98) + 1·V(104))/60 = 61/60 h (one Euler step would give 2 h)', () => {
      const core = new TwinCore(cfg, { speed: 60 });
      core.applyEdge(edge(MON_T0_MS, { hotspot_fo_c: 98 }));
      const r = core.applyEdge(edge(MON_T0_MS + 60 * MS_PER_MIN, { hotspot_fo_c: 104 }));
      expect(r?.ageingV).toBeCloseTo(2, 9);
      expect((r?.lolH ?? 0) - l0).toBeCloseTo((SUBSTEPS - 1 + 2) / SUBSTEPS, 9);
    });

    it('previous FO bad (spike): held substeps age at the model θh', () => {
      // 98 → 150 in 1 min exceeds the 5 K/min spike limit (§4.6): that frame's FO is bad, so the
      // 59 held substeps use the model θh (steady at 0.85 pu, 18 °C, ONAF: θm ≈ 80.892 °C,
      // V ≈ 0.138572) and the final substep FO 98 (V = 1): ΔLoL ≈ (59·0.138572 + 1)/60 = 0.152930 h.
      const core = new TwinCore(cfg, { speed: 60 });
      core.applyEdge(edge(MON_T0_MS, { hotspot_fo_c: 98 }));
      const b = core.applyEdge(edge(MON_T0_MS + MS_PER_MIN, { hotspot_fo_c: 150 }));
      expect(b?.hotSpotSource).toBe('model');
      const thetaM = b?.model.hotSpotC ?? NaN;
      expect(thetaM).toBeCloseTo(80.892, 3);
      const vM = 2 ** ((thetaM - cfg.ageing.refHotSpotC) / cfg.ageing.doublingK);
      const r = core.applyEdge(edge(MON_T0_MS + 61 * MS_PER_MIN, { hotspot_fo_c: 98 }));
      expect(r?.hotSpotSource).toBe('fo');
      expect((r?.lolH ?? 0) - (b?.lolH ?? 0)).toBeCloseTo(((SUBSTEPS - 1) * vM + 1) / SUBSTEPS, 9);
      expect((r?.lolH ?? 0) - (b?.lolH ?? 0)).toBeCloseTo(0.15293, 5);
    });
  });

  it('ignores a frame at or before the last applied eventTs (live state only moves forward)', () => {
    const core = new TwinCore(cfg, { speed: 60 });
    core.applyEdge(edge(MON_T0_MS + MS_PER_MIN));
    expect(core.applyEdge(edge(MON_T0_MS))).toBeNull();
    expect(core.stats.outOfOrder).toBe(1);
  });

  it('buffered frames raise retrospective alarms', () => {
    const core = new TwinCore(cfg, { speed: 60 });
    for (let m = 0; m <= 10; m++)
      core.applyEdge(edge(MON_T0_MS + m * MS_PER_MIN, { load_pu: 1.4 }, true));
    const raise = core.events.find((e) => e.ruleId === 'LOAD.OVER' && e.transition === 'RAISE');
    expect(raise?.retrospective).toBe(true);
    expect(raise?.severity).toBe('alarm');
  });

  it('COMMS.STALE.edge-1 raises after the §4.6 threshold (240 s at ×60) and clears on data', () => {
    const core = new TwinCore(cfg, { speed: 60 });
    core.applyEdge(edge(MON_T0_MS));
    const edgeOnly = (evs: readonly { ruleId: string }[]) =>
      evs.filter((e) => e.ruleId === 'COMMS.STALE.edge-1');
    // dga-1 has never been applied, so it is stale from the start (§4.6 "never applied → stale").
    expect(edgeOnly(core.checkStale(MON_T0_MS + 240_000))).toEqual([]);
    const raised = core.checkStale(MON_T0_MS + 241_000);
    expect(raised.map((e) => [e.ruleId, e.transition, e.severity])).toContainEqual([
      'COMMS.STALE.edge-1',
      'RAISE',
      'sensor',
    ]);
    core.applyEdge(edge(MON_T0_MS + 300_000));
    const cleared = core.checkStale(MON_T0_MS + 301_000);
    expect(cleared.map((e) => [e.ruleId, e.transition])).toContainEqual([
      'COMMS.STALE.edge-1',
      'RTN',
    ]);
  });
});

describe('TwinCore DGA path', () => {
  it('healthy background: status 1, gate closed (no Duval zone even though it would read T2)', () => {
    const core = new TwinCore(cfg, { speed: 3600 });
    let out;
    for (let h = 1; h <= 30; h++) out = core.applyDga(dga(MON_T0_MS + h * MS_PER_HOUR));
    expect(out?.status).toBe(1);
    expect(out?.duval.cumulative.evaluated).toBe(false);
    expect(out?.duvalUngatedZone).toBe('T2');
    expect(out?.episode.open).toBe(false);
  });

  it('C₂H₂ jump 0.3 → 5.3 ppm raises DGA.C2H2 critical on that sample', () => {
    const core = new TwinCore(cfg, { speed: 3600 });
    for (let h = 1; h <= 10; h++) core.applyDga(dga(MON_T0_MS + h * MS_PER_HOUR));
    const out = core.applyDga(dga(MON_T0_MS + 11 * MS_PER_HOUR, { c2h2: 5.3 }));
    const e = out?.events.find((x) => x.ruleId === 'DGA.C2H2');
    expect(e?.transition).toBe('RAISE');
    expect(e?.severity).toBe('critical');
    expect(out?.status).toBe(3);
  });
});
