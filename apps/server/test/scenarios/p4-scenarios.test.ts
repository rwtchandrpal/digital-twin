/**
 * P4 scenario criteria: the simulator's frames fed straight into the minimal twin core
 * (apps/server/src/core/twinCore.ts: quality → thermal → residual → ageing → AlarmEngine;
 * DGA → status / rates / gate / incremental Duval → alarms). No ingest transport, no DB (P5).
 *
 * Expected values (implementation_plan P4, DECISIONS 28 Nov):
 *  - normal 3 days: plant measured peak θh 95.5 ± 2 °C, 0 alarms of warning severity or above;
 *  - THERMAL_FAULT 20 ppm/day, ×3600, 5 days: incremental Duval T1 → T2 → T3, T2 ≈ day 1.46,
 *    T3 ≈ day 3.83 (noise-free run, ±0.05 d ≈ 1 hourly sample); DGA.C2H2 not asserted absent;
 *  - ARCING: first DGA sample after onset raises DGA.C2H2 (critical) and Duval is D2;
 *  - COOLING_DEGRADATION sev 1.0 at 85 MVA: COOL.RESIDUAL raises 40–55 sim-min after onset.
 */
import { describe, expect, it } from 'vitest';
import {
  pdBaseline,
  type AlarmEvent,
  type DuvalZone,
  type EdgeFrame,
  type Frame,
  type Severity,
  type TxConfig,
} from '@twin/domain';
import { TwinCore, type DgaApplied } from '../../src/core/twinCore.js';
import { Simulator, type SimulatorOptions } from '../../src/sim/simulator.js';
import {
  at,
  config,
  MON_T0_MS,
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MIN,
  noiseFreeConfig,
  report,
} from '../support.js';

const WARNING_OR_ABOVE: ReadonlySet<Severity> = new Set(['warning', 'alarm', 'critical']);
const annunciations = (evs: readonly AlarmEvent[]): AlarmEvent[] =>
  evs.filter(
    (e) =>
      (e.transition === 'RAISE' || e.transition === 'ESCALATE' || e.transition === 'REACTIVATE') &&
      WARNING_OR_ABOVE.has(e.severity),
  );

/** Simulator wired to a twin core. Frames go sim → core directly (in order, no chaos). */
function rig(cfg: TxConfig, opts: Partial<SimulatorOptions> & { pdBaselinePc?: number | null }) {
  const speed = opts.speed ?? 60;
  const core = new TwinCore(cfg, { speed, pdBaselinePc: opts.pdBaselinePc ?? null });
  const edge: EdgeFrame[] = [];
  const dga: { frame: Frame; out: DgaApplied }[] = [];
  const applied = (o: DgaApplied | null): DgaApplied => {
    if (o === null) throw new Error('DGA frame not applied');
    return o;
  };
  const sim = new Simulator({
    cfg,
    seed: 42,
    t0Ms: MON_T0_MS,
    ...opts,
    speed,
    deliver: (f) => {
      if (f.kind === 'edge') {
        edge.push(f);
        core.applyEdge(f);
      } else {
        dga.push({ frame: f, out: applied(core.applyDga(f)) });
      }
    },
  });
  return { sim, core, edge, dga };
}

describe('normal operation, 3 sim-days, seed 42, ×60 (65/50 °C fan controller)', () => {
  it('plant measured peak θh 95.5 ± 2 °C and zero alarms of warning severity or above', () => {
    const cfg = config();
    // PD baseline (§4.5 is learned at boot in P5): learn it here from the first day of the run.
    const warm = rig(cfg, {});
    warm.sim.runFor(MS_PER_DAY);
    const base = pdBaseline(
      warm.edge.map((f) => ({ tsMs: f.eventTs, pdMaxPc: f.ch.pd_max_pc })),
      MON_T0_MS,
      MON_T0_MS + MS_PER_DAY,
      cfg.pd.baseline.meanWindowH * MS_PER_HOUR,
    );
    expect(base).not.toBeNull();

    const r = rig(cfg, { pdBaselinePc: base });
    r.sim.runFor(3 * MS_PER_DAY);
    const peak = Math.max(...r.edge.map((f) => f.ch.hotspot_fo_c));
    const events = r.core.events;
    const alarms = annunciations(events);
    const info = events.filter((e) => e.transition === 'RAISE' && e.severity === 'info');
    report(
      `[normal 3 d] peak FO θh ${peak.toFixed(2)} °C, model peak ${Math.max(...r.core.history.map((h) => h.model.hotSpotC)).toFixed(2)} °C, ` +
        `max |residual| ${Math.max(...r.core.history.map((h) => Math.abs(h.residualK ?? 0))).toFixed(2)} K, ` +
        `alarms ${alarms.length}, info alerts ${info.length} (${info.map((e) => e.ruleId).join(', ') || 'none'})`,
    );
    expect(Math.abs(peak - 95.5)).toBeLessThanOrEqual(2);
    expect(alarms.map((e) => `${e.ruleId}@${e.severity}`)).toEqual([]);
    expect(r.dga).toHaveLength(72);
    expect(r.dga.every((d) => d.out.status === 1)).toBe(true);
  });
});

describe('normal operation, noise-free plant (architecture §4.1 table)', () => {
  it('plant peak θh with the 65/50 °C controller over 3 weekdays = 95.5 °C (±0.2, the P1 tolerance)', () => {
    const r = rig(noiseFreeConfig(), {});
    r.sim.runFor(3 * MS_PER_DAY);
    const peak = Math.max(...r.edge.map((f) => f.ch.hotspot_fo_c));
    expect(Math.abs(peak - 95.5)).toBeLessThanOrEqual(0.2);
    expect(annunciations(r.core.events)).toEqual([]);
  });
});

/** Distinct consecutive values. */
const runs = <T>(xs: readonly T[]): T[] => xs.filter((x, i) => i === 0 || x !== xs[i - 1]);

describe('THERMAL_FAULT 20 ppm/day, ×3600, 5 sim-days after onset', () => {
  const PRE_DAYS = 8; // 7-day baseline window + 24 h OLS warm-up before onset

  function thermalFault(cfg: TxConfig) {
    const r = rig(cfg, { speed: 3600 });
    r.sim.runFor(PRE_DAYS * MS_PER_DAY);
    const rec = r.sim.injectScenario({ type: 'THERMAL_FAULT', severity: 20 });
    r.sim.runFor(5 * MS_PER_DAY);
    const after = r.dga.filter((d) => d.frame.eventTs > rec.tsStart);
    const zoned = after.flatMap((d) =>
      d.out.duval.incremental?.zone
        ? [
            {
              day: (d.frame.eventTs - rec.tsStart) / MS_PER_DAY,
              zone: d.out.duval.incremental.zone,
            },
          ]
        : [],
    );
    const first = (z: DuvalZone): number | undefined => zoned.find((x) => x.zone === z)?.day;
    return { r, rec, zoned, first };
  }

  it('noise-free: T1 → T2 → T3 in order, T2 at day 1.46 ± 0.05, T3 at day 3.83 ± 0.05', () => {
    const { zoned, first } = thermalFault(noiseFreeConfig());
    report(
      `[thermal fault, noise-free] first T1 ${first('T1')?.toFixed(3)} d, T2 ${first('T2')?.toFixed(3)} d, T3 ${first('T3')?.toFixed(3)} d`,
    );
    expect(runs(zoned.map((z) => z.zone))).toEqual(['T1', 'T2', 'T3']);
    expect(Math.abs((first('T2') ?? NaN) - 1.46)).toBeLessThanOrEqual(0.05);
    expect(Math.abs((first('T3') ?? NaN) - 3.83)).toBeLessThanOrEqual(0.05);
  });

  it('seed 42 with noise: first visits are T1, then T2, then T3 (in that order)', () => {
    const { r, zoned, first } = thermalFault(config());
    const order = runs(zoned.map((z) => z.zone));
    report(
      `[thermal fault, seed 42] first T1 ${first('T1')?.toFixed(3)} d, T2 ${first('T2')?.toFixed(3)} d, T3 ${first('T3')?.toFixed(3)} d; ` +
        `zone runs ${order.join('→')}; warning+ annunciations ${annunciations(r.core.events).length}`,
    );
    expect(order[0]).toBe('T1');
    const t1 = first('T1') ?? NaN;
    const t2 = first('T2') ?? NaN;
    const t3 = first('T3') ?? NaN;
    expect(t1).toBeLessThan(t2);
    expect(t2).toBeLessThan(t3);
    // Only thermal zones on the way (no PD / D1 / D2 / DT misclassification).
    expect(new Set(order)).toEqual(new Set(['T1', 'T2', 'T3']));
    // §4.8 budget for the scenario still holds end to end (DGA.C2H2 is allowed, not asserted).
    expect(annunciations(r.core.events).length).toBeLessThanOrEqual(6);
  });
});

describe('ARCING (default magnitude), ×3600', () => {
  it('first DGA sample after onset raises DGA.C2H2 (critical); Duval reads D2', () => {
    const cfg = config();
    const r = rig(cfg, { speed: 3600 });
    r.sim.runFor(8 * MS_PER_DAY); // ends exactly on a DGA sample
    const rec = r.sim.injectScenario({ type: 'ARCING' });
    r.sim.runFor(3 * MS_PER_HOUR);
    const after = r.dga.filter((d) => d.frame.eventTs > rec.tsStart);
    const s1 = at(after, 0);
    const s2 = at(after, 1);
    expect(s1.frame.eventTs - rec.tsStart).toBe(MS_PER_HOUR);
    const raise = s1.out.events.find((e) => e.ruleId === 'DGA.C2H2' && e.transition === 'RAISE');
    expect(raise?.severity).toBe('critical');
    expect(s1.out.status).toBe(3);
    // Sample 1: the Duval gate's 2-sample on-delay (DECISIONS 28 Nov, P2) still holds it closed.
    expect(s1.out.duval.cumulative.evaluated).toBe(false);
    // The composition already sits in D2, and the gated classification is D2 at the next sample.
    expect(s1.out.duvalUngatedZone).toBe('D2');
    expect(s2.out.duval.incremental?.zone).toBe('D2');
    expect(s2.out.duval.cumulative.zone).toBe('D2');
  });
});

describe('COOLING_DEGRADATION sev 1.0 at 85 MVA, 18 °C, ×60', () => {
  const constant = (v: number) => ({ next: () => v });

  function cooling(seed: number) {
    const cfg = config();
    const r = rig(cfg, { seed, sources: { load: constant(0.85), ambient: constant(18) } });
    r.sim.runFor(2 * MS_PER_HOUR); // healthy warm-up
    const rec = r.sim.injectScenario({ type: 'COOLING_DEGRADATION', severity: 1 });
    r.sim.runFor(2 * MS_PER_HOUR);
    const raise = r.core.events.find(
      (e) => e.ruleId === 'COOL.RESIDUAL' && e.transition === 'RAISE',
    );
    return { r, rec, raise };
  }

  it('COOL.RESIDUAL raises 40–55 sim-min after onset; fan_cmd still reads ON; derate 0.77 pu', () => {
    const { r, rec, raise } = cooling(42);
    expect(raise).toBeDefined();
    const minutes = ((raise?.tsMs ?? NaN) - rec.tsStart) / MS_PER_MIN;
    report(`[cooling, seed 42] COOL.RESIDUAL at +${minutes} min`);
    expect(minutes).toBeGreaterThanOrEqual(40);
    expect(minutes).toBeLessThanOrEqual(55);
    expect(r.edge.filter((f) => f.eventTs > rec.tsStart).every((f) => f.ch.fan_cmd === 1)).toBe(
      true,
    );
    expect(raise?.instance.explanation?.recommendation?.action).toEqual({
      type: 'DERATE',
      targetPu: 0.77,
    });
    // No COOL.RESIDUAL during the healthy warm-up.
    expect(r.core.events.filter((e) => e.tsMs < rec.tsStart)).toEqual([]);
  });

  it('holds across seeds 1–20 (sensor noise only moves the raise by a few minutes)', () => {
    const mins: number[] = [];
    for (let seed = 1; seed <= 20; seed++) {
      const { rec, raise } = cooling(seed);
      mins.push(((raise?.tsMs ?? NaN) - rec.tsStart) / MS_PER_MIN);
    }
    report(`[cooling, seeds 1–20] raise at +${Math.min(...mins)}…+${Math.max(...mins)} min`);
    for (const m of mins) {
      expect(m).toBeGreaterThanOrEqual(40);
      expect(m).toBeLessThanOrEqual(55);
    }
  });
});

describe('SENSOR_STUCK on the FO channel (normal profile, 05:00 local, ×60)', () => {
  it('SENSOR.hotspot_fo raises; no asset alarm; the residual is withheld while FO is bad', () => {
    const cfg = config();
    const r = rig(cfg, {});
    r.sim.runFor(5 * MS_PER_HOUR);
    const rec = r.sim.injectScenario({ type: 'SENSOR_STUCK' });
    r.sim.runFor(6 * MS_PER_HOUR);
    const after = r.edge.filter((f) => f.eventTs > rec.tsStart);
    expect(new Set(after.map((f) => f.ch.hotspot_fo_c)).size).toBe(1);
    const evs = r.core.events.filter((e) => e.tsMs > rec.tsStart);
    expect(evs.some((e) => e.ruleId === 'SENSOR.hotspot_fo' && e.transition === 'RAISE')).toBe(
      true,
    );
    expect(annunciations(evs).filter((e) => e.severity !== 'sensor')).toEqual([]);
    expect(evs.some((e) => e.ruleId === 'COOL.RESIDUAL')).toBe(false);
    const last = r.core.history.at(-1);
    expect(last?.residualK).toBeNull();
    expect(last?.hotSpotSource).toBe('model');
  });
});
