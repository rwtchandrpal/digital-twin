/**
 * Server factory (implementation plan P5): wires simulator → ingest → twin core → SQLite → REST
 * + SSE, runs the boot seed, and owns the 1 Hz tick (architecture §2.3):
 *
 *   tick: sim.tick() (substeps → devices → chaos → ingest.receive → core)
 *         → ingest.flushReorderBuffers() → core.checkStale(simNow)
 *         → alarm writes → HI (hiLite every tick; snapshot on the 15-min grid or on a
 *           band / restricted change) → forecast → commit (one transaction) → SSE publish
 *
 * Everything time-related is injectable: t0, the wall clock (`nowWall`), the tick loop.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import pino, { type Logger } from 'pino';
import {
  ASSET_ID,
  dpIllustrative,
  lolPct,
  pdConfirmedByH2,
  type AlarmEvent,
  type DgaFrame,
  type AlarmInstance,
  type Frame,
  type HealthIndex,
  type LimitForecast,
  type SrcTag,
  type TxConfig,
} from '@twin/domain';
import { apiRouter } from './api.js';
import { TwinCore, type DgaApplied, type EdgeApplied } from './core/twinCore.js';
import { openDb, Store, type Db } from './db.js';
import { Ingest, type Arrival, type IngestStats } from './ingest.js';
import { dgaLiveJson, type DgaJson } from './payloads.js';
import { runSeed, type SeedInfo } from './seed.js';
import { TickLoop } from './sim/clock.js';
import type { ChaosSettings } from './sim/chaos.js';
import { Simulator } from './sim/simulator.js';
import { SseHub } from './sse.js';

const MS_PER_SEC = 1000;
const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;
const TICK_MS = 1000;

export interface ServerOptions {
  readonly config: TxConfig;
  /** Boot wall time (epoch ms); sim t0 = this floored to the whole minute (§3.1). */
  readonly t0Ms: number;
  readonly dbPath?: string;
  /** Wall clock in epoch ms (reorder timeout, ingested_wall, SSE id base, uptime). */
  readonly nowWall?: () => number;
  /** Start the 1 Hz loop and the heartbeat timer (false in tests). Default true. */
  readonly autoStart?: boolean;
  /** Run the 30-day boot seed. Default true. */
  readonly seed?: boolean;
  /** Keep the seeded frame stream in `seed.frames` (idempotency test). */
  readonly captureSeedFrames?: boolean;
  readonly speed?: number;
  readonly chaos?: Partial<ChaosSettings>;
  readonly logger?: Logger;
  /** Built SPA to serve; default apps/web/dist when it exists. null disables. */
  readonly webDist?: string | null;
  /** Config path -> src tag (loadConfig().sources), returned by GET /asset. */
  readonly sources?: ReadonlyMap<string, SrcTag>;
}

/** PD block of tick / snapshot / GET /state [revised 28 Nov, P6 decision 2]. */
export interface PdJson {
  rho: number | null;
  baselinePc: number | null;
  /** rho * baseline = mean of the per-minute max pC over the trailing ratio window (1 h). */
  mean1hPc: number | null;
  confirmedByH2: boolean;
}

export interface AgeingJson {
  v: number | null;
  lol_h: number;
  lolPct: number;
  dp: number;
  /** Life consumed over the last 24 h (h) [revised 28 Nov, P6 decision 1]; null without history. */
  eq24h_h: number | null;
}

export interface ForecastJson {
  to110Min: number | null;
  to120Min: number | null;
  to140Min: number | null;
}

export interface TickPayload {
  simTs: number;
  speed: number;
  paused: boolean;
  latest: Record<string, number> | null;
  span: { hs_fo: { min: number; max: number } | null; load: { min: number; max: number } | null };
  model: { hotspot_c: number; top_oil_c: number; residual_k: number | null } | null;
  ageing: AgeingJson | null;
  forecast: ForecastJson | null;
  pd: PdJson;
  hiLite: { hi: number | null; band: string | null; restricted: boolean } | null;
}

export interface TwinServer {
  readonly app: express.Express;
  readonly db: Db;
  readonly store: Store;
  readonly sim: Simulator;
  readonly core: TwinCore;
  readonly ingest: Ingest;
  readonly sse: SseHub;
  readonly t0Ms: number;
  readonly seed: SeedInfo;
  readonly log: Logger;
  readonly loop: TickLoop | null;
  tick(): void;
  commit(): boolean;
  stats(): IngestStats;
  /** GET /state and the SSE `snapshot` (one builder, same shape). */
  state(): StateJson;
  readonly sources: Readonly<Record<string, SrcTag>>;
  hi(): HealthIndex;
  /** Write + publish one alarm transition made outside the tick (operator ack). */
  recordAlarmEvent(ev: AlarmEvent): void;
  publish(event: string, payload: unknown): void;
  readonly bootWallMs: number;
  readonly nowWall: () => number;
  listen(port: number, host?: string): Promise<http.Server>;
  close(): void;
}

export function floorToMinute(ms: number): number {
  return Math.floor(ms / MS_PER_MIN) * MS_PER_MIN;
}

export function alarmJson(i: AlarmInstance) {
  return {
    id: i.id,
    ruleId: i.ruleId,
    state: i.state,
    severity: i.severity,
    raisedAt: i.raisedAt,
    ackedAt: i.ackedAt,
    ackedBy: i.ackedBy,
    clearedAt: i.clearedAt,
    peakValue: i.peakValue,
    lastValue: i.lastValue,
    count: i.count,
    retrospective: i.retrospective,
    explanation: i.explanation,
  };
}

function hiJson(tsMs: number, h: HealthIndex) {
  return {
    ts: tsMs,
    hi: h.hi,
    hiRaw: h.hiRaw,
    band: h.band,
    capped: h.capped,
    restricted: h.restricted,
    factors: h.factors,
    principalFinding: h.principalFinding,
    findings: h.findings,
  };
}

export interface StateJson {
  simTs: number;
  speed: number;
  paused: boolean;
  latest: Record<string, number> | null;
  model: { hotspot_c: number; top_oil_c: number; residual_k: number | null } | null;
  ageing: AgeingJson;
  forecast: ForecastJson | null;
  pd: PdJson;
  hi: ReturnType<typeof hiJson>;
  activeAlarms: ReturnType<typeof alarmJson>[];
  lastDga: DgaJson | null;
  scenarios: unknown[];
  stats: IngestStats & { persistOk: boolean };
}

export function createServer(opts: ServerOptions): TwinServer {
  const cfg = opts.config;
  const log = opts.logger ?? pino({ level: 'silent' });
  const nowWall = opts.nowWall ?? (() => Date.now());
  const bootWallMs = nowWall();
  const t0Ms = floorToMinute(opts.t0Ms);
  const doSeed = opts.seed ?? true;
  const firstFromH = cfg.seed.tiers[0]?.fromH ?? 0;
  const simStart = doSeed ? t0Ms + firstFromH * MS_PER_HOUR : t0Ms;
  const bucketMs = cfg.seed.rollupBucketMin * MS_PER_MIN;

  const db = openDb(opts.dbPath ?? ':memory:');
  const store = new Store(db, bucketMs);
  db.prepare('INSERT INTO assets (id, name, config_json) VALUES (?, ?, ?)').run(
    ASSET_ID,
    ASSET_ID,
    JSON.stringify(cfg),
  );

  let tap: ((f: Frame) => void) | null = null;
  // eslint-disable-next-line prefer-const
  let ingest: Ingest;
  const sim = new Simulator({
    cfg,
    t0Ms: simStart,
    speed: doSeed ? undefined : opts.speed,
    deliver: (f) => ingest.receive(f),
    tap: (f) => tap?.(f),
    chaos: opts.chaos,
  });
  const core = new TwinCore(cfg, { speed: sim.clock.speed });

  // Per-tick aggregation of applied frames (tick payload: last + min/max over substeps).
  let tickEdge: { ch: Record<string, number>; out: EdgeApplied }[] = [];
  let tickDga: DgaJson[] = [];
  let lastDga: { frame: DgaFrame; arrival: Arrival; out: DgaApplied } | null = null;
  let live = false;
  ingest = new Ingest({
    cfg,
    store,
    core,
    simNow: () => sim.clock.nowMs,
    nowWall,
    onApplied: ({ frame, out, arrival }) => {
      if (out === null) return;
      if (frame.kind === 'dga') lastDga = { frame, arrival, out: out as DgaApplied };
      if (!live) return;
      if (frame.kind === 'edge') tickEdge.push({ ch: { ...frame.ch }, out: out as EdgeApplied });
      else tickDga.push(dgaLiveJson(frame, arrival, out as DgaApplied));
    },
  });
  const sse = new SseHub(cfg.buffers.sseRing, bootWallMs);

  let eventCursor = 0;
  const flushAlarmEvents = (): AlarmEvent[] => {
    const evs = core.events.slice(eventCursor);
    eventCursor = core.events.length;
    for (const ev of evs) ingest.enqueue(() => store.writeAlarmEvent(ASSET_ID, ev));
    return evs;
  };

  let lastHi: HealthIndex | null = null;
  let lastPersisted: { band: string | null; restricted: boolean } | null = null;
  const snapshotHealth = (tsMs: number, h?: HealthIndex): HealthIndex => {
    const hi = h ?? core.healthIndex(tsMs);
    lastPersisted = { band: hi.band, restricted: hi.restricted };
    if (hi.hi !== null && hi.band !== null) {
      const row = {
        asset_id: ASSET_ID,
        ts: tsMs,
        hi: hi.hi,
        band: hi.band,
        restricted: hi.restricted ? 1 : 0,
        principal_json: JSON.stringify(hi.principalFinding),
        factors_json: JSON.stringify(hi.factors),
        findings_json: JSON.stringify(hi.findings),
      };
      ingest.enqueue(() => store.insertHealth(row));
    }
    return hi;
  };

  let seedInfo: SeedInfo = {
    seedMs: 0,
    edgeFrames: 0,
    dgaFrames: 0,
    watermark: { 'edge-1': 0, 'dga-1': 0 },
    budgetNote: null,
    activeAtT0: [],
  };
  if (doSeed) {
    seedInfo = runSeed({
      cfg,
      t0Ms,
      sim,
      core,
      ingest,
      store,
      setTap: (fn) => {
        tap = fn;
      },
      snapshotHealth: (ts) => void snapshotHealth(ts),
      flushAlarmEvents,
      capture: opts.captureSeedFrames === true,
      now: () => performance.now(),
    });
    log.info(
      { seed_ms: Math.round(seedInfo.seedMs), edgeFrames: seedInfo.edgeFrames },
      'seed complete',
    );
    if (seedInfo.budgetNote !== null) log.warn({ reason: seedInfo.budgetNote }, 'seed budget');
    if (seedInfo.activeAtT0.length > 0)
      log.warn({ active: seedInfo.activeAtT0 }, 'seeded alarms still ACTIVE at t0');
    if (opts.speed !== undefined) {
      sim.clock.setSpeed(opts.speed);
      core.setSpeed(opts.speed);
    }
  }
  live = true;
  // HI grid continues from the seed's grid (t0 is on it: seedStart + 30 d).
  const hiEveryMs = cfg.seed.healthSnapshotEveryMin * MS_PER_MIN;
  let nextHiMs = Math.floor(sim.clock.nowMs / hiEveryMs) * hiEveryMs + hiEveryMs;
  if (doSeed) nextHiMs = t0Ms + hiEveryMs;
  let scenarioCursor = sim.scenarios.events.length;
  let forecast: LimitForecast[] | null = null;
  let forecastAt = -Infinity;
  let forecastLoad = NaN;

  const forecastJson = () => {
    if (forecast === null) return null;
    const lim = cfg.forecast.limitsC;
    const m = (c: number) => forecast?.find((f) => f.limitC === c)?.minutes ?? null;
    return { to110Min: m(lim.warning), to120Min: m(lim.alarm), to140Min: m(lim.critical) };
  };

  // eq24h_h [P6 decision 1]: lol_h now - lol_h 24 h before the latest 15-min grid point. Only
  // the reference lookup is cached (refreshed when the grid point moves); the subtraction is live.
  const lolRefRaw = db.prepare(
    'SELECT lol_h FROM telemetry WHERE asset_id = ? AND ts <= ? AND lol_h IS NOT NULL ORDER BY ts DESC LIMIT 1',
  );
  const lolRefRollup = db.prepare(
    'SELECT lol_h_end FROM telemetry_15m WHERE asset_id = ? AND bucket_ts + ? <= ? AND lol_h_end IS NOT NULL ORDER BY bucket_ts DESC LIMIT 1',
  );
  let lolRef: { gridMs: number; lolH: number } | null = null;
  const eq24hH = (nowMs: number, lolNowH: number): number | null => {
    const gridMs = Math.floor(nowMs / bucketMs) * bucketMs;
    if (lolRef === null || lolRef.gridMs !== gridMs) {
      const target = gridMs - 24 * MS_PER_HOUR;
      const raw = lolRefRaw.get(ASSET_ID, target) as { lol_h: number } | undefined;
      const roll =
        raw === undefined
          ? (lolRefRollup.get(ASSET_ID, bucketMs, target) as { lol_h_end: number } | undefined)
          : undefined;
      const ref = raw?.lol_h ?? roll?.lol_h_end ?? null;
      // Cache only a found reference, so an early empty DB is retried on the next call.
      lolRef = ref === null ? null : { gridMs, lolH: ref };
    }
    return lolRef === null ? null : lolNowH - lolRef.lolH;
  };

  const ageingJson = (nowMs: number, v: number | null, lolH: number): AgeingJson => ({
    v,
    lol_h: lolH,
    lolPct: lolPct(lolH, cfg.ageing),
    dp: dpIllustrative(lolH, cfg.ageing),
    eq24h_h: eq24hH(nowMs, lolH),
  });

  const pdJson = (): PdJson => {
    const rho = core.lastRho;
    const base = core.pdBaselinePc;
    return {
      rho,
      baselinePc: base,
      mean1hPc: rho === null || base === null ? null : rho * base,
      confirmedByH2: pdConfirmedByH2(rho, core.lastDgaApplied?.rates.h2 ?? null, cfg),
    };
  };

  const buildState = (hi: HealthIndex): StateJson => {
    const e = core.lastEdgeApplied;
    const now = sim.clock.nowMs;
    return {
      simTs: now,
      speed: sim.clock.speed,
      paused: sim.clock.paused,
      latest: core.lastEdge === null ? null : { ...core.lastEdge.ch },
      model:
        e === null
          ? null
          : { hotspot_c: e.model.hotSpotC, top_oil_c: e.model.topOilC, residual_k: e.residualK },
      ageing: ageingJson(now, e?.ageingV ?? null, core.lolH),
      forecast: forecastJson(),
      pd: pdJson(),
      hi: hiJson(now, hi),
      activeAlarms: core.alarms.instances().map(alarmJson),
      lastDga: lastDga === null ? null : dgaLiveJson(lastDga.frame, lastDga.arrival, lastDga.out),
      scenarios: sim.scenarios.active(now),
      stats: { ...ingest.stats, persistOk: ingest.persistOk },
    };
  };

  const tick = (): void => {
    tickEdge = [];
    tickDga = [];
    sim.tick();
    ingest.flushReorderBuffers();
    const now = sim.clock.nowMs;
    if (!sim.clock.paused) core.checkStale(now);
    const evs = flushAlarmEvents();
    for (const inst of core.alarms.instances())
      ingest.enqueue(() => store.upsertAlarm(ASSET_ID, inst));

    // Scenario start/end events (scheduled ends happen inside the substeps).
    const scen = sim.scenarios.events.slice(scenarioCursor);
    scenarioCursor = sim.scenarios.events.length;
    for (const e of scen)
      if (e.kind === 'end') ingest.enqueue(() => store.endScenario(e.id, e.tsMs));

    // Health: hiLite every tick; snapshot on the grid or on a band / restricted change.
    const hi = core.healthIndex(now);
    lastHi = hi;
    let healthEvent: ReturnType<typeof hiJson> | null = null;
    const changed =
      lastPersisted === null ||
      lastPersisted.band !== hi.band ||
      lastPersisted.restricted !== hi.restricted;
    if (now >= nextHiMs || changed) {
      snapshotHealth(now, hi);
      healthEvent = hiJson(now, hi);
      while (nextHiMs <= now) nextHiMs += hiEveryMs;
    }

    // Forecast: every recomputeEveryMin sim-min, or on a load change > loadChangeTriggerPu.
    const lastCh = core.lastEdge?.ch;
    if (
      lastCh !== undefined &&
      (now - forecastAt >= cfg.forecast.recomputeEveryMin * MS_PER_MIN ||
        Math.abs(lastCh.load_pu - forecastLoad) > cfg.forecast.loadChangeTriggerPu)
    ) {
      forecast = core.forecast();
      forecastAt = now;
      forecastLoad = lastCh.load_pu;
    }

    if (!ingest.commit()) log.error('tick commit failed; retrying next tick');

    for (const ev of evs) sse.publish('alarm', alarmJson(ev.instance));
    for (const d of tickDga) sse.publish('dga', d);
    for (const e of scen) sse.publish('scenario', e);
    if (healthEvent !== null) sse.publish('health', healthEvent);
    sse.publish('tick', tickPayload(hi));
  };

  const tickPayload = (hi: HealthIndex): TickPayload => {
    const last = core.lastEdgeApplied;
    const span = (vals: number[]) =>
      vals.length === 0 ? null : { min: Math.min(...vals), max: Math.max(...vals) };
    const frames = tickEdge;
    const lastFrame = core.lastEdge;
    const num = (k: string) => frames.map((f) => f.ch[k] as number);
    return {
      simTs: sim.clock.nowMs,
      speed: sim.clock.speed,
      paused: sim.clock.paused,
      latest: lastFrame === null ? null : { ...lastFrame.ch },
      span: {
        hs_fo: span(num('hotspot_fo_c')),
        load: span(num('load_pu')),
      },
      model:
        last === null
          ? null
          : {
              hotspot_c: last.model.hotSpotC,
              top_oil_c: last.model.topOilC,
              residual_k: last.residualK,
            },
      ageing: last === null ? null : ageingJson(sim.clock.nowMs, last.ageingV, last.lolH),
      forecast: forecastJson(),
      pd: pdJson(),
      hiLite: { hi: hi.hi, band: hi.band, restricted: hi.restricted },
    };
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());

  let httpServer: http.Server | null = null;
  const loop =
    opts.autoStart === false ? null : new TickLoop(() => server.tick(), { periodMs: TICK_MS });
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const server: TwinServer = {
    app,
    db,
    store,
    sim,
    core,
    ingest,
    sse,
    t0Ms,
    seed: seedInfo,
    log,
    loop,
    bootWallMs,
    nowWall,
    tick,
    commit: () => ingest.commit(),
    stats: () => ({ ...ingest.stats }),
    hi: () => lastHi ?? core.healthIndex(sim.clock.nowMs),
    state: () => buildState(lastHi ?? core.healthIndex(sim.clock.nowMs)),
    sources: Object.fromEntries(opts.sources ?? []),
    recordAlarmEvent: (ev) => {
      store.transaction(() => store.writeAlarmEvent(ASSET_ID, ev));
      sse.publish('alarm', alarmJson(ev.instance));
    },
    publish: (event, payload) => {
      sse.publish(event, payload);
    },
    listen: (port, host) =>
      new Promise((resolve) => {
        const s = http.createServer(app);
        httpServer = s;
        s.listen(port, host ?? '127.0.0.1', () => resolve(s));
      }),
    close: () => {
      loop?.stop();
      if (heartbeat !== null) clearInterval(heartbeat);
      sse.closeAll();
      httpServer?.closeAllConnections();
      httpServer?.close();
      if (db.open) db.close();
    },
  };

  app.use('/api/v1', apiRouter(server));
  // Anything else under /api (incl. /api and /api/) is an API miss: JSON 404, never the SPA.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'no such route' } });
  });
  const dist =
    opts.webDist === undefined ? path.resolve(import.meta.dirname, '../../web/dist') : opts.webDist;
  if (dist !== null && existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist));
    // [revised 29 Nov, P8 k] ^(?!\/api(\/|$)): /api and /api/ no longer fall back to the SPA.
    app.get(/^(?!\/api(\/|$)).*/, (_req, res) => {
      res.sendFile(path.join(dist, 'index.html'));
    });
  }

  if (loop !== null) {
    loop.start();
    heartbeat = setInterval(() => sse.heartbeat(), cfg.buffers.heartbeatS * MS_PER_SEC);
    heartbeat.unref();
  }
  return server;
}
