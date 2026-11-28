/**
 * Chaos transport (architecture §5 "Chaos transport", §7.2) on synthetic frames.
 *   dup: an extra copy; reorder: delayed reorderDelayTicks; late: delayed lateDelayTicks.min–max;
 *   outage: the uplink is down N sim-min, devices buffer and flush with buffered: true.
 * A "tick" is one wall tick: frames sent during it, then endTick() releases due delayed frames
 * after that tick's own frames.
 */
import { describe, expect, it } from 'vitest';
import { EDGE_DEVICE_ID, type EdgeFrame, type Frame } from '@twin/domain';
import { ChaosTransport, chaosDefaults } from '../../src/sim/chaos.js';
import { DeviceUplink, EdgeDevice } from '../../src/sim/devices.js';
import { mulberry32 } from '../../src/sim/rng.js';
import { config, MON_T0_MS, MS_PER_MIN } from '../support.js';

const cfg = config();
const CH: EdgeFrame['ch'] = {
  ambient_c: 17,
  load_pu: 0.5,
  top_oil_c: 40,
  hotspot_fo_c: 50,
  fan_cmd: 0,
  pd_max_pc: 20,
  pd_rate_pps: 5,
};

/** Send `ticks` ticks of `perTick` frames; returns the arrival order of seqs (with tick index). */
function drive(
  chaos: ChaosTransport,
  ticks: number,
  perTick: number,
  tickRef: { t: number },
): void {
  const edge = new EdgeDevice();
  for (let t = 0; t < ticks; t++) {
    tickRef.t = t;
    for (let k = 0; k < perTick; k++) {
      chaos.send(edge.sample(MON_T0_MS + (t * perTick + k + 1) * MS_PER_MIN, CH));
    }
    chaos.endTick();
  }
  // Drain whatever is still in flight.
  for (let t = ticks; t < ticks + 10; t++) {
    tickRef.t = t;
    chaos.endTick();
  }
}

function setup(overrides: Partial<ReturnType<typeof chaosDefaults>>, seed = 42) {
  const arrivals: { seq: number; tick: number }[] = [];
  const tickRef = { t: 0 };
  const chaos = new ChaosTransport(
    { ...chaosDefaults(cfg), enabled: true, dupRate: 0, reorderRate: 0, lateRate: 0, ...overrides },
    mulberry32(seed),
    (f: Frame) => arrivals.push({ seq: f.seq, tick: tickRef.t }),
  );
  return { chaos, arrivals, tickRef };
}

describe('chaos defaults from config', () => {
  it('uses sim.chaos and starts disabled', () => {
    const d = chaosDefaults(cfg);
    expect(d).toEqual({
      enabled: false,
      dupRate: 0.05,
      reorderRate: 0.05,
      reorderDelayTicks: 1,
      lateRate: 0.01,
      lateDelayTicksMin: 3,
      lateDelayTicksMax: 5,
    });
    expect(cfg.sim.chaos.outageMin).toBe(20);
  });
});

describe('chaos transport', () => {
  it('disabled: every frame delivered once, immediately, in order, and no PRNG draw', () => {
    let draws = 0;
    const arrivals: number[] = [];
    const chaos = new ChaosTransport(
      { ...chaosDefaults(cfg), enabled: false, dupRate: 1 },
      () => {
        draws++;
        return 0;
      },
      (f) => arrivals.push(f.seq),
    );
    const edge = new EdgeDevice();
    for (let i = 1; i <= 100; i++) chaos.send(edge.sample(MON_T0_MS + i * MS_PER_MIN, CH));
    expect(arrivals).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(draws).toBe(0);
  });

  it('dupRate = 1.0: every frame arrives exactly twice', () => {
    const { chaos, arrivals, tickRef } = setup({ dupRate: 1 });
    drive(chaos, 50, 3, tickRef);
    const counts = new Map<number, number>();
    for (const a of arrivals) counts.set(a.seq, (counts.get(a.seq) ?? 0) + 1);
    expect(counts.size).toBe(150);
    for (const [, c] of counts) expect(c).toBe(2);
    expect(chaos.stats.duplicated).toBe(150);
  });

  it('reorderRate = 1.0: each frame arrives exactly 1 tick late, after the next tick’s frames', () => {
    const { chaos, arrivals, tickRef } = setup({ reorderRate: 1 });
    drive(chaos, 20, 1, tickRef);
    expect(arrivals).toHaveLength(20);
    arrivals.forEach((a) => expect(a.tick - (a.seq - 1)).toBe(1));
    expect(chaos.stats.reordered).toBe(20);
  });

  it('reorderRate = 0.5 at 60 substeps/tick (×3600): frames overtaken, displacement < 2 ticks', () => {
    const edge = new EdgeDevice();
    const order: number[] = [];
    const chaos2 = new ChaosTransport(
      { ...chaosDefaults(cfg), enabled: true, dupRate: 0, lateRate: 0, reorderRate: 0.5 },
      mulberry32(3),
      (f) => order.push(f.seq),
    );
    for (let t = 0; t < 10; t++) {
      for (let k = 0; k < 60; k++)
        chaos2.send(edge.sample(MON_T0_MS + (t * 60 + k + 1) * MS_PER_MIN, CH));
      chaos2.endTick();
    }
    chaos2.endTick();
    expect(new Set(order).size).toBe(600);
    expect(order).toHaveLength(600);
    // Some frames overtaken (out of seq order), and the max displacement is bounded by 2 ticks.
    let inversions = 0;
    let maxSeen = 0;
    for (const s of order) {
      if (s < maxSeen) {
        inversions++;
        expect(maxSeen - s).toBeLessThan(120);
      }
      maxSeen = Math.max(maxSeen, s);
    }
    expect(inversions).toBeGreaterThan(0);
  });

  it('lateRate = 1.0: every frame is delayed 3–5 ticks (beyond the 2 s reorder window)', () => {
    const { chaos, arrivals, tickRef } = setup({ lateRate: 1 });
    drive(chaos, 200, 1, tickRef);
    expect(arrivals).toHaveLength(200);
    const delays = arrivals.map((a) => a.tick - (a.seq - 1));
    for (const d of delays) {
      expect(d).toBeGreaterThanOrEqual(3);
      expect(d).toBeLessThanOrEqual(5);
    }
    expect(new Set(delays)).toEqual(new Set([3, 4, 5]));
    expect(chaos.stats.late).toBe(200);
  });

  it('rates at their defaults: dup/reorder/late fractions are near 5 % / 5 % / 1 % (20k frames)', () => {
    const { chaos, arrivals, tickRef } = setup({
      dupRate: 0.05,
      reorderRate: 0.05,
      lateRate: 0.01,
    });
    drive(chaos, 20_000, 1, tickRef);
    const n = 20_000;
    expect(Math.abs(chaos.stats.duplicated / n - 0.05)).toBeLessThan(0.01);
    expect(Math.abs(chaos.stats.reordered / n - 0.05)).toBeLessThan(0.01);
    expect(Math.abs(chaos.stats.late / n - 0.01)).toBeLessThan(0.004);
    expect(arrivals).toHaveLength(n + chaos.stats.duplicated);
  });

  it('same seed → same arrival order', () => {
    const run = (): number[] => {
      const { chaos, arrivals, tickRef } = setup({ dupRate: 0.2, reorderRate: 0.2, lateRate: 0.1 });
      drive(chaos, 300, 2, tickRef);
      return arrivals.map((a) => a.seq);
    };
    expect(run()).toEqual(run());
  });
});

describe('outage + device buffering', () => {
  it('link is down for exactly outageMin sim-min', () => {
    const { chaos } = setup({});
    const start = MON_T0_MS;
    chaos.startOutage(start, 20);
    expect(chaos.linkUp(start)).toBe(false);
    expect(chaos.linkUp(start + 20 * MS_PER_MIN - 1)).toBe(false);
    expect(chaos.linkUp(start + 20 * MS_PER_MIN)).toBe(true);
  });

  it('frames sampled during the outage are buffered, then flushed in seq order with buffered: true', () => {
    const delivered: Frame[] = [];
    const chaos = new ChaosTransport(chaosDefaults(cfg), mulberry32(1), (f) => delivered.push(f));
    const edge = new EdgeDevice();
    const uplink = new DeviceUplink();
    const outageStart = MON_T0_MS + 10 * MS_PER_MIN;
    for (let m = 1; m <= 60; m++) {
      const ts = MON_T0_MS + m * MS_PER_MIN;
      if (ts === outageStart) chaos.startOutage(ts, 20);
      for (const f of uplink.emit(edge.sample(ts, CH), chaos.linkUp(ts))) chaos.send(f);
      chaos.endTick();
    }
    expect(delivered.map((f) => f.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    const flagged = delivered.filter((f) => f.buffered === true).map((f) => f.seq);
    // Sampled at minutes 10..29 (link down from t=10 to t<30) → seqs 10..29 buffered.
    expect(flagged).toEqual(Array.from({ length: 20 }, (_, i) => i + 10));
    // Nothing arrives while the link is down; the flush arrives together with seq 30.
    expect(delivered.every((f) => f.deviceId === EDGE_DEVICE_ID)).toBe(true);
    expect(uplink.bufferedCount).toBe(0);
  });
});
