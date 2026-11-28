import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, SRC_TAGS } from '../src/config.js';

const CONFIG_PATH = new URL('../../../config/tx-01.json', import.meta.url);
const readRaw = (): Record<string, unknown> =>
  JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Record<string, unknown>;

/** Expect loadConfig to throw a ConfigError and return it. */
function expectConfigError(json: unknown): ConfigError {
  try {
    loadConfig(json);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig: real config/tx-01.json', () => {
  const { config, srcOf, sources } = loadConfig(readRaw());

  it('site.timeZone agrees with site.utcOffsetMin at a known instant (P6 decision 5)', () => {
    // 2026-11-28T12:00:00Z is 17:30 in Asia/Kolkata (UTC+05:30, no DST): offset 330 min.
    const instant = Date.UTC(2026, 10, 28, 12, 0, 0);
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: config.assumptions.site.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(instant);
    const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value);
    const offsetMin = get('hour') * 60 + get('minute') - 12 * 60;
    expect(config.assumptions.site.timeZone).toBe('Asia/Kolkata');
    expect(offsetMin).toBe(config.assumptions.site.utcOffsetMin);
    expect(offsetMin).toBe(330);
  });

  it('loads and strips tags to plain numbers', () => {
    expect(config.asset.id).toBe('TX-01');
    expect(typeof config.hi.weights.dga).toBe('number');
    expect(sources.size).toBeGreaterThan(100);
  });

  it('every numeric value in the file is a { value, src } pair', () => {
    const untagged: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (typeof node === 'number') untagged.push(path);
      else if (Array.isArray(node)) node.forEach((n, i) => walk(n, `${path}[${i}]`));
      else if (node !== null && typeof node === 'object') {
        const obj = node as Record<string, unknown>;
        if (typeof obj.value === 'number' && 'src' in obj) {
          expect(SRC_TAGS).toContain(obj.src);
          return;
        }
        for (const [k, v] of Object.entries(obj)) walk(v, path ? `${path}.${k}` : k);
      }
    };
    walk(readRaw(), '');
    expect(untagged).toEqual([]);
  });

  it('returns a deeply frozen object', () => {
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.thermal.twin.stages.onaf)).toBe(true);
    expect(Object.isFrozen(config.alarms.rules)).toBe(true);
  });

  // Spot-checks against architecture.md
  it('§4.1 τo ONAF: twin 150 min [C], plant 165 min [D]', () => {
    expect(config.thermal.twin.stages.onaf.tauOMin).toBe(150);
    expect(config.thermal.plant.stages.onaf.tauOMin).toBe(165);
    expect(srcOf('thermal.twin.stages.onaf.tauOMin')).toBe('check');
    expect(srcOf('thermal.plant.stages.onaf.tauOMin')).toBe('design');
  });

  it('§4.1 Δθhr: twin 26 K, plant 27 K', () => {
    expect(config.thermal.twin.dThetaHrK).toBe(26);
    expect(config.thermal.plant.dThetaHrK).toBe(27);
  });

  it('§4.7 HI weight DGA = 10 [D]', () => {
    expect(config.hi.weights.dga).toBe(10);
    expect(srcOf('hi.weights.dga')).toBe('design');
  });

  it('§4.8 THERM.HS alarm setpoint 120 °C [C]', () => {
    const i = config.alarms.rules.findIndex((r) => r.id === 'THERM.HS');
    const rule = config.alarms.rules[i];
    const j = rule?.ladder.findIndex((r) => r.severity === 'alarm') ?? -1;
    expect(rule?.ladder[j]?.setpoint).toBe(120);
    expect(srcOf(`alarms.rules[${i}].ladder[${j}].setpoint`)).toBe('check');
  });

  it('§4.8 COOL.RESIDUAL on-delay 30 min', () => {
    const rule = config.alarms.rules.find((r) => r.id === 'COOL.RESIDUAL');
    expect(rule?.onDelay).toEqual({ unit: 'min', amount: 30 });
  });

  it('§4.2 ageing constants are verified', () => {
    expect(config.ageing.refHotSpotC).toBe(98);
    expect(config.ageing.doublingK).toBe(6);
    expect(srcOf('ageing.doublingK')).toBe('verified');
  });

  it('srcOf throws on a path that is not a tagged number', () => {
    expect(() => srcOf('hi.weights')).toThrow(/hi\.weights/);
    expect(() => srcOf('nope.nothing')).toThrow(/nope\.nothing/);
  });
});

describe('loadConfig: setpoint references (forecast / derate reuse THERM.HS)', () => {
  type RawRule = { id: string; ladder: { severity: string; setpoint?: { value: number } }[] };
  const thermHs = (raw: Record<string, unknown>): RawRule => {
    const rule = (raw.alarms as { rules: RawRule[] }).rules.find((r) => r.id === 'THERM.HS');
    if (!rule) throw new Error('fixture: THERM.HS missing');
    return rule;
  };

  it('forecast limits resolve to the THERM.HS warning/alarm/critical setpoints', () => {
    const { config, srcOf } = loadConfig(readRaw());
    const ladder = config.alarms.rules.find((r) => r.id === 'THERM.HS')?.ladder ?? [];
    const sp = (sev: string) => ladder.find((r) => r.severity === sev)?.setpoint;
    expect(config.forecast.limitsC).toEqual({
      warning: sp('warning'),
      alarm: sp('alarm'),
      critical: sp('critical'),
    });
    expect(config.forecast.limitsC).toEqual({ warning: 110, alarm: 120, critical: 140 });
    expect(srcOf('forecast.limitsC.alarm')).toBe('check'); // inherits the setpoint's tag
  });

  it('derate limit resolves to the THERM.HS warning setpoint (110 °C)', () => {
    const { config, srcOf } = loadConfig(readRaw());
    expect(config.forecast.derate.limitC).toBe(110);
    expect(srcOf('forecast.derate.limitC')).toBe('check');
  });

  it('they are references, not copies: moving the THERM.HS setpoint moves them', () => {
    const raw = readRaw();
    const warning = thermHs(raw).ladder.find((r) => r.severity === 'warning');
    if (!warning?.setpoint) throw new Error('fixture: warning rung missing');
    warning.setpoint.value = 112;
    const { config } = loadConfig(raw);
    expect(config.forecast.limitsC.warning).toBe(112);
    expect(config.forecast.derate.limitC).toBe(112);
  });

  it('a reference to a missing rung fails with its path', () => {
    const raw = readRaw();
    const limits = (raw.forecast as { limitsC: { warning: { setpointOf: { rule: string } } } })
      .limitsC;
    limits.warning.setpointOf.rule = 'THERM.NOPE';
    expect(expectConfigError(raw).message).toContain('forecast.limitsC.warning.setpointOf');
  });
});

describe('loadConfig: P0.1 decisions are enforced', () => {
  it('stores band-boundary inclusivity explicitly (gas lower-inclusive, HI upper-inclusive)', () => {
    const { config } = loadConfig(readRaw());
    expect(config.dga.bandBoundaryInclusive).toEqual({
      l2From: true,
      l3From: true,
      l4Above: false,
    });
    expect(config.hi.bands.upperInclusive).toBe(true);
  });

  it('a capped HI must fall in Very Poor', () => {
    const raw = readRaw();
    (raw.hi as { bands: { upperInclusive: boolean } }).bands.upperInclusive = false;
    expect(expectConfigError(raw).message).toContain('hi.capIfAnyZero');
  });

  it('THERMAL_FAULT: stages 1.0 / 0.75 d then open-ended; severity 15–20 ppm/day, default 20', () => {
    const tf = loadConfig(readRaw()).config.sim.scenarios.THERMAL_FAULT;
    expect(tf.stage1Days).toBe(1.0);
    expect(tf.stage2Days).toBe(0.75);
    expect(tf.totalRatePpmPerDay).toEqual({ min: 15, max: 20, default: 20 });
    expect(tf).not.toHaveProperty('rampDays');
  });

  it('seed PD incident runs 02:00–08:00 on day −12; inverted hours are rejected', () => {
    const { config } = loadConfig(readRaw());
    const pd = config.seed.incidents.find((i) => i.type === 'PD_ACTIVITY');
    expect(pd).toMatchObject({ day: -12, startHour: 2, endHour: 8, medianMultiplier: 4 });
    const raw = readRaw();
    const incidents = (raw.seed as { incidents: { endHour: { value: number } }[] }).incidents;
    const second = incidents[1];
    if (!second) throw new Error('fixture: PD incident missing');
    second.endHour.value = 1;
    expect(expectConfigError(raw).message).toContain('seed.incidents[1].endHour');
  });

  it('templated rules declare their instances', () => {
    const raw = readRaw();
    const rules = (raw.alarms as { rules: { id: string; instancesFrom?: string }[] }).rules;
    const sensor = rules.find((r) => r.id === 'SENSOR.<channel>');
    if (!sensor) throw new Error('fixture: SENSOR rule missing');
    delete sensor.instancesFrom;
    expect(expectConfigError(raw).message).toMatch(/alarms\.rules\[\d+\]\.instances/);
  });

  it('maxStepSec respects the Euler stability limit τw/2', () => {
    const raw = readRaw();
    (raw.sim as { clock: { maxStepSec: { value: number } } }).clock.maxStepSec.value = 300;
    expect(expectConfigError(raw).message).toContain('sim.clock.maxStepSec');
  });
});

describe('loadConfig: invalid configs fail loudly with the field path', () => {
  it('a deleted HI weight names hi.weights.dga', () => {
    const raw = readRaw();
    const hi = raw.hi as { weights: Record<string, unknown> };
    delete hi.weights.dga;
    const err = expectConfigError(raw);
    expect(err.message).toContain('hi.weights.dga');
    expect(err.issues.map((i) => i.path)).toEqual(['hi.weights.dga']);
  });

  it('an invalid src tag names the .src path', () => {
    const raw = readRaw();
    const thermal = raw.thermal as { twin: { tauWMin: { src: string } } };
    thermal.twin.tauWMin.src = 'guess';
    const err = expectConfigError(raw);
    expect(err.message).toContain('thermal.twin.tauWMin.src');
  });

  it('a bare number where a tagged value is expected is rejected', () => {
    const raw = readRaw();
    (raw.ageing as Record<string, unknown>).doublingK = 6;
    expect(expectConfigError(raw).message).toContain('ageing.doublingK');
  });

  it('an unknown key is named exactly (catches typos)', () => {
    const raw = readRaw();
    (raw.hi as Record<string, unknown>).wieghts = {};
    expect(expectConfigError(raw).issues.map((i) => i.path)).toContain('hi.wieghts');
  });

  it('a non-ascending severity ladder is rejected at the rung path', () => {
    const raw = readRaw();
    const rules = (raw.alarms as { rules: { ladder: { setpoint: { value: number } }[] }[] }).rules;
    const alarmRung = rules[0]?.ladder[2];
    if (!alarmRung) throw new Error('fixture: THERM.HS ladder[2] missing');
    alarmRung.setpoint.value = 100; // THERM.HS alarm 120 → 100 (below warning 110)
    expect(expectConfigError(raw).message).toContain('alarms.rules[0].ladder[2]');
  });

  it('a thresholdsFrom that does not resolve is rejected', () => {
    const raw = readRaw();
    const rules = (raw.alarms as { rules: { id: string; thresholdsFrom?: string }[] }).rules;
    const c2h2 = rules.find((r) => r.id === 'DGA.C2H2');
    if (!c2h2) throw new Error('fixture: DGA.C2H2 rule missing');
    c2h2.thresholdsFrom = 'dga.nope';
    expect(expectConfigError(raw).message).toMatch(/alarms\.rules\[\d+\]\.thresholdsFrom/);
  });

  it('non-object input is rejected', () => {
    expect(() => loadConfig(null)).toThrow(ConfigError);
  });
});
