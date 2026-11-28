/**
 * P4 scenario test (written in P3 from the 28 Nov DGA.STATUS sweep, docs/DECISIONS.md):
 * THERMAL_FAULT at the default 20 ppm/day, hourly DGA, 5 sim-days, through the real P2
 * status/rate functions and the real P3 AlarmEngine.
 *
 * P4: the gas ODE, the analyser noise, the THERMAL_FAULT generation and the PRNG now come from
 * the simulator modules (sim/gas.ts, sim/scenarios.ts, sim/rng.ts). The thermal term is off
 * (hotSpotC = null), so this stays the gas-only study it was written as; the full plant + twin
 * path is covered by p4-scenarios.test.ts.
 *
 * Asserted (DECISIONS 28 Nov):
 *  - noise-free timeline: STATUS warning ≈ day 0.46, RATE.ch4 ≈ 0.50, RATE.c2h4 ≈ 1.50,
 *    STATUS alarm ≈ 1.75, RATE.ch4 clears ≈ 2.38;
 *  - every seed: exactly one DGA.STATUS instance, and ≤ 6 raises + escalations of warning
 *    severity or above (§4.8 budget; info excluded);
 *  - STATUS flicker (any de-escalation) on only a few seeds (sweep: 2 / 200 with off-delay 6).
 * NOT asserted: absence of DGA.C2H2 or DGA.RATE.co. Both are accepted (DECISIONS 28 Nov).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GasModel, readAnalyser } from '../../src/sim/gas.js';
import { mulberry32 } from '../../src/sim/rng.js';
import { thermalFaultRates } from '../../src/sim/scenarios.js';
import {
  AlarmEngine,
  RATE_GASES,
  buildRuleDefs,
  c2h2Check,
  dgaStatus,
  gasRates,
  loadConfig,
  type AlarmEvent,
  type DgaSample,
  type GasPpm,
  type Severity,
} from '@twin/domain';

const cfg = loadConfig(
  JSON.parse(readFileSync(new URL('../../../../config/tx-01.json', import.meta.url), 'utf8')),
).config;

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const T0_MS = Date.UTC(2026, 10, 28);
const DAYS = 5;
const PRE_DAYS = 8; // baseline + OLS warm-up before onset
const SUBSTEPS_PER_HOUR = 60;

const WARNING_OR_ABOVE: ReadonlySet<Severity> = new Set(['warning', 'alarm', 'critical']);

function run(seed: number | null): AlarmEvent[] {
  const rng = seed === null ? null : mulberry32(seed);
  const tf = cfg.sim.scenarios.THERMAL_FAULT;
  const total = tf.totalRatePpmPerDay.default;
  const gas = new GasModel(cfg);
  const engine = new AlarmEngine(buildRuleDefs(cfg), { nextId: 1 });
  const events: AlarmEvent[] = [];
  const history: DgaSample[] = [];
  let prevC2h2: number | null = null;
  const dtSec = 3600 / SUBSTEPS_PER_HOUR;

  for (let hr = -PRE_DAYS * 24; hr <= DAYS * 24; hr++) {
    for (let k = 0; k < SUBSTEPS_PER_HOUR; k++) {
      // Fault generation evaluated at the start of each substep (the convention this sweep used).
      const elapsedMs = (hr * SUBSTEPS_PER_HOUR + k) * dtSec * 1000;
      const F =
        elapsedMs >= 0
          ? thermalFaultRates(cfg, total, elapsedMs, tf.paperInvolvement.enabledByDefault)
          : {};
      gas.step(dtSec, null, F);
    }
    const tsMs = T0_MS + hr * MS_PER_HOUR;
    const ppm: GasPpm = rng === null ? gas.ppm : readAnalyser(cfg, gas.ppm, rng);
    history.push({ tsMs, ppm });
    while (history.length > 0 && (history[0]?.tsMs ?? tsMs) <= tsMs - 25 * MS_PER_HOUR) {
      history.shift();
    }
    const rates = gasRates(history, cfg.dga, tsMs);
    const rise = c2h2Check(prevC2h2, ppm.c2h2, cfg.dga);
    prevC2h2 = ppm.c2h2;
    const status = dgaStatus(ppm, rates, rise, cfg.dga);
    if (hr < 0) continue; // warm-up: healthy, and no alarm evaluation needed

    events.push(...engine.evaluate('DGA.STATUS', { tsMs, value: status }));
    for (const g of RATE_GASES) {
      events.push(...engine.evaluate(`DGA.RATE.${g}`, { tsMs, value: rates[g] }));
    }
    events.push(...engine.evaluate('DGA.C2H2', { tsMs, value: rise ? 1 : 0 }));
  }
  return events;
}

const dayOf = (e: AlarmEvent): number => (e.tsMs - T0_MS) / MS_PER_DAY;
const find = (evs: readonly AlarmEvent[], ruleId: string, transition: string): AlarmEvent => {
  const e = evs.find((x) => x.ruleId === ruleId && x.transition === transition);
  if (e === undefined) throw new Error(`no ${transition} for ${ruleId}`);
  return e;
};

describe('THERMAL_FAULT 20 ppm/day, 5 sim-days: DGA alarm budget (§4.8, DECISIONS 28 Nov)', () => {
  it('noise-free timeline', () => {
    const evs = run(null);
    const tol = 0.05; // days (≈ 1 hourly sample)
    expect(Math.abs(dayOf(find(evs, 'DGA.STATUS', 'RAISE')) - 0.46)).toBeLessThanOrEqual(tol);
    expect(find(evs, 'DGA.STATUS', 'RAISE').severity).toBe('warning');
    expect(Math.abs(dayOf(find(evs, 'DGA.RATE.ch4', 'RAISE')) - 0.5)).toBeLessThanOrEqual(tol);
    expect(Math.abs(dayOf(find(evs, 'DGA.RATE.c2h4', 'RAISE')) - 1.5)).toBeLessThanOrEqual(tol);
    expect(Math.abs(dayOf(find(evs, 'DGA.STATUS', 'ESCALATE')) - 1.75)).toBeLessThanOrEqual(tol);
    expect(find(evs, 'DGA.STATUS', 'ESCALATE').severity).toBe('alarm');
    expect(Math.abs(dayOf(find(evs, 'DGA.RATE.ch4', 'RTN')) - 2.38)).toBeLessThanOrEqual(tol);
  });

  it('200 seeds: one DGA.STATUS instance, ≤ 6 warning+ annunciations, rare flicker', () => {
    let flickerSeeds = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const evs = run(seed);
      const statusRaises = evs.filter((e) => e.ruleId === 'DGA.STATUS' && e.transition === 'RAISE');
      expect(statusRaises, `seed ${seed}`).toHaveLength(1);
      const annunciations = evs.filter(
        (e) =>
          (e.transition === 'RAISE' ||
            e.transition === 'ESCALATE' ||
            e.transition === 'REACTIVATE') &&
          WARNING_OR_ABOVE.has(e.severity),
      );
      expect(annunciations.length, `seed ${seed}`).toBeLessThanOrEqual(6);
      if (evs.some((e) => e.ruleId === 'DGA.STATUS' && e.transition === 'DEESCALATE')) {
        flickerSeeds++;
      }
    }
    expect(flickerSeeds).toBeLessThanOrEqual(6); // sweep: 2 / 200
  }, 120_000);
});
