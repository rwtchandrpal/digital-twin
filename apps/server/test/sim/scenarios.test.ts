/**
 * Scenario engine (architecture §5 table, DECISIONS 28 Nov THERMAL_FAULT timing/severity) and the
 * ControlAdapter return path. Scenarios are parameter overrides with a severity, an optional
 * duration and a start time (scheduled starts are how P5 seeds the §3.2 incidents).
 */
import { describe, expect, it } from 'vitest';
import { ControlAdapter } from '../../src/sim/control.js';
import { ScenarioEngine, ScenarioError, thermalFaultRates } from '../../src/sim/scenarios.js';
import { config, MON_T0_MS, MS_PER_DAY, MS_PER_HOUR, MS_PER_MIN } from '../support.js';

const cfg = config();
const T0 = MON_T0_MS;

describe('THERMAL_FAULT generation (§5, DECISIONS 28 Nov)', () => {
  const tf = cfg.sim.scenarios.THERMAL_FAULT;
  it('stage 1 = 85:13:2 for 1.0 d, stage 2 = 60:38:2 for 0.75 d, stage 3 = 25:72:3 open-ended', () => {
    const at = (d: number) => thermalFaultRates(cfg, 20, d * MS_PER_DAY, true);
    const s1 = at(0.999);
    expect(s1.ch4).toBeCloseTo(17, 9);
    expect(s1.c2h4).toBeCloseTo(2.6, 9);
    expect(s1.c2h2).toBeCloseTo(0.4, 9);
    const s2 = at(1.0);
    expect(s2.ch4).toBeCloseTo(12, 9);
    expect(s2.c2h4).toBeCloseTo(7.6, 9);
    expect(at(1.7499).c2h4).toBeCloseTo(7.6, 9);
    const s3 = at(1.75);
    expect(s3.ch4).toBeCloseTo(5, 9);
    expect(s3.c2h4).toBeCloseTo(14.4, 9);
    expect(s3.c2h2).toBeCloseTo(0.6, 9);
    expect(at(30).c2h4).toBeCloseTo(14.4, 9); // open-ended
    expect(tf.stage1Days + tf.stage2Days).toBe(1.75);
  });

  it('total rate = severity; paper term CO 40, CO₂ 80 ppm/day when enabled, absent otherwise', () => {
    const r = thermalFaultRates(cfg, 15, 0, true);
    expect((r.ch4 ?? 0) + (r.c2h4 ?? 0) + (r.c2h2 ?? 0)).toBeCloseTo(15, 9);
    expect(r.co).toBe(40);
    expect(r.co2).toBe(80);
    const noPaper = thermalFaultRates(cfg, 15, 0, false);
    expect(noPaper.co).toBeUndefined();
    expect(noPaper.co2).toBeUndefined();
  });
});

describe('ScenarioEngine', () => {
  it('validates severity against the preset range (THERMAL_FAULT 15–20, OVERLOAD 1.2–1.5)', () => {
    const e = new ScenarioEngine(cfg);
    expect(() => e.schedule({ type: 'THERMAL_FAULT', severity: 10 }, T0)).toThrow(ScenarioError);
    expect(() => e.schedule({ type: 'OVERLOAD', severity: 1.6 }, T0)).toThrow(/range/);
    expect(() => e.schedule({ type: 'OVERLOAD', severity: 1.4, durationMin: 60 }, T0)).toThrow(
      /duration/,
    );
    expect(() => e.schedule({ type: 'COOLING_DEGRADATION', severity: 0.4 }, T0)).toThrow(/range/);
  });

  it('defaults come from config presets', () => {
    const e = new ScenarioEngine(cfg);
    const ov = e.schedule({ type: 'OVERLOAD' }, T0);
    expect(ov.params).toMatchObject({ severity: 1.4 });
    expect(ov.tsEnd).toBe(T0 + 3 * MS_PER_HOUR);
    const arc = e.schedule({ type: 'ARCING' }, T0);
    expect(arc.params).toMatchObject({ severity: 30, h2AddPpm: 120 });
    expect(arc.tsEnd).toBe(T0 + 6 * MS_PER_HOUR);
    const tf = e.schedule({ type: 'THERMAL_FAULT' }, T0);
    expect(tf.params).toMatchObject({ severity: 20, paper: true });
    expect(tf.tsEnd).toBeNull();
  });

  it('a second scenario of the same type overlapping in time is a CONFLICT (API 409)', () => {
    const e = new ScenarioEngine(cfg);
    e.schedule({ type: 'COOLING_DEGRADATION', severity: 1 }, T0);
    let err: unknown;
    try {
      e.schedule({ type: 'COOLING_DEGRADATION', severity: 0.5 }, T0 + MS_PER_MIN);
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(ScenarioError);
    expect((err as ScenarioError).code).toBe('CONFLICT');
    // A different type at the same time is fine.
    expect(() => e.schedule({ type: 'PD_ACTIVITY', severity: 5 }, T0)).not.toThrow();
  });

  it('seeded past incidents (§3.2): day −21 18:00–21:00 overload 1.40, day −12 02:00–08:00 PD ×4', () => {
    const boot = T0;
    const e = new ScenarioEngine(cfg);
    const start = boot - 30 * MS_PER_DAY;
    for (const inc of cfg.seed.incidents) {
      const startMs = boot + inc.day * MS_PER_DAY + inc.startHour * MS_PER_HOUR;
      const durationMin = (inc.endHour - inc.startHour) * 60;
      const severity = inc.type === 'OVERLOAD' ? inc.loadPu : inc.medianMultiplier;
      e.schedule({ type: inc.type, severity, durationMin, startMs, source: 'seed' }, start);
    }
    // Walk the 30 days minute by minute, collecting effects and events.
    let overloadMin = 0;
    let pdMin = 0;
    for (let t = start; t <= boot; t += MS_PER_MIN) {
      e.update(t);
      const fx = e.effects(t);
      if (fx.loadOverridePu !== null) {
        expect(fx.loadOverridePu).toBe(1.4);
        overloadMin++;
      }
      if (fx.pdMedianMult !== 1) {
        expect(fx.pdMedianMult).toBe(4);
        expect(fx.pdRateMult).toBe(cfg.sim.scenarios.PD_ACTIVITY.pulseRateMultiplier);
        // H₂ rate interpolated over the multiplier range: 1 + (4 − 2)/(10 − 2)·(5 − 1) = 2 ppm/day.
        expect(fx.gasPpmPerDay.h2).toBeCloseTo(2, 12);
        pdMin++;
      }
    }
    expect(overloadMin).toBe(180);
    expect(pdMin).toBe(360);
    const kinds = e.events.map((ev) => `${ev.kind}:${ev.type}:${(ev.tsMs - boot) / MS_PER_HOUR}`);
    expect(kinds).toEqual([
      'start:OVERLOAD:-486', // −21 d + 18 h
      'end:OVERLOAD:-483',
      'start:PD_ACTIVITY:-286', // −12 d + 2 h
      'end:PD_ACTIVITY:-280',
    ]);
    expect(e.records().every((r) => r.source === 'seed')).toBe(true);
  });

  it('clear() ends an active scenario now and records tsEnd', () => {
    const e = new ScenarioEngine(cfg);
    const r = e.schedule({ type: 'SENSOR_STUCK' }, T0);
    e.update(T0);
    expect(e.effects(T0).foStuck).toBe(true);
    e.clear(r.id, T0 + 10 * MS_PER_MIN);
    expect(e.effects(T0 + 10 * MS_PER_MIN).foStuck).toBe(false);
    expect(e.records()[0]?.tsEnd).toBe(T0 + 10 * MS_PER_MIN);
    expect(e.events.map((x) => x.kind)).toEqual(['start', 'end']);
    expect(() => e.clear(999, T0)).toThrow(/NOT_FOUND|not found/i);
  });

  it('ARCING: C₂H₂ +30 ppm and H₂ +120 ppm over 6 h, CH₄:C₂H₄:C₂H₂ = 15:30:55', () => {
    const e = new ScenarioEngine(cfg);
    e.schedule({ type: 'ARCING' }, T0);
    e.update(T0);
    const g = e.effects(T0 + MS_PER_HOUR).gasPpmPerDay;
    expect(g.c2h2).toBeCloseTo(30 / 0.25, 9);
    expect(g.h2).toBeCloseTo(120 / 0.25, 9);
    expect(g.ch4).toBeCloseTo((30 * 15) / 55 / 0.25, 9);
    expect(g.c2h4).toBeCloseTo((30 * 30) / 55 / 0.25, 9);
    e.update(T0 + 6 * MS_PER_HOUR);
    expect(e.effects(T0 + 6 * MS_PER_HOUR).gasPpmPerDay).toEqual({});
  });

  it('COOLING_DEGRADATION sets coolingSeverity only (golden rule: no output override)', () => {
    const e = new ScenarioEngine(cfg);
    e.schedule({ type: 'COOLING_DEGRADATION', severity: 0.7 }, T0);
    e.update(T0);
    const fx = e.effects(T0);
    expect(fx).toEqual({
      loadOverridePu: null,
      coolingSeverity: 0.7,
      gasPpmPerDay: {},
      pdMedianMult: 1,
      pdRateMult: 1,
      foStuck: false,
    });
  });
});

describe('ControlAdapter (return path)', () => {
  it('FANS_FORCE_ON, DERATE {targetPu}, CLEAR → plant controls + events', () => {
    const c = new ControlAdapter(cfg);
    expect(c.controls).toEqual({ fansForceOn: false, loadCapPu: null });
    c.apply({ type: 'FANS_FORCE_ON' }, T0);
    c.apply({ type: 'DERATE', targetPu: 0.77 }, T0 + 1);
    expect(c.controls).toEqual({ fansForceOn: true, loadCapPu: 0.77 });
    c.apply({ type: 'CLEAR' }, T0 + 2);
    expect(c.controls).toEqual({ fansForceOn: false, loadCapPu: null });
    expect(c.events.map((e) => [e.type, e.tsMs, e.issuedBy])).toEqual([
      ['FANS_FORCE_ON', T0, 'operator'],
      ['DERATE', T0 + 1, 'operator'],
      ['CLEAR', T0 + 2, 'operator'],
    ]);
    expect(c.events[1]?.params).toEqual({ targetPu: 0.77 });
  });

  it('DERATE targetPu must lie in (0, load bound max]', () => {
    const c = new ControlAdapter(cfg);
    expect(() => c.apply({ type: 'DERATE', targetPu: 0 }, T0)).toThrow();
    expect(() => c.apply({ type: 'DERATE', targetPu: 2.5 }, T0)).toThrow();
    expect(() => c.apply({ type: 'DERATE', targetPu: Number.NaN }, T0)).toThrow();
    expect(c.events).toHaveLength(0);
  });
});
