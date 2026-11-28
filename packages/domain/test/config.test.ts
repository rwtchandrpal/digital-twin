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
