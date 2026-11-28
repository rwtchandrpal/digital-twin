/**
 * REST API `/api/v1` (architecture §6.4 [revised 28 Nov]) + the SSE route (§6.5).
 * Express 5: async errors propagate natively. Error shape { error: { code, message, details? } }.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { ASSET_ID, type AlarmInstance } from '@twin/domain';
import type { TwinServer } from './app.js';
import { alarmJson } from './app.js';
import { dgaRowJson, healthRowJson } from './payloads.js';
import { ScenarioError, SCENARIO_TYPES } from './sim/scenarios.js';

const MS_PER_SEC = 1000;
const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;

/** §6.4 bucket ladder (ms). */
export const BUCKETS_MS = [
  1 * MS_PER_SEC,
  5 * MS_PER_SEC,
  MS_PER_MIN,
  5 * MS_PER_MIN,
  15 * MS_PER_MIN,
  MS_PER_HOUR,
  4 * MS_PER_HOUR,
] as const;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT',
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Telemetry channel → raw column and rollup columns (null where the rollup has none). */
interface ChannelMap {
  readonly raw: string;
  readonly avg: string | null;
  readonly min: string | null;
  readonly max: string | null;
  /** Rollup average weighted by n_model instead of n. */
  readonly model?: boolean;
}
export const CHANNELS: Readonly<Record<string, ChannelMap>> = {
  ambient_c: { raw: 'ambient_c', avg: 'ambient_avg', min: null, max: null },
  load_pu: { raw: 'load_pu', avg: 'load_avg', min: null, max: 'load_max' },
  top_oil_c: { raw: 'top_oil_c', avg: 'top_oil_avg', min: null, max: 'top_oil_max' },
  hotspot_fo_c: { raw: 'hotspot_fo_c', avg: 'hs_fo_avg', min: 'hs_fo_min', max: 'hs_fo_max' },
  pd_max_pc: { raw: 'pd_max_pc', avg: null, min: null, max: 'pd_max' },
  pd_rate_pps: { raw: 'pd_rate_pps', avg: 'pd_rate_avg', min: null, max: null },
  hotspot_model_c: {
    raw: 'hotspot_model_c',
    avg: 'hs_model_avg',
    min: null,
    max: 'hs_model_max',
    model: true,
  },
  top_oil_model_c: { raw: 'top_oil_model_c', avg: null, min: null, max: null },
  residual_k: { raw: 'residual_k', avg: null, min: null, max: 'residual_max' },
  ageing_v: { raw: 'ageing_v', avg: 'ageing_v_avg', min: null, max: null, model: true },
  lol_h: { raw: 'lol_h', avg: null, min: null, max: 'lol_h_end' },
  // [revised 28 Nov, P7 decision 4] fan state for the playback schematic; no rollup column.
  fan_cmd: { raw: 'fan_cmd', avg: null, min: null, max: null },
};

/** Smallest ladder bucket ≥ range / maxPoints, forced ≥ 15 m before the raw horizon (§6.4). */
export function pickBucketMs(
  fromMs: number,
  toMs: number,
  maxPoints: number,
  rawHorizonMs: number,
  rollupMs: number,
): number {
  const target = (toMs - fromMs) / maxPoints;
  let b: number = BUCKETS_MS.find((x) => x >= target) ?? 4 * MS_PER_HOUR;
  if (fromMs < rawHorizonMs) b = Math.max(b, rollupMs);
  return b;
}

const num = z.coerce.number().finite();
const rangeQuery = z.object({ from: num, to: num });

function parse<T>(schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success) throw new HttpError(400, 'VALIDATION', 'invalid request', r.error.issues);
  return r.data;
}

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  critical: 4,
  alarm: 3,
  warning: 2,
  info: 1,
};

interface AlarmRow {
  id: number;
  rule_id: string;
  state: string;
  severity: string;
  raised_at: number;
  acked_at: number | null;
  acked_by: string | null;
  cleared_at: number | null;
  peak_value: number | null;
  last_value: number | null;
  count: number;
  retrospective: number;
  explanation_json: string;
}

const alarmRowJson = (r: AlarmRow) => ({
  id: r.id,
  ruleId: r.rule_id,
  state: r.state,
  severity: r.severity,
  raisedAt: r.raised_at,
  ackedAt: r.acked_at,
  ackedBy: r.acked_by,
  clearedAt: r.cleared_at,
  peakValue: r.peak_value,
  lastValue: r.last_value,
  count: r.count,
  retrospective: r.retrospective === 1,
  explanation: JSON.parse(r.explanation_json) as unknown,
});

const unacked = (state: string): boolean => state === 'ACTIVE_UNACK' || state === 'RTN_UNACK';

export function apiRouter(srv: TwinServer): express.Router {
  const r = express.Router();
  const cfg = srv.sim.cfg;
  const db = srv.db;
  const rollupMs = cfg.seed.rollupBucketMin * MS_PER_MIN;
  const rawTier = cfg.seed.tiers.find((t) => t.store !== 'rollup15m');
  const rawHorizonMs = srv.t0Ms + (rawTier?.fromH ?? 0) * MS_PER_HOUR;
  const simNow = () => srv.sim.clock.nowMs;

  r.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      simTs: simNow(),
      speed: srv.sim.clock.speed,
      seedMs: Math.round(srv.seed.seedMs),
      uptimeS: Math.round((srv.nowWall() - srv.bootWallMs) / MS_PER_SEC),
      persistOk: srv.ingest.persistOk,
      tickOverruns: srv.loop?.stats.overruns ?? 0,
    });
  });

  r.get('/asset', (_req, res) => {
    res.json({
      id: ASSET_ID,
      config: cfg,
      rules: cfg.alarms.rules,
      t0: srv.t0Ms,
      // [revised 28 Nov, P6 decision 4] config path → src tag, for the UI's `Check` tags.
      sources: srv.sources,
    });
  });

  r.get('/state', (_req, res) => {
    res.json(srv.state());
  });

  r.get('/stats/ingest', (_req, res) => {
    res.json(srv.stats());
  });

  r.get('/telemetry', (req, res) => {
    const q = parse(
      rangeQuery.extend({
        channels: z.string().optional(),
        maxPoints: num.int().positive().max(10_000).optional(),
      }),
      req.query,
    );
    if (!(q.to > q.from)) throw new HttpError(400, 'VALIDATION', 'need from < to');
    const names = (q.channels ?? Object.keys(CHANNELS).join(','))
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const n of names)
      if (CHANNELS[n] === undefined) throw new HttpError(400, 'VALIDATION', `unknown channel ${n}`);
    const bucketMs = pickBucketMs(q.from, q.to, q.maxPoints ?? 1500, rawHorizonMs, rollupMs);
    type Row = Record<string, number | null> & { t: number };
    let rows: Row[];
    if (bucketMs < rollupMs) {
      const sel = names
        .map((n) => {
          const c = (CHANNELS[n] as ChannelMap).raw;
          return `avg(${c}) AS "${n}.avg", min(${c}) AS "${n}.min", max(${c}) AS "${n}.max"`;
        })
        .join(', ');
      rows = db
        .prepare(
          `SELECT (ts / CAST(@b AS INTEGER)) * CAST(@b AS INTEGER) AS t, ${sel} FROM telemetry
           WHERE asset_id = @a AND ts >= @from AND ts < @to GROUP BY t ORDER BY t`,
        )
        .all({ b: bucketMs, a: ASSET_ID, from: q.from, to: q.to }) as Row[];
    } else {
      const sel = names
        .map((n) => {
          const c = CHANNELS[n] as ChannelMap;
          const w = c.model === true ? 'n_model' : 'n';
          const avg =
            c.avg === null
              ? 'NULL'
              : `sum(${c.avg} * ${w}) / NULLIF(sum(CASE WHEN ${c.avg} IS NULL THEN 0 ELSE ${w} END), 0)`;
          const min = c.min === null ? 'NULL' : `min(${c.min})`;
          const max = c.max === null ? 'NULL' : `max(${c.max})`;
          return `${avg} AS "${n}.avg", ${min} AS "${n}.min", ${max} AS "${n}.max"`;
        })
        .join(', ');
      rows = db
        .prepare(
          `SELECT (bucket_ts / CAST(@b AS INTEGER)) * CAST(@b AS INTEGER) AS t, ${sel} FROM telemetry_15m
           WHERE asset_id = @a AND bucket_ts >= @from AND bucket_ts < @to GROUP BY t ORDER BY t`,
        )
        .all({ b: bucketMs, a: ASSET_ID, from: q.from, to: q.to }) as Row[];
    }
    res.json({
      bucketMs,
      points: rows.map((row) => ({
        t: row.t,
        ch: Object.fromEntries(
          names.map((n) => [
            n,
            {
              avg: row[`${n}.avg`] ?? null,
              min: row[`${n}.min`] ?? null,
              max: row[`${n}.max`] ?? null,
            },
          ]),
        ),
      })),
    });
  });

  r.get('/dga', (req, res) => {
    const q = parse(rangeQuery, req.query);
    const rows = db
      .prepare('SELECT * FROM dga_samples WHERE asset_id = ? AND ts >= ? AND ts < ? ORDER BY ts')
      .all(ASSET_ID, q.from, q.to) as Record<string, unknown>[];
    res.json(rows.map((row) => dgaRowJson(row)));
  });

  r.get('/health-index', (req, res) => {
    const q = parse(rangeQuery, req.query);
    const rows = db
      .prepare(
        'SELECT * FROM health_snapshots WHERE asset_id = ? AND ts >= ? AND ts < ? ORDER BY ts',
      )
      .all(ASSET_ID, q.from, q.to) as Record<string, unknown>[];
    res.json(rows.map(healthRowJson));
  });

  r.get('/alarms', (req, res) => {
    const q = parse(
      z.object({
        state: z.enum(['active', 'all']).default('active'),
        from: num.optional(),
        to: num.optional(),
      }),
      req.query,
    );
    const where: string[] = ['asset_id = @a'];
    if (q.state === 'active') where.push("state <> 'NORMAL'");
    if (q.from !== undefined) where.push('raised_at >= @from');
    if (q.to !== undefined) where.push('raised_at < @to');
    const rows = db
      .prepare(`SELECT * FROM alarms WHERE ${where.join(' AND ')}`)
      .all({ a: ASSET_ID, from: q.from, to: q.to }) as AlarmRow[];
    rows.sort(
      (x, y) =>
        Number(unacked(y.state)) - Number(unacked(x.state)) ||
        (SEVERITY_RANK[y.severity] ?? 0) - (SEVERITY_RANK[x.severity] ?? 0) ||
        y.raised_at - x.raised_at,
    );
    res.json(rows.map(alarmRowJson));
  });

  r.post('/alarms/:id/ack', (req, res) => {
    const id = parse(z.coerce.number().int().positive(), req.params.id);
    const body = parse(
      z.object({ by: z.string().min(1).max(64).optional() }).default({}),
      req.body ?? {},
    );
    const result = srv.core.alarms.ack(id, body.by ?? 'operator', simNow());
    if (result.ok) {
      srv.recordAlarmEvent(result.event);
      res.json(alarmJson(result.event.instance as AlarmInstance));
      return;
    }
    if (result.code === 'NOT_FOUND') {
      const inDb = db.prepare('SELECT id FROM alarms WHERE id = ?').get(id);
      if (inDb === undefined) throw new HttpError(404, 'NOT_FOUND', `alarm ${id} not found`);
    }
    throw new HttpError(409, 'CONFLICT', `alarm ${id} is already acknowledged or not ackable`);
  });

  r.get('/events', (req, res) => {
    const q = parse(rangeQuery, req.query);
    const alarms = db
      .prepare(
        `SELECT e.id, e.ts, e.from_state, e.to_state, e.severity, e.value, e.actor, a.rule_id, a.id AS alarm_id
         FROM alarm_events e JOIN alarms a ON a.id = e.alarm_id WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts, e.id`,
      )
      .all(q.from, q.to);
    const scenarios = db
      .prepare(
        'SELECT * FROM scenario_events WHERE ts_start < ? AND (ts_end IS NULL OR ts_end >= ?) ORDER BY ts_start',
      )
      .all(q.to, q.from);
    const actions = db
      .prepare('SELECT * FROM control_actions WHERE ts >= ? AND ts < ? ORDER BY ts')
      .all(q.from, q.to);
    res.json({ alarms, scenarios, actions });
  });

  r.get('/playback/state', (req, res) => {
    const { at } = parse(z.object({ at: num }), req.query);
    let telemetry: { ts: number; ch: Record<string, unknown> } | null = null;
    let resolution: 'raw' | '15m' = 'raw';
    if (at >= rawHorizonMs) {
      const row = db
        .prepare('SELECT * FROM telemetry WHERE asset_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1')
        .get(ASSET_ID, at) as Record<string, number | null> | undefined;
      if (row !== undefined)
        telemetry = {
          ts: row.ts as number,
          ch: Object.fromEntries(
            Object.entries(CHANNELS).map(([n, c]) => {
              const v = row[c.raw] ?? null;
              return [n, { avg: v, min: v, max: v }];
            }),
          ),
        };
    }
    if (telemetry === null) {
      // Before the raw horizon: the last complete 15-min bucket ending at or before `at`.
      resolution = '15m';
      const row = db
        .prepare(
          'SELECT * FROM telemetry_15m WHERE asset_id = ? AND bucket_ts + ? <= ? ORDER BY bucket_ts DESC LIMIT 1',
        )
        .get(ASSET_ID, rollupMs, at) as Record<string, number | null> | undefined;
      if (row !== undefined)
        telemetry = {
          ts: row.bucket_ts as number,
          ch: Object.fromEntries(
            Object.entries(CHANNELS).map(([n, c]) => [
              n,
              {
                avg: c.avg === null ? null : (row[c.avg] ?? null),
                min: c.min === null ? null : (row[c.min] ?? null),
                max: c.max === null ? null : (row[c.max] ?? null),
              },
            ]),
          ),
        };
    }
    const hi = db
      .prepare(
        'SELECT * FROM health_snapshots WHERE asset_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1',
      )
      .get(ASSET_ID, at) as Record<string, unknown> | undefined;
    const dga = db
      .prepare('SELECT * FROM dga_samples WHERE asset_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1')
      .get(ASSET_ID, at) as Record<string, unknown> | undefined;
    // Active at `at`: the alarm's latest alarm_events row ≤ at, by (ts, id), is not NORMAL
    // [revised 28 Nov, P7 decision 15]. Retrospective flush events carry past sim timestamps,
    // so id order alone is not ts order.
    const alarms = db
      .prepare(
        `SELECT a.id, a.rule_id, a.raised_at, a.retrospective, e.to_state, e.severity, e.value
         FROM (SELECT alarm_id, to_state, severity, value,
                      ROW_NUMBER() OVER (PARTITION BY alarm_id ORDER BY ts DESC, id DESC) AS rn
               FROM alarm_events WHERE ts <= ?) e
         JOIN alarms a ON a.id = e.alarm_id
         WHERE e.rn = 1 AND e.to_state <> 'NORMAL' AND a.asset_id = ? ORDER BY a.id`,
      )
      .all(at, ASSET_ID) as {
      id: number;
      rule_id: string;
      raised_at: number;
      retrospective: number;
      to_state: string;
      severity: string;
      value: number | null;
    }[];
    res.json({
      at,
      resolution,
      telemetry,
      hi: hi === undefined ? null : healthRowJson(hi),
      dga: dga === undefined ? null : dgaRowJson(dga),
      // No explanation: alarms.explanation_json is the latest one and would leak values after `at`.
      alarms: alarms.map((a) => ({
        id: a.id,
        ruleId: a.rule_id,
        state: a.to_state,
        severity: a.severity,
        raisedAt: a.raised_at,
        retrospective: a.retrospective === 1,
        value: a.value,
      })),
    });
  });

  r.post('/sim/clock', (req, res) => {
    const body = parse(
      z.object({
        speed: z
          .number()
          .refine((s) => cfg.sim.clock.speeds.includes(s), 'unsupported speed')
          .optional(),
        paused: z.boolean().optional(),
      }),
      req.body,
    );
    if (body.speed !== undefined) {
      srv.sim.clock.setSpeed(body.speed);
      srv.core.setSpeed(body.speed);
    }
    if (body.paused !== undefined) srv.sim.clock.setPaused(body.paused);
    const out = { speed: srv.sim.clock.speed, paused: srv.sim.clock.paused, simTs: simNow() };
    srv.publish('clock', out);
    res.json(out);
  });

  r.post('/sim/scenarios', (req, res) => {
    const body = parse(
      z.object({
        type: z.enum(SCENARIO_TYPES),
        severity: z.number().finite().optional(),
        durationMin: z.number().positive().optional(),
      }),
      req.body,
    );
    const rec = srv.sim.injectScenario({ ...body, source: 'user' });
    srv.store.transaction(() => srv.store.putScenario(ASSET_ID, rec));
    srv.publish('scenario', { kind: 'scheduled', ...rec });
    res.status(201).json({ id: rec.id, scenario: rec });
  });

  r.delete('/sim/scenarios/:id', (req, res) => {
    const id = parse(z.coerce.number().int().positive(), req.params.id);
    const rec = srv.sim.clearScenario(id);
    if (rec.tsEnd !== null)
      srv.store.transaction(() => srv.store.endScenario(rec.id, rec.tsEnd as number));
    srv.publish('scenario', { kind: 'cleared', ...rec });
    res.json(rec);
  });

  // [revised 28 Nov, P7 decision 7] the drawer's state after a page reload.
  r.get('/sim/chaos', (_req, res) => {
    res.json({ settings: srv.sim.chaos.settings, outage: srv.sim.chaos.outage });
  });

  r.post('/sim/chaos', (req, res) => {
    const body = parse(
      z.object({
        enabled: z.boolean().optional(),
        dupRate: z.number().min(0).max(1).optional(),
        reorderRate: z.number().min(0).max(1).optional(),
        lateRate: z.number().min(0).max(1).optional(),
        outageMin: z.number().positive().optional(),
      }),
      req.body,
    );
    const { outageMin, ...patch } = body;
    srv.sim.configureChaos(patch);
    if (outageMin !== undefined) srv.sim.startOutage(outageMin);
    res.json({ settings: srv.sim.chaos.settings, outage: srv.sim.chaos.outage });
  });

  r.post('/control/actions', (req, res) => {
    const body = parse(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('FANS_FORCE_ON') }),
        z.object({ type: z.literal('DERATE'), targetPu: z.number().finite() }),
        z.object({ type: z.literal('CLEAR') }),
      ]),
      req.body,
    );
    const ev = srv.sim.applyControl(body);
    srv.store.transaction(() => srv.store.insertAction(ASSET_ID, ev));
    srv.publish('action', ev);
    res.status(201).json(ev);
  });

  r.get('/stream', (req, res) => {
    srv.sse.attach(req, res, () => srv.state());
  });

  r.use(() => {
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  });

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    void _next;
    if (err instanceof HttpError) {
      res
        .status(err.status)
        .json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    if (err instanceof ScenarioError) {
      const status = err.code === 'CONFLICT' ? 409 : err.code === 'NOT_FOUND' ? 404 : 400;
      res.status(status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof RangeError) {
      res.status(400).json({ error: { code: 'VALIDATION', message: err.message } });
      return;
    }
    srv.log.error({ err }, 'request failed');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'internal error' } });
  });
  return r;
}
