/**
 * Boot seed (architecture §3.2 [revised 28 Nov]): the real simulator runs through the real
 * ingest and twin core over 30 sim-days; only the storage resolution differs by tier.
 *
 *  - Incidents at site-local clock times on the local calendar day N days before t0's local date.
 *  - Tier "rollup15m": no raw rows; the seed watermark W_edge = last edge seq of that tier.
 *  - Rollups for every tier are built in memory with the live merge function, written per bucket.
 *  - No checkStale (the seed has no outages). No SSE. PD baseline learned and set at t0 − 23 d.
 *  - HI snapshots on the 15-min grid seedStart + k·15 min (no ticks in the seed, so the
 *    band/restricted-change trigger is evaluated at the grid only: AI choice, for review).
 *  - End of seed: every open RTN_UNACK alarm is acknowledged with actor 'seed' at t0.
 */
import {
  ASSET_ID,
  DGA_DEVICE_ID,
  EDGE_DEVICE_ID,
  PdBaseline,
  type AlarmEvent,
  type Frame,
  type TxConfig,
} from '@twin/domain';
import type { TwinCore } from './core/twinCore.js';
import type { Store } from './db.js';
import type { Ingest } from './ingest.js';
import { RollupAccumulator } from './rollup.js';
import type { Simulator } from './sim/simulator.js';

const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const SEC_PER_HOUR = 3600;

export interface IncidentWindow {
  readonly type: 'OVERLOAD' | 'PD_ACTIVITY';
  readonly startMs: number;
  readonly endMs: number;
  readonly severity: number;
}

/** §3.2 [revised 28 Nov]: local clock hours on the local day `day` relative to t0's local date. */
export function seedIncidentWindows(cfg: TxConfig, t0Ms: number): IncidentWindow[] {
  const offMs = cfg.assumptions.site.utcOffsetMin * MS_PER_MIN;
  const localDay0 = Math.floor((t0Ms + offMs) / MS_PER_DAY);
  return cfg.seed.incidents.map((inc) => {
    const dayStartUtc = (localDay0 + inc.day) * MS_PER_DAY - offMs;
    return {
      type: inc.type,
      startMs: dayStartUtc + inc.startHour * MS_PER_HOUR,
      endMs: dayStartUtc + inc.endHour * MS_PER_HOUR,
      severity: inc.type === 'OVERLOAD' ? inc.loadPu : inc.medianMultiplier,
    };
  });
}

export interface SeedInfo {
  seedMs: number;
  edgeFrames: number;
  dgaFrames: number;
  watermark: Record<string, number>;
  budgetNote: string | null;
  frames?: Frame[];
  activeAtT0: string[];
}

export interface SeedContext {
  readonly cfg: TxConfig;
  readonly t0Ms: number;
  readonly sim: Simulator;
  readonly core: TwinCore;
  readonly ingest: Ingest;
  readonly store: Store;
  /** Set by the seed; the server's tap forwards every sampled frame here. */
  setTap(fn: ((f: Frame) => void) | null): void;
  /** Persist an HI snapshot at sim time ts (queued in the current transaction). */
  snapshotHealth(tsMs: number): void;
  /** Queue the alarm writes for core events since the last call. */
  flushAlarmEvents(): AlarmEvent[];
  readonly capture: boolean;
  readonly now: () => number;
}

export function runSeed(ctx: SeedContext): SeedInfo {
  const { cfg, t0Ms, sim, core, ingest, store } = ctx;
  const started = ctx.now();
  const seedStart = sim.clock.nowMs;
  const firstFromH = cfg.seed.tiers[0]?.fromH ?? 0;
  if (seedStart !== t0Ms + firstFromH * MS_PER_HOUR)
    throw new Error(`seed: clock at ${seedStart}, expected t0 ${firstFromH} h`);

  for (const w of seedIncidentWindows(cfg, t0Ms)) {
    const rec = sim.scenarios.schedule(
      {
        type: w.type,
        severity: w.severity,
        durationMin: (w.endMs - w.startMs) / MS_PER_MIN,
        startMs: w.startMs,
        source: 'seed',
      },
      seedStart,
    );
    ingest.enqueue(() => store.putScenario(ASSET_ID, rec));
  }

  const pd = new PdBaseline(t0Ms, cfg.pd);
  let baselineSet = false;
  const frames: Frame[] | undefined = ctx.capture ? [] : undefined;
  let edgeFrames = 0;
  let dgaFrames = 0;
  ctx.setTap((f) => {
    frames?.push(f);
    if (f.kind === 'edge') {
      edgeFrames++;
      if (!baselineSet) pd.add(f.eventTs, f.ch.pd_max_pc);
    } else dgaFrames++;
  });

  const acc = new RollupAccumulator(cfg.seed.rollupBucketMin * MS_PER_MIN);
  const hiEveryMs = cfg.seed.healthSnapshotEveryMin * MS_PER_MIN;
  let nextHiMs = seedStart + hiEveryMs;
  let watermarkSet = false;

  try {
    store.rollupSink = acc;
    for (const tier of cfg.seed.tiers) {
      store.rawEnabled = tier.store !== 'rollup15m';
      if (store.rawEnabled && !watermarkSet) {
        ingest.setWatermark(EDGE_DEVICE_ID, ingest.lastApplied(EDGE_DEVICE_ID));
        ingest.setWatermark(DGA_DEVICE_ID, 0);
        watermarkSet = true;
      }
      const steps = Math.round(((tier.toH - tier.fromH) * SEC_PER_HOUR) / tier.stepSec);
      for (let i = 0; i < steps; i++) {
        sim.step(tier.stepSec);
        const now = sim.clock.nowMs;
        if (!baselineSet && now >= pd.toMs) {
          core.setPdBaseline(pd.value());
          baselineSet = true;
        }
        if (now >= nextHiMs) {
          ctx.snapshotHealth(now);
          nextHiMs += hiEveryMs;
        }
      }
      ctx.flushAlarmEvents();
      // Commit per tier: the queued telemetry writes read rawEnabled / rollupSink at commit.
      if (!ingest.commit()) throw new Error('seed: DB commit failed');
    }
    if (!watermarkSet) {
      ingest.setWatermark(EDGE_DEVICE_ID, ingest.lastApplied(EDGE_DEVICE_ID));
      ingest.setWatermark(DGA_DEVICE_ID, 0);
    }
  } finally {
    store.rollupSink = null;
    store.rawEnabled = true;
    ctx.setTap(null);
  }

  // End of seed: acknowledge seeded RTN_UNACK alarms as the seed, never as an operator.
  const activeAtT0: string[] = [];
  for (const inst of core.alarms.instances()) {
    if (inst.state === 'RTN_UNACK') {
      const r = core.alarms.ack(inst.id, 'seed', t0Ms, 'seed');
      if (r.ok) core.events.push(r.event);
    } else activeAtT0.push(`${inst.ruleId}:${inst.state}:${inst.severity}`);
  }
  ctx.flushAlarmEvents();
  for (const r of acc.rows()) ingest.enqueue(() => store.putRollup(r));
  const watermark = {
    [EDGE_DEVICE_ID]: ingest.watermark(EDGE_DEVICE_ID),
    [DGA_DEVICE_ID]: ingest.watermark(DGA_DEVICE_ID),
  };
  for (const [dev, seq] of Object.entries(watermark))
    ingest.enqueue(() => store.putWatermark(dev, seq));
  if (!ingest.commit()) throw new Error('seed: DB commit failed');

  const seedMs = ctx.now() - started;
  let budgetNote: string | null = null;
  if (seedMs > cfg.seed.budgetMs) {
    budgetNote =
      `seed_ms ${seedMs.toFixed(0)} over the ${cfg.seed.budgetMs} ms budget; relaxed to ` +
      `${cfg.seed.relaxedBudgetMs} ms (DECISIONS 28 Nov): ${edgeFrames} edge frames go through ` +
      'validation, ordering, the twin core and the alarm engine; history is never cut';
  }
  return {
    seedMs,
    edgeFrames,
    dgaFrames,
    watermark,
    budgetNote,
    activeAtT0,
    ...(frames !== undefined ? { frames } : {}),
  };
}
