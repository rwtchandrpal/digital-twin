/**
 * Plant physics and sensor layer (architecture §4.1, §4.4, §4.5, §5; P4 checklist).
 *
 * Expected values:
 *  - §5 load K(h) and A3 ambient; AR(1) φ = 0.95, σ = 3 % (stationary σ, φ per sim-minute) [D].
 *  - §4.1 fan failure at 85 MVA, 18 °C: residual 7.1 K @ 15 min, 19.7 @ 60 (±0.3); plant ONAN
 *    steady 127.05 °C (±0.3). Here produced by COOLING_DEGRADATION sev 1.0 (S_stage → 60 MVA,
 *    τo → ONAN), which must be physically the same as a full fan failure.
 *  - §4.4 gas ODE: dC/dt = f_g(θh) + F_g(t) − λ(C − C_bg), λ = 1/60 day⁻¹.
 *  - §4.5 PD: log-normal, median 20 pC, σ = 0.4; ~5 pps.
 *  - Step-size invariance through the plant path: dt 1 s vs 60 s within 0.3 K (units trap).
 */
import { describe, expect, it } from 'vitest';
import { ThermalModel, thermalParams, type GasPpm } from '@twin/domain';
import { AmbientModel, a3AmbientC } from '../../src/sim/ambient.js';
import { GasModel, readAnalyser, thermalTermPpmPerDay } from '../../src/sim/gas.js';
import { LoadModel, localClock, profilePu } from '../../src/sim/load.js';
import { PdProcess } from '../../src/sim/pd.js';
import {
  NO_CONTROLS,
  NO_EFFECTS,
  Plant,
  SensorLayer,
  degradedPlantParams,
  type PlantEffects,
} from '../../src/sim/plant.js';
import { createStreams, mulberry32 } from '../../src/sim/rng.js';
import {
  at,
  config,
  MON_T0_MS,
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MIN,
  noiseFreeConfig,
} from '../support.js';

const cfg = config();
const quiet = noiseFreeConfig();
const constant = (v: number) => ({ next: () => v });

describe('local time and load profile (§5)', () => {
  it('Monday 00:00 IST is hour 0 on a weekday; Saturday is a weekend', () => {
    expect(localClock(MON_T0_MS, 330)).toEqual({ hour: 0, weekend: false });
    expect(localClock(MON_T0_MS + 15 * MS_PER_HOUR, 330).hour).toBeCloseTo(15, 9);
    expect(localClock(MON_T0_MS - 2 * MS_PER_DAY, 330).weekend).toBe(true); // Sat 28 Nov
    expect(localClock(MON_T0_MS - 1 * MS_PER_DAY, 330).weekend).toBe(true); // Sun 29 Nov
    expect(localClock(MON_T0_MS + 4 * MS_PER_DAY, 330).weekend).toBe(false); // Fri 4 Dec
  });

  it('weekday K(h) = 0.4 + 0.3·exp(−((h−8)/1.5)²) + 0.55·exp(−((h−20)/2)²); weekend ×0.85', () => {
    for (const h of [0, 3, 8, 12, 18, 20, 23.5]) {
      const k =
        0.4 + 0.3 * Math.exp(-(((h - 8) / 1.5) ** 2)) + 0.55 * Math.exp(-(((h - 20) / 2) ** 2));
      expect(profilePu(cfg, h, false)).toBeCloseTo(k, 12);
      expect(profilePu(cfg, h, true)).toBeCloseTo(0.85 * k, 12);
    }
    expect(profilePu(cfg, 18, false)).toBeCloseTo(0.602, 3); // §4.1 overload initial K(18:00)
  });

  it('noise-free LoadModel follows the profile; an override replaces it', () => {
    const m = new LoadModel(quiet, mulberry32(1));
    expect(m.next(MON_T0_MS + 20 * MS_PER_HOUR, 60, null)).toBeCloseTo(0.95, 9);
    expect(m.next(MON_T0_MS + 20 * MS_PER_HOUR, 60, 1.4)).toBeCloseTo(1.4, 12);
  });

  it.each([1, 60])(
    'AR(1) at dt = %i s: stationary relative σ ≈ 3 %, lag-1-min correlation ≈ 0.95',
    (dtSec) => {
      const m = new LoadModel(cfg, mulberry32(9));
      const eps: number[] = [];
      const n = Math.round((60 * MS_PER_DAY) / (dtSec * 1000));
      const every = 60 / dtSec; // sample once per sim-minute
      for (let i = 1; i <= n; i++) {
        const ts = MON_T0_MS + i * dtSec * 1000;
        const k = m.next(ts, dtSec, 1.0); // override 1.0 → K = 1 + ε
        if (i % every === 0) eps.push(k - 1);
      }
      const mean = eps.reduce((a, b) => a + b, 0) / eps.length;
      const sd = Math.sqrt(eps.reduce((a, b) => a + (b - mean) ** 2, 0) / eps.length);
      let c = 0;
      for (let i = 1; i < eps.length; i++) c += (at(eps, i) - mean) * (at(eps, i - 1) - mean);
      const rho1 = c / (eps.length - 1) / sd ** 2;
      expect(Math.abs(sd - 0.03)).toBeLessThan(0.003);
      expect(Math.abs(rho1 - 0.95)).toBeLessThan(0.01);
    },
  );
});

describe('ambient (A3 + AR(1) weather)', () => {
  it('noise-free: 17 °C ± 7 K, peak 24 °C at 15:00 local, trough 10 °C at 03:00', () => {
    const a = new AmbientModel(quiet, mulberry32(1));
    expect(a.next(MON_T0_MS + 15 * MS_PER_HOUR, 60)).toBeCloseTo(24, 9);
    expect(a.next(MON_T0_MS + 27 * MS_PER_HOUR, 60)).toBeCloseTo(10, 9);
    expect(a3AmbientC(cfg, 18)).toBeCloseTo(21.95, 2); // §4.1 overload θa(18:00)
  });

  it('weather perturbation has stationary σ ≈ sim.ambient.ar1SigmaC', () => {
    const a = new AmbientModel(cfg, mulberry32(5));
    const d: number[] = [];
    for (let i = 1; i <= 200 * 1440; i++) {
      const ts = MON_T0_MS + i * MS_PER_MIN;
      d.push(a.next(ts, 60) - a3AmbientC(cfg, localClock(ts, 330).hour));
    }
    const sd = Math.sqrt(d.reduce((s, x) => s + x * x, 0) / d.length);
    expect(Math.abs(sd - cfg.sim.ambient.ar1SigmaC)).toBeLessThan(0.05);
  });
});

describe('plant thermal (§4.1 via the plant path)', () => {
  const streams = () => createStreams(42);

  it('initialises at steady state: constant load and ambient → no boot transient', () => {
    // 85 MVA, 18 °C: fans ON (ONAN steady θo would be 105 °C) and the ONAF steady θo 60.6 °C is
    // inside the 50–65 °C hysteresis band, so the initial state is self-consistent.
    const p = new Plant(quiet, streams(), MON_T0_MS, {
      load: constant(0.85),
      ambient: constant(18),
    });
    const first = p.truth;
    for (let i = 1; i <= 600; i++) p.step(60, MON_T0_MS + i * MS_PER_MIN, NO_EFFECTS, NO_CONTROLS);
    expect(Math.abs(p.truth.hotSpotC - first.hotSpotC)).toBeLessThan(1e-9);
    expect(Math.abs(p.truth.topOilC - first.topOilC)).toBeLessThan(1e-9);
  });

  it('initial cooling stage: fans ON when the ONAN steady top-oil would reach onTopOilC', () => {
    const hot = new Plant(quiet, streams(), MON_T0_MS, {
      load: constant(0.85),
      ambient: constant(18),
    });
    expect(hot.truth.fanCmd).toBe(1);
    const cool = new Plant(quiet, streams(), MON_T0_MS, {
      load: constant(0.4),
      ambient: constant(12),
    });
    expect(cool.truth.fanCmd).toBe(0);
  });

  it('fan controller: ON at θo ≥ 65 °C, OFF at θo ≤ 50 °C, hysteresis in between', () => {
    const p = new Plant(quiet, streams(), MON_T0_MS);
    let prevFan = p.truth.fanCmd;
    let switches = 0;
    for (let i = 1; i <= 3 * 1440; i++) {
      const before = p.truth.topOilC;
      p.step(60, MON_T0_MS + i * MS_PER_MIN, NO_EFFECTS, NO_CONTROLS);
      const fan = p.truth.fanCmd;
      if (fan !== prevFan) {
        switches++;
        // The decision is taken on the top-oil at the start of the step.
        if (fan === 1) expect(before).toBeGreaterThanOrEqual(65);
        else expect(before).toBeLessThanOrEqual(50);
      }
      prevFan = fan;
    }
    expect(switches).toBeGreaterThanOrEqual(4); // on in the evening, off overnight, each day
  });

  it('COOLING_DEGRADATION sev 1.0 params = full fan failure: S_stage,ONAF 60 MVA, τo 231 min', () => {
    const d = degradedPlantParams(cfg, 1.0);
    expect(d.stages.onaf.ratingMva).toBe(60);
    expect(d.stages.onaf.tauOMin).toBeCloseTo(231, 12);
    expect(d.ratingMva.onaf).toBe(100); // K for the winding gradient stays against 100 MVA
    const half = degradedPlantParams(cfg, 0.5);
    expect(half.stages.onaf.ratingMva).toBe(80);
    expect(half.stages.onaf.tauOMin).toBeCloseTo(198, 12);
  });

  it('fan failure at 85 MVA, 18 °C: residual vs twin ONAF 7.1 K @ 15 min, 19.7 K @ 60 min (±0.3)', () => {
    const p = new Plant(quiet, streams(), MON_T0_MS, {
      load: constant(0.85),
      ambient: constant(18),
    });
    const twin = new ThermalModel(thermalParams(cfg, 'twin'));
    twin.step({ loadMva: 85, ambientC: 18, fanCmd: true }, 60);
    const fx: PlantEffects = { ...NO_EFFECTS, coolingSeverity: 1 };
    const resid: number[] = [Number.NaN];
    for (let m = 1; m <= 60; m++) {
      const t = p.step(60, MON_T0_MS + m * MS_PER_MIN, fx, NO_CONTROLS);
      expect(t.fanCmd).toBe(1); // golden rule: fan_cmd still reads ON
      const tw = twin.step({ loadMva: 85, ambientC: 18, fanCmd: t.fanCmd === 1 }, 60).state;
      resid.push(t.hotSpotC - tw.hotSpotC);
    }
    expect(Math.abs(at(resid, 15) - 7.1)).toBeLessThanOrEqual(0.3);
    expect(Math.abs(at(resid, 60) - 19.7)).toBeLessThanOrEqual(0.3);
  });

  it('fan failure: plant steady 127.05 °C (±0.3) at 85 MVA, 18 °C', () => {
    const p = new Plant(quiet, streams(), MON_T0_MS, {
      load: constant(0.85),
      ambient: constant(18),
    });
    const fx: PlantEffects = { ...NO_EFFECTS, coolingSeverity: 1 };
    for (let m = 1; m <= 5 * 1440; m++) p.step(60, MON_T0_MS + m * MS_PER_MIN, fx, NO_CONTROLS);
    expect(Math.abs(p.truth.hotSpotC - 127.05)).toBeLessThanOrEqual(0.3);
  });

  it('step-size invariance through the plant: 1 h of a 0.8 → 1.3 pu step, dt 1 s vs 60 s ≤ 0.3 K', () => {
    const run = (dtSec: number): number => {
      let load = 0.8;
      const p = new Plant(quiet, streams(), MON_T0_MS, {
        load: { next: () => load },
        ambient: constant(30),
      });
      load = 1.3;
      const n = 3600 / dtSec;
      for (let i = 1; i <= n; i++) {
        p.step(dtSec, MON_T0_MS + i * dtSec * 1000, NO_EFFECTS, {
          fansForceOn: true,
          loadCapPu: null,
        });
      }
      return p.truth.hotSpotC;
    };
    expect(Math.abs(run(1) - run(60))).toBeLessThanOrEqual(0.3);
  });

  it('controls: FANS_FORCE_ON forces fan_cmd 1; DERATE caps the load', () => {
    // 03:00 local: fans off overnight; real load model (an override must reach it).
    const p = new Plant(quiet, streams(), MON_T0_MS + 3 * MS_PER_HOUR);
    expect(p.truth.fanCmd).toBe(0);
    expect(
      p.step(60, MON_T0_MS + 3 * MS_PER_HOUR + MS_PER_MIN, NO_EFFECTS, {
        fansForceOn: true,
        loadCapPu: null,
      }).fanCmd,
    ).toBe(1);
    const t = p.step(
      60,
      MON_T0_MS + 3 * MS_PER_HOUR + 2 * MS_PER_MIN,
      { ...NO_EFFECTS, loadOverridePu: 1.4 },
      {
        fansForceOn: false,
        loadCapPu: 0.77,
      },
    );
    expect(t.loadPu).toBeCloseTo(0.77, 12);
  });
});

describe('sensor layer', () => {
  it('noise σ: top-oil/ambient 0.3 °C, FO 0.5 °C (10k samples)', () => {
    const s = new SensorLayer(cfg, mulberry32(3));
    const truth = {
      tsMs: 0,
      loadPu: 0.5,
      ambientC: 20,
      topOilC: 50,
      hotSpotC: 70,
      fanCmd: 0 as const,
      pdMaxPc: 20,
      pdRatePps: 5,
    };
    const dTo: number[] = [];
    const dFo: number[] = [];
    for (let i = 0; i < 10_000; i++) {
      const m = s.measure(truth, false);
      dTo.push(m.top_oil_c - 50);
      dFo.push(m.hotspot_fo_c - 70);
      expect(m.load_pu).toBe(0.5);
      expect(m.fan_cmd).toBe(0);
    }
    const sd = (xs: number[]): number => Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length);
    expect(Math.abs(sd(dTo) - 0.3)).toBeLessThan(0.015);
    expect(Math.abs(sd(dFo) - 0.5)).toBeLessThan(0.025);
  });

  it('SENSOR_STUCK freezes the FO channel at its last value; other channels and truth move on', () => {
    const s = new SensorLayer(cfg, mulberry32(3));
    const base = {
      tsMs: 0,
      loadPu: 0.5,
      ambientC: 20,
      topOilC: 50,
      hotSpotC: 70,
      fanCmd: 0 as const,
      pdMaxPc: 20,
      pdRatePps: 5,
    };
    const last = s.measure(base, false).hotspot_fo_c;
    const outs = [1, 2, 3, 4, 5].map((k) =>
      s.measure({ ...base, hotSpotC: 70 + 5 * k, topOilC: 50 + k }, true),
    );
    for (const o of outs) expect(o.hotspot_fo_c).toBe(last);
    expect(new Set(outs.map((o) => o.top_oil_c)).size).toBe(5);
    const resumed = s.measure({ ...base, hotSpotC: 90 }, false);
    expect(Math.abs(resumed.hotspot_fo_c - 90)).toBeLessThan(3);
  });
});

describe('gas ODE (§4.4)', () => {
  const bg = cfg.dga.backgroundPpm;

  it('stays at C_bg with no fault and θh below the thermal onset', () => {
    const g = new GasModel(cfg);
    for (let i = 0; i < 1440 * 10; i++) g.step(60, 80, {});
    for (const [k, v] of Object.entries(g.ppm)) expect(v).toBeCloseTo(bg[k as keyof GasPpm], 9);
  });

  it('thermal term f_g = a_g·max(0, θh − 90)/10 ppm/day (CH₄ a = 0.5 → 0.5 ppm/day at 100 °C)', () => {
    expect(thermalTermPpmPerDay(cfg, 'ch4', 100)).toBeCloseTo(0.5, 12);
    expect(thermalTermPpmPerDay(cfg, 'co2', 95)).toBeCloseTo(15, 12);
    expect(thermalTermPpmPerDay(cfg, 'ch4', 89)).toBe(0);
    expect(thermalTermPpmPerDay(cfg, 'h2', 120)).toBe(0); // no thermal term for H₂ / C₂H₂
    expect(thermalTermPpmPerDay(cfg, 'c2h2', 120)).toBe(0);
  });

  it('loss λ = 1/60 day⁻¹: an excess decays as exp(−t/60 d)', () => {
    const g = new GasModel(cfg);
    // Build an excess of ~10 ppm C₂H₄ in a few hours, then let it decay for 30 days.
    for (let i = 0; i < 60; i++) g.step(60, null, { c2h4: 240 }); // 1 h at 240 ppm/day ≈ +10 ppm
    const x0 = g.ppm.c2h4 - bg.c2h4;
    for (let i = 0; i < 30 * 1440; i++) g.step(60, null, {});
    expect((g.ppm.c2h4 - bg.c2h4) / x0).toBeCloseTo(Math.exp(-30 / 60), 3);
  });

  it('constant generation F: rise after 1 day = F·60·(1 − e^(−1/60))', () => {
    const g = new GasModel(cfg);
    for (let i = 0; i < 1440; i++) g.step(60, null, { ch4: 20 });
    expect(g.ppm.ch4 - bg.ch4).toBeCloseTo(20 * 60 * (1 - Math.exp(-1 / 60)), 2);
  });

  it('dtSec is seconds: 1 day at dt 1 s equals 1 day at dt 60 s', () => {
    const a = new GasModel(cfg);
    const b = new GasModel(cfg);
    for (let i = 0; i < 86_400; i++) a.step(1, null, { ch4: 20 });
    for (let i = 0; i < 1440; i++) b.step(60, null, { ch4: 20 });
    // Explicit-Euler difference is ~1e-4 ppm; a seconds/days mix-up would be off by ×60 or more.
    expect(a.ppm.ch4).toBeCloseTo(b.ppm.ch4, 3);
  });

  it('analyser noise: σ = 1.5 % of C, C₂H₂ floored at 0.05 ppm, never negative', () => {
    const r = mulberry32(11);
    const truth = { ...bg };
    const dCo2: number[] = [];
    const dC2h2: number[] = [];
    for (let i = 0; i < 20_000; i++) {
      const m = readAnalyser(cfg, truth, r);
      dCo2.push(m.co2 - truth.co2);
      dC2h2.push(m.c2h2 - truth.c2h2);
      for (const v of Object.values(m)) expect(v).toBeGreaterThanOrEqual(0);
    }
    const sd = (xs: number[]): number => Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length);
    expect(Math.abs(sd(dCo2) - 45)).toBeLessThan(2); // 1.5 % of 3000
    expect(Math.abs(sd(dC2h2) - 0.05)).toBeLessThan(0.003); // floor (1.5 % of 0.3 = 0.0045)
  });
});

describe('PD process (§4.5)', () => {
  it('median 20 pC, log σ 0.4, pulse rate ≈ 5 pps; multipliers scale both', () => {
    const run = (median: number, rate: number) => {
      const pd = new PdProcess(quiet, mulberry32(21));
      const q: number[] = [];
      const r: number[] = [];
      for (let i = 0; i < 50_000; i++) {
        const s = pd.next(60, { medianMult: median, rateMult: rate });
        q.push(s.pdMaxPc);
        r.push(s.pdRatePps);
      }
      q.sort((a, b) => a - b);
      r.sort((a, b) => a - b);
      const logs = q.map(Math.log);
      const mu = logs.reduce((a, b) => a + b, 0) / logs.length;
      const sig = Math.sqrt(logs.reduce((a, b) => a + (b - mu) ** 2, 0) / logs.length);
      return { medPc: at(q, q.length >> 1), medPps: at(r, r.length >> 1), sig };
    };
    const base = run(1, 1);
    // Bursts (2 %/h, ≤ 5 min) barely move the median.
    expect(Math.abs(base.medPc - 20) / 20).toBeLessThan(0.02);
    expect(Math.abs(base.medPps - 5) / 5).toBeLessThan(0.02);
    expect(Math.abs(base.sig - 0.4)).toBeLessThan(0.03);
    const act = run(4, 5);
    expect(Math.abs(act.medPc / base.medPc - 4)).toBeLessThan(0.1);
    expect(Math.abs(act.medPps / base.medPps - 5)).toBeLessThan(0.15);
  });

  it('noise bursts occur at ≈ 2 % per sim-hour, ×3 pd_max for 1–5 min', () => {
    const pd = new PdProcess(quiet, mulberry32(4));
    let starts = 0;
    let inBurst = false;
    const hours = 20_000;
    for (let i = 0; i < hours * 60; i++) {
      pd.next(60, { medianMult: 1, rateMult: 1 });
      if (pd.bursting && !inBurst) starts++;
      inBurst = pd.bursting;
    }
    expect(Math.abs(starts / hours - 0.02)).toBeLessThan(0.005);
  });
});
