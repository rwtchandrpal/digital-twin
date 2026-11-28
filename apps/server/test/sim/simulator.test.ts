/**
 * Simulator end to end (architecture §2.3 runtime loop, §5, §6.1–6.2; P4 verification criteria):
 *  - determinism: seed 42, 3 sim-days, two runs → byte-identical frame streams (SHA-256);
 *  - chaos on vs off → identical pre-transport frame sequence (chaos has its own PRNG stream);
 *  - every frame satisfies the §6.1 shape and §6.2 bounds;
 *  - ×3600 → 60 edge frames + 1 DGA frame per wall tick; pause stops everything;
 *  - outage at ×60 → buffered flush; dupRate 1.0 → every frame delivered twice;
 *  - 30 sim-days at a 60 s step is timed and reported (P5 seed budget ≤ 200 ms in total).
 */
import { describe, expect, it } from 'vitest';
import type { DgaFrame, EdgeFrame, Frame } from '@twin/domain';
import { Simulator } from '../../src/sim/simulator.js';
import {
  at,
  config,
  MON_T0_MS,
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MIN,
  report,
  sha256,
} from '../support.js';

const cfg = config();

function collect(opts: { seed?: number; speed?: number; days: number; chaos?: boolean }) {
  const delivered: Frame[] = [];
  const sampled: Frame[] = [];
  const sim = new Simulator({
    cfg,
    seed: opts.seed ?? 42,
    t0Ms: MON_T0_MS,
    speed: opts.speed ?? 60,
    deliver: (f) => delivered.push(f),
    tap: (f) => sampled.push(f),
  });
  if (opts.chaos === true) {
    sim.configureChaos({ enabled: true, dupRate: 0.2, reorderRate: 0.2, lateRate: 0.05 });
  }
  sim.runFor(opts.days * MS_PER_DAY);
  sim.drain();
  return { sim, delivered, sampled };
}

const lines = (fs: readonly Frame[]): string[] => fs.map((f) => JSON.stringify(f));

describe('determinism', () => {
  it('seed 42, 3 sim-days at ×60: two runs give byte-identical frame streams', () => {
    const a = collect({ days: 3 });
    const b = collect({ days: 3 });
    expect(a.delivered.length).toBe(3 * 1440 + 3 * 24);
    expect(sha256(lines(a.delivered))).toBe(sha256(lines(b.delivered)));
    const c = collect({ days: 3, seed: 43 });
    expect(sha256(lines(c.delivered))).not.toBe(sha256(lines(a.delivered)));
  });

  it('chaos on vs off: identical pre-transport frame sequence; delivered stream differs', () => {
    const off = collect({ days: 3 });
    const on = collect({ days: 3, chaos: true });
    expect(sha256(lines(on.sampled))).toBe(sha256(lines(off.sampled)));
    expect(sha256(lines(on.delivered))).not.toBe(sha256(lines(off.delivered)));
    expect(on.sim.chaos.stats.duplicated).toBeGreaterThan(0);
    expect(on.sim.chaos.stats.reordered).toBeGreaterThan(0);
    expect(on.sim.chaos.stats.late).toBeGreaterThan(0);
  });

  it('scenarios + controls are deterministic too', () => {
    const run = (): string => {
      const out: Frame[] = [];
      const sim = new Simulator({
        cfg,
        seed: 42,
        t0Ms: MON_T0_MS,
        speed: 600,
        deliver: (f) => out.push(f),
      });
      sim.runFor(6 * MS_PER_HOUR);
      sim.injectScenario({ type: 'THERMAL_FAULT' });
      sim.injectScenario({ type: 'COOLING_DEGRADATION', severity: 0.8 });
      sim.applyControl({ type: 'FANS_FORCE_ON' });
      sim.runFor(12 * MS_PER_HOUR);
      return sha256(lines(out));
    };
    expect(run()).toBe(run());
  });
});

describe('frames: §6.1 shape and §6.2 bounds', () => {
  const b = cfg.quality.rangeBounds;
  const inRange = (x: number, r: { min: number; max: number }): boolean => x >= r.min && x <= r.max;

  function checkEdge(f: EdgeFrame, simNowMs: number): void {
    expect(f.v).toBe(1);
    expect(f.assetId).toBe('TX-01');
    expect(f.deviceId).toBe('edge-1');
    expect(Object.keys(f.ch).sort()).toEqual([
      'ambient_c',
      'fan_cmd',
      'hotspot_fo_c',
      'load_pu',
      'pd_max_pc',
      'pd_rate_pps',
      'top_oil_c',
    ]);
    expect(inRange(f.ch.ambient_c, b.ambientC)).toBe(true);
    expect(inRange(f.ch.load_pu, b.loadPu)).toBe(true);
    expect(inRange(f.ch.top_oil_c, b.temperatureC)).toBe(true);
    expect(inRange(f.ch.hotspot_fo_c, b.temperatureC)).toBe(true);
    expect(inRange(f.ch.pd_max_pc, b.pdMaxPc)).toBe(true);
    expect(inRange(f.ch.pd_rate_pps, b.pdRatePps)).toBe(true);
    expect([0, 1]).toContain(f.ch.fan_cmd);
    expect(f.eventTs).toBeLessThanOrEqual(simNowMs + b.futureToleranceS * 1000);
  }
  function checkDga(f: DgaFrame, simNowMs: number): void {
    expect(f.deviceId).toBe('dga-1');
    for (const [g, v] of Object.entries(f.ppm)) {
      expect(inRange(v, g === 'co2' ? b.co2Ppm : b.gasPpm), `${g}=${v}`).toBe(true);
    }
    expect(f.eventTs).toBeLessThanOrEqual(simNowMs + b.futureToleranceS * 1000);
  }

  it('3 days with every scenario active at some point: all frames valid, seq monotonic +1', () => {
    const frames: Frame[] = [];
    const nowAt: number[] = [];
    let clockNow = (): number => 0;
    const sim: Simulator = new Simulator({
      cfg,
      seed: 7,
      t0Ms: MON_T0_MS,
      speed: 3600,
      deliver: (f) => {
        frames.push(f);
        nowAt.push(clockNow());
      },
    });
    clockNow = () => sim.clock.nowMs;
    sim.injectScenario({ type: 'OVERLOAD', severity: 1.5, durationMin: 360 });
    sim.runFor(8 * MS_PER_HOUR);
    sim.injectScenario({ type: 'COOLING_DEGRADATION', severity: 1 });
    sim.injectScenario({ type: 'ARCING', severity: 50 });
    sim.injectScenario({ type: 'PD_ACTIVITY', severity: 10 });
    sim.injectScenario({ type: 'THERMAL_FAULT', severity: 20 });
    sim.runFor(MS_PER_DAY);
    sim.injectScenario({ type: 'SENSOR_STUCK' });
    sim.runFor(2 * MS_PER_DAY);
    const seqs = { 'edge-1': 0, 'dga-1': 0 };
    frames.forEach((f, i) => {
      expect(f.seq).toBe(seqs[f.deviceId] + 1);
      seqs[f.deviceId] = f.seq;
      if (f.kind === 'edge') checkEdge(f, at(nowAt, i));
      else checkDga(f, at(nowAt, i));
    });
    expect(seqs['dga-1']).toBe(3 * 24 + 8);
  });
});

describe('runtime loop: substeps, DGA period, pause', () => {
  it.each([
    [1, 1, 1000],
    [60, 1, 60_000],
    [600, 10, 60_000],
    [3600, 60, 60_000],
  ])('×%i: one tick → %i edge frames spaced %i ms', (speed, n, spacing) => {
    const frames: Frame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 1,
      t0Ms: MON_T0_MS,
      speed,
      deliver: (f) => frames.push(f),
    });
    sim.tick();
    const edge = frames.filter((f) => f.kind === 'edge');
    expect(edge).toHaveLength(n);
    edge.forEach((f, i) => expect(f.eventTs).toBe(MON_T0_MS + (i + 1) * spacing));
    expect(sim.clock.nowMs).toBe(MON_T0_MS + speed * 1000);
  });

  it('DGA frame once per sim.clock.dgaPeriodMin (60 min), on the hour after t0', () => {
    const frames: Frame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 1,
      t0Ms: MON_T0_MS,
      speed: 3600,
      deliver: (f) => frames.push(f),
    });
    for (let i = 0; i < 5; i++) sim.tick();
    const dga = frames.filter((f) => f.kind === 'dga');
    expect(dga.map((f) => (f.eventTs - MON_T0_MS) / MS_PER_HOUR)).toEqual([1, 2, 3, 4, 5]);
  });

  it('pause stops sim time and frame emission; speed change takes effect on the next tick', () => {
    const frames: Frame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 1,
      t0Ms: MON_T0_MS,
      speed: 60,
      deliver: (f) => frames.push(f),
    });
    sim.tick();
    sim.clock.setPaused(true);
    for (let i = 0; i < 10; i++) sim.tick();
    expect(frames).toHaveLength(1);
    expect(sim.clock.nowMs).toBe(MON_T0_MS + 60_000);
    sim.clock.setPaused(false);
    sim.clock.setSpeed(600);
    sim.tick();
    expect(frames.filter((f) => f.kind === 'edge')).toHaveLength(11);
  });
});

describe('chaos through the simulator', () => {
  it('dupRate = 1.0: every frame (edge and DGA) is delivered exactly twice', () => {
    const delivered: Frame[] = [];
    const sampled: Frame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 42,
      t0Ms: MON_T0_MS,
      speed: 3600,
      deliver: (f) => delivered.push(f),
      tap: (f) => sampled.push(f),
    });
    sim.configureChaos({ enabled: true, dupRate: 1, reorderRate: 0, lateRate: 0 });
    sim.runFor(MS_PER_DAY);
    sim.drain();
    expect(delivered).toHaveLength(2 * sampled.length);
    const key = (f: Frame): string => `${f.deviceId}:${f.seq}`;
    const counts = new Map<string, number>();
    for (const f of delivered) counts.set(key(f), (counts.get(key(f)) ?? 0) + 1);
    expect([...counts.values()].every((c) => c === 2)).toBe(true);
    expect(counts.size).toBe(sampled.length);
  });

  it('outage 20 sim-min at ×60: nothing delivered for 20 ticks, then a buffered flush in order', () => {
    const delivered: { f: Frame; tick: number }[] = [];
    let tick = 0;
    const sim = new Simulator({
      cfg,
      seed: 42,
      t0Ms: MON_T0_MS,
      speed: 60,
      deliver: (f) => delivered.push({ f, tick }),
    });
    for (tick = 1; tick <= 10; tick++) sim.tick();
    sim.startOutage(); // default sim.chaos.outageMin = 20
    for (; tick <= 60; tick++) sim.tick();
    const edge = delivered.filter((d) => d.f.kind === 'edge');
    expect(edge.map((d) => d.f.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    const buffered = edge.filter((d) => d.f.buffered === true);
    // Outage [00:10, 00:30): frames sampled at 00:11 … 00:29 are held (the 00:10 one went out).
    expect(buffered.map((d) => d.f.seq)).toEqual(Array.from({ length: 19 }, (_, i) => i + 11));
    // Silent during ticks 11..29, then the flush arrives with the live 00:30 frame on tick 30.
    expect(edge.filter((d) => d.tick >= 11 && d.tick <= 29)).toHaveLength(0);
    expect(buffered.every((d) => d.tick === 30)).toBe(true);
    // The hourly DGA sample (01:00, tick 60) is after the outage, so it is live.
    expect(delivered.filter((d) => d.f.kind === 'dga').map((d) => d.f.buffered ?? false)).toEqual([
      false,
    ]);
  });
});

describe('scenarios and controls through the simulator', () => {
  it('OVERLOAD 1.40 pu for 3 h: load ≈ 1.40 during, back to the profile after; events emitted', () => {
    const frames: EdgeFrame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 42,
      t0Ms: MON_T0_MS,
      speed: 60,
      deliver: (f) => f.kind === 'edge' && frames.push(f),
    });
    sim.runFor(18 * MS_PER_HOUR);
    const rec = sim.injectScenario({ type: 'OVERLOAD', severity: 1.4, durationMin: 180 });
    sim.runFor(4 * MS_PER_HOUR);
    const during = frames.filter(
      (f) => f.eventTs > rec.tsStart && f.eventTs < rec.tsStart + 3 * MS_PER_HOUR,
    );
    const mean = during.reduce((a, f) => a + f.ch.load_pu, 0) / during.length;
    expect(Math.abs(mean - 1.4)).toBeLessThan(0.03);
    const after = frames.filter((f) => f.eventTs > rec.tsStart + 3 * MS_PER_HOUR + 10 * MS_PER_MIN);
    expect(after.every((f) => f.ch.load_pu < 1.2)).toBe(true);
    expect(sim.scenarios.events.map((e) => e.kind)).toEqual(['start', 'end']);
  });

  it('DERATE caps the plant load; CLEAR restores it; control events recorded', () => {
    const frames: EdgeFrame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 42,
      t0Ms: MON_T0_MS,
      speed: 60,
      deliver: (f) => f.kind === 'edge' && frames.push(f),
    });
    sim.runFor(19 * MS_PER_HOUR);
    sim.applyControl({ type: 'DERATE', targetPu: 0.6 });
    sim.runFor(MS_PER_HOUR);
    sim.applyControl({ type: 'CLEAR' });
    sim.runFor(MS_PER_HOUR);
    const capped = frames.filter(
      (f) => f.eventTs > MON_T0_MS + 19 * MS_PER_HOUR && f.eventTs <= MON_T0_MS + 20 * MS_PER_HOUR,
    );
    expect(capped.every((f) => f.ch.load_pu <= 0.6)).toBe(true);
    const free = frames.filter((f) => f.eventTs > MON_T0_MS + 20 * MS_PER_HOUR);
    expect(free.some((f) => f.ch.load_pu > 0.8)).toBe(true);
    expect(sim.control.events.map((e) => e.type)).toEqual(['DERATE', 'CLEAR']);
  });

  it('FANS_FORCE_ON at night → fan_cmd 1 (fans otherwise off overnight)', () => {
    const frames: EdgeFrame[] = [];
    const sim = new Simulator({
      cfg,
      seed: 42,
      t0Ms: MON_T0_MS,
      speed: 60,
      deliver: (f) => f.kind === 'edge' && frames.push(f),
    });
    sim.runFor(4 * MS_PER_HOUR);
    expect(frames.at(-1)?.ch.fan_cmd).toBe(0);
    sim.applyControl({ type: 'FANS_FORCE_ON' });
    sim.runFor(MS_PER_HOUR);
    expect(frames.slice(-60).every((f) => f.ch.fan_cmd === 1)).toBe(true);
  });
});

describe('performance', () => {
  it('30 sim-days of plant + devices at a 60 s step (timed, reported)', () => {
    // Warm-up run, then best of 3: other test files run in parallel workers, and best-of is the
    // least contention-sensitive estimate. P5's whole seed (sim + core + DB) budget is seed.budgetMs.
    const once = (): { ms: number; n: number } => {
      let n = 0;
      const sim = new Simulator({ cfg, seed: 42, t0Ms: MON_T0_MS, speed: 60, deliver: () => n++ });
      const t = performance.now();
      for (let i = 0; i < 30 * 1440; i++) sim.step(60);
      return { ms: performance.now() - t, n };
    };
    const cold = once();
    const warm = [once(), once(), once()].map((r) => r.ms);
    const best = Math.min(...warm);
    report(
      `[perf] 30 sim-days plant + devices @ 60 s: cold ${cold.ms.toFixed(1)} ms, warm best ${best.toFixed(1)} ms ` +
        `(runs ${warm.map((m) => m.toFixed(1)).join(' / ')}), ${cold.n} frames`,
    );
    expect(cold.n).toBe(30 * 1440 + 30 * 24);
    expect(best).toBeLessThan(cfg.seed.budgetMs);
  });
});
