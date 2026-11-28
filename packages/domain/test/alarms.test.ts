/**
 * P3 alarm-engine tests: architecture §4.8 (ISA-18.2-style lifecycle, ladders, deadbands,
 * on/off delays in sim time), with the 28 Nov P3 alarm-engine decisions (docs/DECISIONS.md).
 *
 * Every setpoint, deadband and delay comes from config/tx-01.json through buildRuleDefs; the
 * literal minutes below are the §4.8 table values the timings are derived from:
 *   THERM.HS   info 98 / warning 110 / alarm 120 / critical 140 °C, 2 K, on 5 min, off 5 min
 *   COOL.RESIDUAL  > 7 K, 2 K, on 30 min, off 15 min
 *   LOAD.OVER  info 1.0 / alarm 1.3 pu, 0.03, 5 / 5 min
 *   DGA.STATUS warning 2 / alarm 3, on 1 sample, off 6 samples (revised 28 Nov)
 *   DGA.RATE.<gas> > limit, rel 10 %, on 2 samples, off 3 samples
 *   DGA.C2H2 critical, on 1 / off 6 samples · SENSOR.<ch> on 3 / off 10 samples · COMMS no delays
 */
import { describe, expect, it } from 'vitest';
import {
  AlarmEngine,
  buildExplanation,
  buildRuleDefs,
  type AlarmEvent,
  type AlarmSample,
  type ExplainContext,
  type RuleDef,
} from '../src/alarms.js';
import { RULE_CODES } from '../src/codes.js';
import type { TxConfig } from '../src/config.js';
import { recommendDerate } from '../src/forecast.js';
import { thermalParams } from '../src/thermal.js';
import { MS_PER_HOUR, T0_MS, at, expectWithin, must, tx01 } from './support.js';

const cfg = tx01();
const MIN = 60_000;
const SEC = 1000;

// ---------------------------------------------------------------- helpers

function engineFor(c: TxConfig = cfg, nextId = 1): AlarmEngine {
  return new AlarmEngine(buildRuleDefs(c), { nextId });
}

/** Inclusive [fromMs, toMs] at stepMs, value from f(tMs). */
function pts(
  fromMs: number,
  toMs: number,
  stepMs: number,
  f: number | null | ((tMs: number) => number | null),
): [number, number | null][] {
  const out: [number, number | null][] = [];
  for (let t = fromMs; t <= toMs; t += stepMs) out.push([t, typeof f === 'function' ? f(t) : f]);
  return out;
}

/** Minutes after T0 → epoch ms. */
const m = (min: number): number => T0_MS + min * MIN;

function drive(
  e: AlarmEngine,
  ruleId: string,
  series: readonly [number, number | null][],
  extra: Omit<AlarmSample, 'tsMs' | 'value'> = {},
): AlarmEvent[] {
  return series.flatMap(([tsMs, value]) => e.evaluate(ruleId, { tsMs, value, ...extra }));
}

const kinds = (evs: readonly AlarmEvent[]): string[] => evs.map((e) => e.transition);

type RuleCfg = TxConfig['alarms']['rules'][number];
/** A config copy with one rule replaced (for control cases only). */
function withRule(id: string, patch: (r: RuleCfg) => RuleCfg): TxConfig {
  must(
    cfg.alarms.rules.find((r) => r.id === id),
    id,
  );
  return {
    ...cfg,
    alarms: { ...cfg.alarms, rules: cfg.alarms.rules.map((r) => (r.id === id ? patch(r) : r)) },
  };
}

// ---------------------------------------------------------------- rule definitions

describe('buildRuleDefs: rule catalogue from config, templates expanded', () => {
  const defs = buildRuleDefs(cfg);
  const byId = (id: string): RuleDef =>
    must(
      defs.find((d) => d.id === id),
      id,
    );

  it('expands DGA.RATE.<gas>, COMMS.STALE.<device> and SENSOR.<channel>', () => {
    expect(defs.map((d) => d.id).sort()).toEqual(
      [
        'THERM.HS',
        'THERM.TO',
        'LOAD.OVER',
        'COOL.RESIDUAL',
        'DGA.STATUS',
        'DGA.RATE.h2',
        'DGA.RATE.ch4',
        'DGA.RATE.c2h6',
        'DGA.RATE.c2h4',
        'DGA.RATE.co',
        'DGA.C2H2',
        'PD.LEVEL',
        'COMMS.STALE.edge-1',
        'COMMS.STALE.dga-1',
        'SENSOR.hotspot_fo',
        'SENSOR.top_oil',
        'SENSOR.ambient',
      ].sort(),
    );
  });

  it('resolves thresholdsFrom: DGA.RATE.<gas> setpoint = dga.rate.limitsPpmPerDay[gas]', () => {
    expect(byId('DGA.RATE.ch4').rungs).toEqual([
      { severity: 'warning', setpoint: cfg.dga.rate.limitsPpmPerDay.ch4 },
    ]);
    expect(byId('DGA.RATE.co').rungs[0]?.setpoint).toBe(cfg.dga.rate.limitsPpmPerDay.co);
  });

  it('DGA.STATUS off-delay is 6 samples (revised 28 Nov)', () => {
    expect(byId('DGA.STATUS').offDelay).toEqual({ unit: 'samples', amount: 6 });
  });

  it('THERM.HS ladder is ascending info/warning/alarm/critical', () => {
    expect(byId('THERM.HS').rungs.map((r) => r.severity)).toEqual([
      'info',
      'warning',
      'alarm',
      'critical',
    ]);
  });
});

// ---------------------------------------------------------------- chatter (deadband)

describe('chatter: ±1 K around 120 °C for 2 h at alarm severity → 1 instance, never cleared', () => {
  // Raise at warning (115 °C), escalate at alarm (122 °C), then oscillate 119…121 °C for 2 h.
  // With the 2 K deadband the alarm rung is "still held" down to 118 °C, so it never de-escalates.
  function scenario(
    e: AlarmEngine,
    stepMs: number,
    periodMs: number,
  ): { events: AlarmEvent[]; endMs: number } {
    const events: AlarmEvent[] = [];
    events.push(...drive(e, 'THERM.HS', pts(m(0), m(10) - stepMs, stepMs, 115)));
    events.push(...drive(e, 'THERM.HS', pts(m(10), m(20) - stepMs, stepMs, 122)));
    const oscStart = m(20);
    const endMs = oscStart + 2 * MS_PER_HOUR;
    events.push(
      ...drive(
        e,
        'THERM.HS',
        pts(
          oscStart,
          endMs,
          stepMs,
          (t) => 120 + Math.sin((2 * Math.PI * (t - oscStart)) / periodMs),
        ),
      ),
    );
    return { events, endMs };
  }

  for (const [label, stepMs, periodMs] of [
    ['1-min period, 10-s samples (the plan criterion)', 10 * SEC, 1 * MIN],
    // A slow oscillation spends 10 min at a time below 120 °C, longer than the 5-min off-delay,
    // so only the deadband prevents de-escalation (the control below proves it).
    ['20-min period, 1-min samples', 1 * MIN, 20 * MIN],
  ] as const) {
    it(label, () => {
      const e = engineFor();
      const { events } = scenario(e, stepMs, periodMs);
      expect(kinds(events)).toEqual(['RAISE', 'ESCALATE']);
      expect(at(events, 0).severity).toBe('warning');
      expect(at(events, 1).severity).toBe('alarm');
      expect(new Set(events.map((ev) => ev.alarmId)).size).toBe(1);
      const inst = must(e.instance('THERM.HS'), 'open THERM.HS instance');
      expect(inst.state).toBe('ACTIVE_UNACK');
      expect(inst.severity).toBe('alarm');
      expect(inst.clearedAt).toBeNull();
    });
  }

  it('control: the same slow oscillation with deadband 0 does chatter (de-escalate/escalate)', () => {
    const c = withRule('THERM.HS', (r) => ({ ...r, deadband: { kind: 'abs', amount: 0 } }));
    const e = engineFor(c);
    const { events } = scenario(e, MIN, 20 * MIN);
    const de = events.filter((ev) => ev.transition === 'DEESCALATE').length;
    const es = events.filter((ev) => ev.transition === 'ESCALATE').length;
    expect(de).toBeGreaterThanOrEqual(5); // 6 half-cycles below 120 °C in 2 h
    expect(es).toBeGreaterThanOrEqual(5);
    // Still one instance: it de-escalates to warning (≥ 110 °C) but never clears.
    expect(new Set(events.map((ev) => ev.alarmId)).size).toBe(1);
    expect(kinds(events)).not.toContain('RTN');
  });
});

// ---------------------------------------------------------------- spike (on-delay alone)

describe('spike: one 1-minute sample at 135 °C → 0 alarms (5-min on-delay, quality bypassed)', () => {
  it('1-min samples: 90 … 135 … 90', () => {
    const e = engineFor();
    const series = [
      ...pts(m(0), m(9), MIN, 90),
      [m(10), 135] as [number, number],
      ...pts(m(11), m(40), MIN, 90),
    ];
    expect(drive(e, 'THERM.HS', series)).toEqual([]);
    expect(e.instance('THERM.HS')).toBeNull();
  });

  it('10-s samples: 135 °C held for 1 min → 0 alarms', () => {
    const e = engineFor();
    const series = pts(m(0), m(30), 10 * SEC, (t) => (t >= m(10) && t < m(11) ? 135 : 90));
    expect(drive(e, 'THERM.HS', series)).toEqual([]);
  });
});

// ---------------------------------------------------------------- on-delay convention

describe('COOL.RESIDUAL: 7.5 K residual, 30-min on-delay (elapsed ≥ delay from first true sample)', () => {
  it('29 min → no alarm', () => {
    expect(drive(engineFor(), 'COOL.RESIDUAL', pts(m(0), m(29), MIN, 7.5))).toEqual([]);
  });

  it('exactly 30 min → alarm at t0 + 30 min (pins ≥, not >)', () => {
    const evs = drive(engineFor(), 'COOL.RESIDUAL', pts(m(0), m(30), MIN, 7.5));
    expect(kinds(evs)).toEqual(['RAISE']);
    expect(at(evs, 0).tsMs).toBe(m(30));
    expect(at(evs, 0).severity).toBe('alarm');
  });

  it('31 min → one alarm, raised at t0 + 30 min', () => {
    const evs = drive(engineFor(), 'COOL.RESIDUAL', pts(m(0), m(31), MIN, 7.5));
    expect(kinds(evs)).toEqual(['RAISE']);
    expect(at(evs, 0).tsMs).toBe(m(30));
  });

  it('one false sample resets the on-timer', () => {
    const e = engineFor();
    const evs = [
      ...drive(e, 'COOL.RESIDUAL', pts(m(0), m(20), MIN, 7.5)),
      ...drive(e, 'COOL.RESIDUAL', [[m(21), 6.0]]),
      ...drive(e, 'COOL.RESIDUAL', pts(m(22), m(51), MIN, 7.5)),
    ];
    expect(evs).toEqual([]); // 22 → 51 is 29 min
    const next = drive(e, 'COOL.RESIDUAL', [[m(52), 7.5]]);
    expect(kinds(next)).toEqual(['RAISE']);
  });
});

// ---------------------------------------------------------------- lifecycle

describe('lifecycle: every transition emitted exactly once', () => {
  it('raise → ack → clear → NORMAL', () => {
    const e = engineFor();
    const evs = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125)); // RAISE at m(5), alarm
    const id = at(evs, 0).alarmId;
    const ack = e.ack(id, 'operator', m(6));
    expect(ack.ok).toBe(true);
    if (ack.ok) evs.push(ack.event);
    evs.push(...drive(e, 'THERM.HS', pts(m(7), m(12), MIN, 90))); // < 96 from m(7): off at m(12)

    expect(kinds(evs)).toEqual(['RAISE', 'ACK', 'CLEAR']);
    expect(evs.map((ev) => [ev.fromState, ev.toState])).toEqual([
      ['NORMAL', 'ACTIVE_UNACK'],
      ['ACTIVE_UNACK', 'ACTIVE_ACK'],
      ['ACTIVE_ACK', 'NORMAL'],
    ]);
    expect(at(evs, 0).tsMs).toBe(m(5));
    expect(at(evs, 1).actor).toBe('operator');
    expect(at(evs, 1).actorId).toBe('operator');
    expect(at(evs, 2).tsMs).toBe(m(12));
    expect(at(evs, 2).actor).toBe('engine');
    expect(e.instance('THERM.HS')).toBeNull();
  });

  it('raise → clear before ack → RTN_UNACK → ack → NORMAL', () => {
    const e = engineFor();
    const evs = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    evs.push(...drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 90)));
    expect(must(e.instance('THERM.HS'), 'rtn').state).toBe('RTN_UNACK');
    expect(must(e.instance('THERM.HS'), 'rtn').clearedAt).toBe(m(11));
    const ack = e.ack(at(evs, 0).alarmId, 'operator', m(12));
    if (ack.ok) evs.push(ack.event);

    expect(kinds(evs)).toEqual(['RAISE', 'RTN', 'ACK_RTN']);
    expect(evs.map((ev) => [ev.fromState, ev.toState])).toEqual([
      ['NORMAL', 'ACTIVE_UNACK'],
      ['ACTIVE_UNACK', 'RTN_UNACK'],
      ['RTN_UNACK', 'NORMAL'],
    ]);
    expect(e.instance('THERM.HS')).toBeNull();
  });

  it('RTN_UNACK + condition returns before ack → REACTIVATE, same instance, count 2', () => {
    const e = engineFor();
    const evs = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    evs.push(...drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 90))); // RTN at m(11)
    evs.push(...drive(e, 'THERM.HS', pts(m(12), m(17), MIN, 125))); // REACTIVATE at m(17)
    expect(kinds(evs)).toEqual(['RAISE', 'RTN', 'REACTIVATE']);
    expect(new Set(evs.map((ev) => ev.alarmId)).size).toBe(1);
    const inst = must(e.instance('THERM.HS'), 'reactivated');
    expect(inst.state).toBe('ACTIVE_UNACK');
    expect(inst.count).toBe(2);
    expect(inst.raisedAt).toBe(m(5));
    expect(inst.clearedAt).toBeNull();
  });

  it('ack errors: ALREADY_ACKED (no state change), NOT_ACKABLE (closed), NOT_FOUND', () => {
    const e = engineFor(cfg, 101);
    const [raise] = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    const id = must(raise, 'raise').alarmId;
    expect(id).toBe(101);
    expect(e.ack(id, 'operator', m(6)).ok).toBe(true);
    expect(e.ack(id, 'operator', m(7))).toEqual({ ok: false, code: 'ALREADY_ACKED' });
    expect(must(e.instance('THERM.HS'), 'acked').state).toBe('ACTIVE_ACK');
    expect(must(e.instance('THERM.HS'), 'acked').ackedAt).toBe(m(6));

    drive(e, 'THERM.HS', pts(m(8), m(13), MIN, 90)); // CLEAR → closed
    expect(e.ack(id, 'operator', m(14))).toEqual({ ok: false, code: 'NOT_ACKABLE' });
    expect(e.ack(50, 'operator', m(14))).toEqual({ ok: false, code: 'NOT_FOUND' }); // < first id
    expect(e.ack(999, 'operator', m(14))).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('ids come from nextId and increase per new instance', () => {
    const e = engineFor(cfg, 101);
    const first = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    const ack = e.ack(at(first, 0).alarmId, 'operator', m(6));
    expect(ack.ok).toBe(true);
    drive(e, 'THERM.HS', pts(m(7), m(12), MIN, 90)); // closed
    const second = drive(e, 'THERM.HS', pts(m(13), m(18), MIN, 125));
    expect([at(first, 0).alarmId, at(second, 0).alarmId]).toEqual([101, 102]);
  });
});

// ---------------------------------------------------------------- escalation + ladders

describe('escalation: 112 → 125 °C → one instance, warning → alarm, re-armed ACTIVE_UNACK', () => {
  it('acked at warning, escalates back to ACTIVE_UNACK', () => {
    const e = engineFor();
    const evs = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 112)); // info+warning held from m(0)
    expect(kinds(evs)).toEqual(['RAISE']);
    expect(at(evs, 0).severity).toBe('warning');
    const ack = e.ack(at(evs, 0).alarmId, 'operator', m(6));
    expect(ack.ok).toBe(true);
    const esc = drive(e, 'THERM.HS', pts(m(7), m(12), MIN, 125));
    expect(kinds(esc)).toEqual(['ESCALATE']);
    expect(at(esc, 0).tsMs).toBe(m(12));
    expect(at(esc, 0).severity).toBe('alarm');
    expect([at(esc, 0).fromState, at(esc, 0).toState]).toEqual(['ACTIVE_ACK', 'ACTIVE_UNACK']);
    expect(at(esc, 0).alarmId).toBe(at(evs, 0).alarmId);
    expect(e.instances()).toHaveLength(1);
  });

  it('levels can be skipped: LOAD.OVER 0.9 → 1.4 pu raises straight to alarm', () => {
    const e = engineFor();
    const evs = [
      ...drive(e, 'LOAD.OVER', [[m(0), 0.9]]),
      ...drive(e, 'LOAD.OVER', pts(m(1), m(10), MIN, 1.4)),
    ];
    expect(kinds(evs)).toEqual(['RAISE']);
    expect(at(evs, 0).severity).toBe('alarm');
    expect(at(evs, 0).tsMs).toBe(m(6));
  });

  it('95 → 125 °C in one step: a single RAISE at alarm, no intermediate events', () => {
    const e = engineFor();
    const evs = [
      ...drive(e, 'THERM.HS', [[m(0), 95]]),
      ...drive(e, 'THERM.HS', pts(m(1), m(10), MIN, 125)),
    ];
    expect(kinds(evs)).toEqual(['RAISE']);
    expect(at(evs, 0).severity).toBe('alarm');
  });

  it('de-escalation skips straight to the highest rung still held, ack state unchanged', () => {
    // alarm (125) → 100 °C: alarm and warning are no longer held (100 < 108), info is (100 ≥ 96).
    const e = engineFor();
    const [raise] = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    expect(e.ack(must(raise, 'raise').alarmId, 'operator', m(5)).ok).toBe(true);
    const de = drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 100));
    expect(kinds(de)).toEqual(['DEESCALATE']);
    expect(at(de, 0).tsMs).toBe(m(11));
    expect(at(de, 0).severity).toBe('info');
    expect([at(de, 0).fromState, at(de, 0).toState]).toEqual(['ACTIVE_ACK', 'ACTIVE_ACK']);
  });

  it('escalation uses the on-delay from when the higher setpoint was first exceeded', () => {
    const e = engineFor();
    drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 112)); // RAISE warning at m(5)
    const esc = drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 121));
    expect(kinds(esc)).toEqual(['ESCALATE']);
    expect(at(esc, 0).tsMs).toBe(m(11)); // 121 first seen at m(6)
  });
});

// ---------------------------------------------------------------- sample-count rules

describe('sample-count delays and relative deadband (DGA rules, hourly samples)', () => {
  const h = (n: number): number => T0_MS + n * MS_PER_HOUR;

  it('DGA.RATE.ch4: raise on the 2nd sample > 8; clear only below 7.2 (rel 10 %) for 3 samples', () => {
    const e = engineFor();
    const vals: (number | null)[] = [7, 9, 9, 7.5, 7.5, 7.5, 7.5, 7.5, 7.1, 7.1, 7.1];
    const evs = vals.flatMap((v, i) => e.evaluate('DGA.RATE.ch4', { tsMs: h(i), value: v }));
    expect(kinds(evs)).toEqual(['RAISE', 'RTN']);
    expect(at(evs, 0).tsMs).toBe(h(2));
    expect(at(evs, 0).severity).toBe('warning');
    expect(at(evs, 1).tsMs).toBe(h(10)); // 3rd consecutive sample < 7.2
  });

  it('DGA.STATUS: warning at status 2 on the 1st sample, alarm at 3; 6 samples to step down', () => {
    const e = engineFor();
    const vals = [1, 2, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1];
    const evs = vals.flatMap((v, i) => e.evaluate('DGA.STATUS', { tsMs: h(i), value: v }));
    expect(kinds(evs)).toEqual(['RAISE', 'ESCALATE', 'DEESCALATE', 'RTN']);
    expect(evs.map((ev) => ev.severity)).toEqual(['warning', 'alarm', 'warning', 'warning']);
    expect(evs.map((ev) => ev.tsMs)).toEqual([h(1), h(2), h(8), h(14)]);
  });

  it('DGA.STATUS: 5 samples back at 2 do not de-escalate (off-delay 6)', () => {
    const e = engineFor();
    const vals = [3, 2, 2, 2, 2, 2, 3];
    const evs = vals.flatMap((v, i) => e.evaluate('DGA.STATUS', { tsMs: h(i), value: v }));
    expect(kinds(evs)).toEqual(['RAISE']);
  });

  it('DGA.C2H2 (flag): critical on the 1st sample; RTN after 6 clear samples', () => {
    const e = engineFor();
    const vals = [0, 1, 0, 0, 0, 0, 0, 0];
    const evs = vals.flatMap((v, i) => e.evaluate('DGA.C2H2', { tsMs: h(i), value: v }));
    expect(kinds(evs)).toEqual(['RAISE', 'RTN']);
    expect(at(evs, 0).severity).toBe('critical');
    expect(evs.map((ev) => ev.tsMs)).toEqual([h(1), h(7)]);
  });

  it('SENSOR.hotspot_fo (flag): sensor severity on the 3rd flagged sample; RTN after 10', () => {
    const e = engineFor();
    const vals = [1, 1, 1, ...Array<number>(10).fill(0)];
    const evs = vals.flatMap((v, i) => e.evaluate('SENSOR.hotspot_fo', { tsMs: m(i), value: v }));
    expect(kinds(evs)).toEqual(['RAISE', 'RTN']);
    expect(at(evs, 0).severity).toBe('sensor');
    expect(evs.map((ev) => ev.tsMs)).toEqual([m(2), m(12)]);
  });

  it('COMMS.STALE.edge-1 (flag, null delays): raises and returns on the first sample', () => {
    const e = engineFor();
    const evs = [0, 1, 1, 0].flatMap((v, i) =>
      e.evaluate('COMMS.STALE.edge-1', { tsMs: m(i), value: v }),
    );
    expect(kinds(evs)).toEqual(['RAISE', 'RTN']);
    expect(evs.map((ev) => ev.tsMs)).toEqual([m(1), m(3)]);
    expect(at(evs, 0).severity).toBe('sensor');
  });
});

// ---------------------------------------------------------------- gaps, nulls, late samples

describe('gaps, unusable input and late samples', () => {
  it('a gap longer than gapResetMs resets the on-timer', () => {
    const gapResetMs = 4 * MIN; // edge stale threshold at ×60
    const e = engineFor();
    const evs = [
      ...drive(e, 'COOL.RESIDUAL', pts(m(0), m(20), MIN, 7.5), { gapResetMs }),
      ...drive(e, 'COOL.RESIDUAL', pts(m(80), m(100), MIN, 7.5), { gapResetMs }),
    ];
    expect(evs).toEqual([]); // timer restarted at m(80); 20 min < 30
  });

  it('control: a gap shorter than gapResetMs does not reset (raise at the first sample after it)', () => {
    const gapResetMs = 2 * MS_PER_HOUR;
    const e = engineFor();
    const evs = [
      ...drive(e, 'COOL.RESIDUAL', pts(m(0), m(20), MIN, 7.5), { gapResetMs }),
      ...drive(e, 'COOL.RESIDUAL', pts(m(80), m(100), MIN, 7.5), { gapResetMs }),
    ];
    expect(kinds(evs)).toEqual(['RAISE']);
    expect(at(evs, 0).tsMs).toBe(m(80));
  });

  it('a gap longer than gapResetMs resets the off-timer too', () => {
    const gapResetMs = 4 * MIN;
    const e = engineFor();
    drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125), { gapResetMs }); // RAISE at m(5)
    const evs = [
      ...drive(e, 'THERM.HS', pts(m(6), m(8), MIN, 90), { gapResetMs }),
      ...drive(e, 'THERM.HS', pts(m(20), m(24), MIN, 90), { gapResetMs }),
    ];
    expect(evs).toEqual([]); // off-timer restarted at m(20)
    expect(kinds(drive(e, 'THERM.HS', [[m(25), 90]], { gapResetMs }))).toEqual(['RTN']);
  });

  it('null value resets the on-timer', () => {
    const e = engineFor();
    const evs = [
      ...drive(e, 'COOL.RESIDUAL', pts(m(0), m(20), MIN, 7.5)),
      ...drive(e, 'COOL.RESIDUAL', [[m(21), null]]),
      ...drive(e, 'COOL.RESIDUAL', pts(m(22), m(51), MIN, 7.5)),
    ];
    expect(evs).toEqual([]);
    expect(kinds(drive(e, 'COOL.RESIDUAL', [[m(52), 7.5]]))).toEqual(['RAISE']);
  });

  it('null value: an active instance holds (no clear) for an hour of nulls', () => {
    const e = engineFor();
    drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    expect(drive(e, 'THERM.HS', pts(m(6), m(66), MIN, null))).toEqual([]);
    expect(must(e.instance('THERM.HS'), 'held').state).toBe('ACTIVE_UNACK');
  });

  it('samples at or before the rule’s last timestamp are ignored (late data never alarms)', () => {
    const e = engineFor();
    drive(e, 'THERM.HS', pts(m(0), m(10), MIN, 90));
    expect(e.evaluate('THERM.HS', { tsMs: m(5), value: 200 })).toEqual([]);
    expect(e.evaluate('THERM.HS', { tsMs: m(10), value: 200 })).toEqual([]);
    expect(e.stats.outOfOrder).toBe(2);
    // The late 200 °C samples did not start an on-timer: 125 from m(11) raises at m(16), not m(15).
    const evs = drive(e, 'THERM.HS', pts(m(11), m(16), MIN, 125));
    expect(at(evs, 0).tsMs).toBe(m(16));
  });

  it('unknown rule id throws', () => {
    expect(() => engineFor().evaluate('NO.SUCH', { tsMs: m(0), value: 1 })).toThrow();
  });
});

// ---------------------------------------------------------------- retrospective, peak, count

describe('retrospective flag, peak and count', () => {
  it('raised by buffered samples → instance and event retrospective; live escalate is not', () => {
    const e = engineFor();
    const raise = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 112), { retrospective: true });
    expect(at(raise, 0).retrospective).toBe(true);
    const esc = drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 125), { retrospective: false });
    expect(at(esc, 0).retrospective).toBe(false);
    expect(must(e.instance('THERM.HS'), 'retro').retrospective).toBe(true);
    expect(at(esc, 0).instance.retrospective).toBe(true);
  });

  it('raised live, escalated by buffered samples → instance live, event retrospective', () => {
    const e = engineFor();
    drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 112));
    const esc = drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 125), { retrospective: true });
    expect(at(esc, 0).retrospective).toBe(true);
    expect(must(e.instance('THERM.HS'), 'live').retrospective).toBe(false);
  });

  it('peak and last value update in place, without events', () => {
    const e = engineFor();
    drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 125));
    const evs = drive(e, 'THERM.HS', [
      [m(6), 130],
      [m(7), 128],
    ]);
    expect(evs).toEqual([]);
    const inst = must(e.instance('THERM.HS'), 'peak');
    expect(inst.peakValue).toBe(130);
    expect(inst.lastValue).toBe(128);
    expect(inst.count).toBe(1);
  });
});

// ---------------------------------------------------------------- explanations

describe('explanations: every rule produces a standard ref, evidence and codes', () => {
  const defs = buildRuleDefs(cfg);
  const ctx: ExplainContext = { ambientC: 18, loadPu: 1.4, fanCmd: 1 };

  for (const def of defs) {
    it(def.id, () => {
      const top = at(def.rungs, -1);
      const x = buildExplanation(
        def,
        { severity: top.severity, setpoint: top.setpoint, value: top.setpoint + 1, tsMs: m(0) },
        ctx,
        cfg,
      );
      expect(x.summary.length).toBeGreaterThan(0);
      expect(x.standardRef.id.length).toBeGreaterThan(0);
      expect(x.evidence.length).toBeGreaterThanOrEqual(1);
      expect(x.unit).toBe(def.unit);
      expect(x.setpoint).toBe(top.setpoint);
      for (const v of Object.values(x.codes)) expect(v.length).toBeGreaterThan(0);
    });
  }

  it('the code catalogue covers every rule template in config', () => {
    for (const r of cfg.alarms.rules) expect(RULE_CODES[r.id], r.id).toBeDefined();
  });

  const twin = thermalParams(cfg, 'twin');
  const derateTargetPu = (ambientC: number, conservative: boolean): number =>
    Math.round(
      (recommendDerate(twin, {
        ambientC,
        limitC: cfg.forecast.derate.limitC,
        conservative,
        toleranceMva: cfg.forecast.derate.toleranceMva,
      }) /
        cfg.assumptions.puBaseMva) *
        100,
    ) / 100;
  const explain = (id: string, c: ExplainContext) => {
    const def = must(
      defs.find((d) => d.id === id),
      id,
    );
    const top = at(def.rungs, -1);
    return buildExplanation(
      def,
      { severity: top.severity, setpoint: top.setpoint, value: top.setpoint + 1, tsMs: m(0) },
      c,
      cfg,
    );
  };

  it('THERM.HS at 18 °C, 1.4 pu → DERATE to recommendDerate (§4.3: 112.9 MVA ≈ 1.13 pu)', () => {
    const action = explain('THERM.HS', { ambientC: 18, loadPu: 1.4, fanCmd: 1 }).recommendation
      ?.action;
    expect(action?.type).toBe('DERATE');
    if (action?.type === 'DERATE') {
      expect(action.targetPu).toBe(derateTargetPu(18, false));
      expectWithin(action.targetPu, 1.13, 0.005, 'THERM.HS target pu');
    }
  });

  it('COOL.RESIDUAL at 18 °C, 0.85 pu → conservative DERATE (§4.3: 76.7 MVA ≈ 0.77 pu)', () => {
    const action = explain('COOL.RESIDUAL', { ambientC: 18, loadPu: 0.85, fanCmd: 1 })
      .recommendation?.action;
    expect(action?.type).toBe('DERATE');
    if (action?.type === 'DERATE') {
      expect(action.targetPu).toBe(derateTargetPu(18, true));
      expectWithin(action.targetPu, 0.77, 0.005, 'COOL.RESIDUAL target pu');
    }
  });

  it('THERM.HS with a cooling fault suspected → conservative target', () => {
    const action = explain('THERM.HS', {
      ambientC: 18,
      loadPu: 1.0,
      fanCmd: 1,
      coolingSuspect: true,
    }).recommendation?.action;
    expect(action).toEqual({ type: 'DERATE', targetPu: derateTargetPu(18, true) });
  });

  it('no DERATE action when the target is not below the current load', () => {
    const action = explain('THERM.HS', { ambientC: 18, loadPu: 0.9, fanCmd: 1 }).recommendation
      ?.action;
    expect(action).toBeUndefined();
  });

  it('THERM.TO: FANS_FORCE_ON when fans are off; DERATE instead when cooling is suspect', () => {
    expect(
      explain('THERM.TO', { ambientC: 18, loadPu: 0.9, fanCmd: 0 }).recommendation?.action,
    ).toEqual({ type: 'FANS_FORCE_ON' });
    expect(
      explain('THERM.TO', { ambientC: 18, loadPu: 0.9, fanCmd: 0, coolingSuspect: true })
        .recommendation?.action,
    ).toEqual({ type: 'DERATE', targetPu: derateTargetPu(18, true) });
    expect(
      explain('THERM.TO', { ambientC: 18, loadPu: 0.9, fanCmd: 1 }).recommendation?.action,
    ).toBeUndefined();
  });

  it('the engine stores the explanation and rebuilds it on escalation', () => {
    const e = new AlarmEngine(buildRuleDefs(cfg), {
      nextId: 1,
      explain: (def, atNow, c) => buildExplanation(def, atNow, c, cfg),
    });
    const c: ExplainContext = { ambientC: 18, loadPu: 1.4, fanCmd: 1 };
    const raise = drive(e, 'THERM.HS', pts(m(0), m(5), MIN, 112), { ctx: c });
    expect(at(raise, 0).instance.explanation?.setpoint).toBe(110);
    const esc = drive(e, 'THERM.HS', pts(m(6), m(11), MIN, 125), { ctx: c });
    expect(at(esc, 0).instance.explanation?.setpoint).toBe(120);
    expect(at(esc, 0).instance.explanation?.standardRef.id).toBe('IEC 60076-7');
  });
});
