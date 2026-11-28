/**
 * P4 scenario criteria: the simulator's frames fed straight into the minimal twin core
 * (apps/server/src/core/twinCore.ts: quality → thermal → residual → ageing → AlarmEngine;
 * DGA → status / rates / gate / incremental Duval → alarms). No ingest transport, no DB (P5).
 *
 * Expected values (implementation_plan P4, DECISIONS 28 Nov):
 *  - normal 3 days [revised 28 Nov]: noise-free plant peak θh 95.45 ± 0.2 °C; with noise, a
 *    100-seed sweep has 0 alarms of warning severity or above on every seed;
 *  - THERMAL_FAULT 20 ppm/day, ×3600, 5 days: incremental Duval T1 → T2 → T3, T2 at day 1.42,
 *    T3 at day 3.79 [revised 28 Nov] (noise-free run, ±0.05 d ≈ 1 hourly sample); DGA.C2H2 not
 *    asserted absent;
 *  - ARCING [revised 28 Nov]: DGA.C2H2 critical and Status 3 at the first sample after onset;
 *    gated Duval D2 at the second sample (+2 h, 2-sample gate on-delay); HI DGA factor 0 and
 *    HI ≤ 30 (Very Poor) by +2 h;
 *  - COOLING_DEGRADATION sev 1.0 at 85 MVA: COOL.RESIDUAL raises 40–55 sim-min after onset.
 */
import { describe, expect, it } from 'vitest';
import {
  computeHealthIndex,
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

/** 3-day normal run for one seed, with the PD baseline learned from a 1-day warm-up (§4.5). */
function normalRun(cfg: TxConfig, seed: number) {
  const warm = rig(cfg, { seed });
  warm.sim.runFor(MS_PER_DAY);
  const base = pdBaseline(
    warm.edge.map((f) => ({ tsMs: f.eventTs, pdMaxPc: f.ch.pd_max_pc })),
    MON_T0_MS,
    MON_T0_MS + MS_PER_DAY,
    cfg.pd.baseline.meanWindowH * MS_PER_HOUR,
  );
  expect(base).not.toBeNull();
  const r = rig(cfg, { seed, pdBaselinePc: base });
  r.sim.runFor(3 * MS_PER_DAY);
  const peak = Math.max(...r.edge.map((f) => f.ch.hotspot_fo_c));
  const alarms = annunciations(r.core.events);
  const info = r.core.events.filter((e) => e.transition === 'RAISE' && e.severity === 'info');
  return { r, peak, alarms, info };
}

const quantile = (sorted: readonly number[], q: number): number => {
  // Linear interpolation between order statistics (type 7).
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  const a = at(sorted, lo);
  return lo + 1 < sorted.length ? a + (h - lo) * (at(sorted, lo + 1) - a) : a;
};

describe('normal operation, 3 sim-days, 100-seed sweep with noise, ×60 [revised 28 Nov]', () => {
  it('zero alarms of warning severity or above on every seed (1–100)', () => {
    const cfg = config();
    const peaks: number[] = [];
    const infoCounts: number[] = [];
    const infoRules = new Map<string, number>();
    const failures: string[] = [];
    const statusNotes: string[] = [];
    for (let seed = 1; seed <= 100; seed++) {
      const { r, peak, alarms, info } = normalRun(cfg, seed);
      peaks.push(peak);
      infoCounts.push(info.length);
      for (const e of info) infoRules.set(e.ruleId, (infoRules.get(e.ruleId) ?? 0) + 1);
      if (alarms.length > 0)
        failures.push(`seed ${seed}: ${alarms.map((e) => `${e.ruleId}@${e.severity}`).join(', ')}`);
      const nonNormal = r.dga.filter((d) => d.out.status !== 1);
      if (nonNormal.length > 0)
        statusNotes.push(
          `seed ${seed}: ${nonNormal.length} DGA samples with status ≠ 1 (${nonNormal
            .map((d) => `${d.out.status}@${(d.frame.eventTs - MON_T0_MS) / MS_PER_HOUR}h`)
            .join(', ')})`,
        );
    }
    const sorted = [...peaks].sort((a, b) => a - b);
    const seedsWithInfo = infoCounts.filter((n) => n > 0).length;
    report(
      `[normal 3 d, seeds 1–100] peak FO θh p5 ${quantile(sorted, 0.05).toFixed(2)} / ` +
        `median ${quantile(sorted, 0.5).toFixed(2)} / p95 ${quantile(sorted, 0.95).toFixed(2)} / ` +
        `min ${at(sorted, 0).toFixed(2)} / max ${at(sorted, sorted.length - 1).toFixed(2)} °C; ` +
        `info alerts total ${infoCounts.reduce((a, b) => a + b, 0)} on ${seedsWithInfo} seeds, ` +
        `max per seed ${Math.max(...infoCounts)} (${[...infoRules].map(([k, v]) => `${k} ×${v}`).join(', ') || 'none'}); ` +
        `warning+ failures ${failures.length}; DGA status ≠ 1: ${statusNotes.join('; ') || 'none'}`,
    );
    expect(failures).toEqual([]);
    expect(statusNotes).toEqual([]);
  }, 300_000);
});

describe('normal operation, noise-free plant (architecture §4.1 table)', () => {
  it('plant peak θh with the 65/50 °C controller over 3 weekdays = 95.45 °C (±0.2) [revised 28 Nov]', () => {
    const r = rig(noiseFreeConfig(), {});
    r.sim.runFor(3 * MS_PER_DAY);
    const peak = Math.max(...r.edge.map((f) => f.ch.hotspot_fo_c));
    expect(Math.abs(peak - 95.45)).toBeLessThanOrEqual(0.2);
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

  it('noise-free: T1 → T2 → T3 in order, T2 at day 1.42 ± 0.05, T3 at day 3.79 ± 0.05 [revised 28 Nov]', () => {
    const { zoned, first } = thermalFault(noiseFreeConfig());
    report(
      `[thermal fault, noise-free] first T1 ${first('T1')?.toFixed(3)} d, T2 ${first('T2')?.toFixed(3)} d, T3 ${first('T3')?.toFixed(3)} d`,
    );
    expect(runs(zoned.map((z) => z.zone))).toEqual(['T1', 'T2', 'T3']);
    expect(Math.abs((first('T2') ?? NaN) - 1.42)).toBeLessThanOrEqual(0.05);
    expect(Math.abs((first('T3') ?? NaN) - 3.79)).toBeLessThanOrEqual(0.05);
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
  it('DGA.C2H2 critical + Status 3 at the first sample; gated Duval D2 at +2 h; HI ≤ 30 by +2 h [revised 28 Nov]', () => {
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
    expect(s2.out.zone).toBe('D2');
    expect(s2.out.status).toBe(3);
    expect(s2.frame.eventTs - rec.tsStart).toBe(2 * MS_PER_HOUR);

    // (b) HI at +2 h. The core has no HI snapshot yet (P5), so the index is computed here from
    // the core's outputs at that instant: the gated DGA result and the 24 h max hot spot. PD,
    // life and load are left unknown (excluded + restricted), which cannot lift the cap.
    if (s2.frame.kind !== 'dga') throw new Error('expected a DGA frame');
    const t2 = s2.frame.eventTs;
    const hs24 = r.core.history
      .filter((h) => h.tsMs > t2 - cfg.hi.scores.thermal.windowH * MS_PER_HOUR && h.tsMs <= t2)
      .map((h) => h.hotSpotC);
    const hiAt = (d: (typeof after)[number]) => {
      if (d.frame.kind !== 'dga') throw new Error('expected a DGA frame');
      return computeHealthIndex(
        {
          dga: {
            status: d.out.status,
            duvalZone: d.out.zone,
            c2h2Ppm: d.frame.ppm.c2h2,
            c2h2SlopePerDay: null,
          },
          maxHotSpot24hC: Math.max(...hs24),
          pdRatio: null,
          lifeConsumedPct: null,
          loadAbovePct7d: null,
          restricted: false,
        },
        cfg,
      );
    };
    const hi2 = hiAt(s2);
    report(
      `[arcing] +1 h: status ${s1.out.status}, gated zone ${s1.out.zone ?? 'none'}, HI ${hiAt(s1).hi}; ` +
        `+2 h: zone ${s2.out.zone}, HI ${hi2.hi} (${hi2.band}), raw ${hi2.hiRaw?.toFixed(1)}`,
    );
    expect(hi2.factors.find((f) => f.factor === 'dga')?.score).toBe(0);
    expect(hi2.capped).toBe(true);
    expect(hi2.hi).not.toBeNull();
    expect(hi2.hi ?? Infinity).toBeLessThanOrEqual(30);
    expect(hi2.band).toBe('Very Poor');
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
