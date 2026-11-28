/**
 * SQLite storage (architecture §6.3 [revised 28 Nov]). better-sqlite3 is synchronous: no awaits;
 * `info.changes` after `ON CONFLICT DO NOTHING` tells whether the raw insert happened.
 *
 * The file is deleted (+ -wal / -shm) and rebuilt at every boot (§2.2 "rebuilt deterministically").
 */
import { rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { AlarmEvent, AlarmInstance } from '@twin/domain';
import {
  bucketOf,
  mergeRollup,
  ROLLUP_COLUMNS,
  type RollupRow,
  type TelemetryRow,
} from './rollup.js';

export type Db = Database.Database;

export const DDL = `
PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;

CREATE TABLE assets (id TEXT PRIMARY KEY, name TEXT NOT NULL, config_json TEXT NOT NULL);

CREATE TABLE telemetry (
  asset_id TEXT NOT NULL, ts INTEGER NOT NULL,
  device_id TEXT NOT NULL, seq INTEGER NOT NULL,
  ambient_c REAL, load_pu REAL, top_oil_c REAL, hotspot_fo_c REAL, fan_cmd INTEGER,
  pd_max_pc REAL, pd_rate_pps REAL,
  hotspot_model_c REAL, top_oil_model_c REAL, residual_k REAL,
  ageing_v REAL, lol_h REAL,
  quality INTEGER NOT NULL DEFAULT 0,
  arrival TEXT NOT NULL DEFAULT 'in_order',
  ingested_wall INTEGER NOT NULL,
  PRIMARY KEY (asset_id, ts)
) WITHOUT ROWID;
CREATE UNIQUE INDEX ux_telemetry_seq ON telemetry(device_id, seq);

CREATE TABLE telemetry_15m (
  asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, n INTEGER NOT NULL,
  n_model INTEGER NOT NULL,
  load_avg REAL, load_max REAL, ambient_avg REAL,
  top_oil_avg REAL, top_oil_max REAL,
  hs_fo_avg REAL, hs_fo_min REAL, hs_fo_max REAL,
  hs_model_avg REAL, hs_model_max REAL, residual_max REAL,
  pd_max REAL, pd_rate_avg REAL, ageing_v_avg REAL, lol_h_end REAL,
  PRIMARY KEY (asset_id, bucket_ts)
) WITHOUT ROWID;

CREATE TABLE dga_samples (
  asset_id TEXT NOT NULL, ts INTEGER NOT NULL, device_id TEXT NOT NULL, seq INTEGER NOT NULL,
  h2 REAL, ch4 REAL, c2h6 REAL, c2h4 REAL, c2h2 REAL, co REAL, co2 REAL,
  tdcg REAL, status INTEGER, gated INTEGER NOT NULL,
  duval_zone TEXT, duval_cum_json TEXT, duval_inc_json TEXT, co2_co REAL,
  rates_json TEXT, arrival TEXT NOT NULL DEFAULT 'in_order',
  PRIMARY KEY (asset_id, ts)
) WITHOUT ROWID;
CREATE UNIQUE INDEX ux_dga_seq ON dga_samples(device_id, seq);

CREATE TABLE health_snapshots (
  asset_id TEXT NOT NULL, ts INTEGER NOT NULL,
  hi REAL NOT NULL, band TEXT NOT NULL, restricted INTEGER NOT NULL,
  principal_json TEXT NOT NULL, factors_json TEXT NOT NULL, findings_json TEXT NOT NULL,
  PRIMARY KEY (asset_id, ts)
) WITHOUT ROWID;

CREATE TABLE alarms (
  id INTEGER PRIMARY KEY, asset_id TEXT NOT NULL, rule_id TEXT NOT NULL,
  state TEXT NOT NULL,
  severity TEXT NOT NULL, raised_at INTEGER NOT NULL, acked_at INTEGER, acked_by TEXT,
  cleared_at INTEGER, peak_value REAL, last_value REAL, count INTEGER NOT NULL DEFAULT 1,
  retrospective INTEGER NOT NULL DEFAULT 0, explanation_json TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_alarm_open ON alarms(asset_id, rule_id) WHERE state <> 'NORMAL';
CREATE INDEX ix_alarm_time ON alarms(asset_id, raised_at);

CREATE TABLE alarm_events (
  id INTEGER PRIMARY KEY, alarm_id INTEGER NOT NULL REFERENCES alarms(id),
  ts INTEGER NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
  severity TEXT NOT NULL, value REAL, actor TEXT NOT NULL
);
CREATE INDEX ix_alarm_events_ts ON alarm_events(ts);

CREATE TABLE ingest_watermark (device_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);

CREATE TABLE scenario_events (
  id INTEGER PRIMARY KEY, asset_id TEXT NOT NULL, type TEXT NOT NULL,
  ts_start INTEGER NOT NULL, ts_end INTEGER, params_json TEXT NOT NULL, source TEXT NOT NULL
);

CREATE TABLE control_actions (
  id INTEGER PRIMARY KEY, asset_id TEXT NOT NULL, ts INTEGER NOT NULL,
  type TEXT NOT NULL, params_json TEXT, issued_by TEXT NOT NULL
);
`;

export function openDb(path: string): Db {
  if (path !== ':memory:') {
    for (const p of [path, `${path}-wal`, `${path}-shm`]) rmSync(p, { force: true });
  }
  const db = new Database(path);
  db.exec(DDL);
  return db;
}

export interface DgaRow {
  asset_id: string;
  ts: number;
  device_id: string;
  seq: number;
  h2: number;
  ch4: number;
  c2h6: number;
  c2h4: number;
  c2h2: number;
  co: number;
  co2: number;
  tdcg: number | null;
  status: number | null;
  gated: number;
  duval_zone: string | null;
  duval_cum_json: string | null;
  duval_inc_json: string | null;
  co2_co: number | null;
  rates_json: string | null;
  arrival: 'in_order' | 'buffered' | 'late';
}

export interface HealthRow {
  asset_id: string;
  ts: number;
  hi: number;
  band: string;
  restricted: number;
  principal_json: string;
  factors_json: string;
  findings_json: string;
}

const TELEMETRY_COLS = [
  'asset_id',
  'ts',
  'device_id',
  'seq',
  'ambient_c',
  'load_pu',
  'top_oil_c',
  'hotspot_fo_c',
  'fan_cmd',
  'pd_max_pc',
  'pd_rate_pps',
  'hotspot_model_c',
  'top_oil_model_c',
  'residual_k',
  'ageing_v',
  'lol_h',
  'quality',
  'arrival',
  'ingested_wall',
] as const;
const DGA_COLS = [
  'asset_id',
  'ts',
  'device_id',
  'seq',
  'h2',
  'ch4',
  'c2h6',
  'c2h4',
  'c2h2',
  'co',
  'co2',
  'tdcg',
  'status',
  'gated',
  'duval_zone',
  'duval_cum_json',
  'duval_inc_json',
  'co2_co',
  'rates_json',
  'arrival',
] as const;

const named = (cols: readonly string[]): string => cols.map((c) => `@${c}`).join(', ');

/** Prepared statements + the write helpers ingest and the tick use. */
export class Store {
  readonly db: Db;
  readonly bucketMs: number;
  /** Seed mode: rollups go to this accumulator instead of the per-frame DB merge. */
  rollupSink: { add(row: TelemetryRow): void } | null = null;
  /** Seed rollup-only tier: no raw telemetry rows; treated as new (no conflict possible). */
  rawEnabled = true;

  readonly #insTelemetry: Database.Statement;
  readonly #getRollup: Database.Statement;
  readonly #putRollup: Database.Statement;
  readonly #insDga: Database.Statement;
  readonly #insHealth: Database.Statement;
  readonly #upsertAlarm: Database.Statement;
  readonly #insAlarmEvent: Database.Statement;
  readonly #putWatermark: Database.Statement;
  readonly #insScenario: Database.Statement;
  readonly #updScenarioEnd: Database.Statement;
  readonly #insAction: Database.Statement;

  constructor(db: Db, bucketMs: number) {
    this.db = db;
    this.bucketMs = bucketMs;
    this.#insTelemetry = db.prepare(
      `INSERT INTO telemetry (${TELEMETRY_COLS.join(', ')}) VALUES (${named(TELEMETRY_COLS)}) ON CONFLICT DO NOTHING`,
    );
    this.#getRollup = db.prepare(
      'SELECT * FROM telemetry_15m WHERE asset_id = ? AND bucket_ts = ?',
    );
    this.#putRollup = db.prepare(
      `INSERT OR REPLACE INTO telemetry_15m (${ROLLUP_COLUMNS.join(', ')}) VALUES (${named(ROLLUP_COLUMNS)})`,
    );
    this.#insDga = db.prepare(
      `INSERT INTO dga_samples (${DGA_COLS.join(', ')}) VALUES (${named(DGA_COLS)}) ON CONFLICT DO NOTHING`,
    );
    this.#insHealth = db.prepare(
      `INSERT OR REPLACE INTO health_snapshots (asset_id, ts, hi, band, restricted, principal_json, factors_json, findings_json)
       VALUES (@asset_id, @ts, @hi, @band, @restricted, @principal_json, @factors_json, @findings_json)`,
    );
    this.#upsertAlarm = db.prepare(
      `INSERT INTO alarms (id, asset_id, rule_id, state, severity, raised_at, acked_at, acked_by, cleared_at,
         peak_value, last_value, count, retrospective, explanation_json)
       VALUES (@id, @asset_id, @rule_id, @state, @severity, @raised_at, @acked_at, @acked_by, @cleared_at,
         @peak_value, @last_value, @count, @retrospective, @explanation_json)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, severity = excluded.severity,
         acked_at = excluded.acked_at, acked_by = excluded.acked_by, cleared_at = excluded.cleared_at,
         peak_value = excluded.peak_value, last_value = excluded.last_value, count = excluded.count,
         retrospective = excluded.retrospective, explanation_json = excluded.explanation_json`,
    );
    this.#insAlarmEvent = db.prepare(
      `INSERT INTO alarm_events (alarm_id, ts, from_state, to_state, severity, value, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#putWatermark = db.prepare(
      'INSERT OR REPLACE INTO ingest_watermark (device_id, seq) VALUES (?, ?)',
    );
    this.#insScenario = db.prepare(
      `INSERT OR REPLACE INTO scenario_events (id, asset_id, type, ts_start, ts_end, params_json, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#updScenarioEnd = db.prepare('UPDATE scenario_events SET ts_end = ? WHERE id = ?');
    this.#insAction = db.prepare(
      'INSERT INTO control_actions (id, asset_id, ts, type, params_json, issued_by) VALUES (?, ?, ?, ?, ?, ?)',
    );
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * §6.3 write path: INSERT … ON CONFLICT DO NOTHING; merge the rollup only when changes === 1.
   * Returns true when the row was new.
   */
  insertTelemetry(row: TelemetryRow): boolean {
    if (this.rawEnabled) {
      const info = this.#insTelemetry.run(row);
      if (info.changes !== 1) return false;
    }
    if (this.rollupSink !== null) this.rollupSink.add(row);
    else this.mergeRollup(row);
    return true;
  }

  mergeRollup(row: TelemetryRow): void {
    const prev = (this.#getRollup.get(row.asset_id, bucketOf(row.ts, this.bucketMs)) ??
      null) as RollupRow | null;
    this.#putRollup.run(mergeRollup(prev, row, this.bucketMs));
  }

  putRollup(r: RollupRow): void {
    this.#putRollup.run(r);
  }

  insertDga(row: DgaRow): boolean {
    return this.#insDga.run(row).changes === 1;
  }

  insertHealth(row: HealthRow): void {
    this.#insHealth.run(row);
  }

  upsertAlarm(assetId: string, inst: AlarmInstance): void {
    this.#upsertAlarm.run({
      id: inst.id,
      asset_id: assetId,
      rule_id: inst.ruleId,
      state: inst.state,
      severity: inst.severity,
      raised_at: inst.raisedAt,
      acked_at: inst.ackedAt,
      acked_by: inst.ackedBy,
      cleared_at: inst.clearedAt,
      peak_value: finiteOrNull(inst.peakValue),
      last_value: finiteOrNull(inst.lastValue),
      count: inst.count,
      retrospective: inst.retrospective ? 1 : 0,
      explanation_json: JSON.stringify(inst.explanation),
    });
  }

  /** alarms row (upsert from the event's instance snapshot) + the alarm_events audit row. */
  writeAlarmEvent(assetId: string, ev: AlarmEvent): void {
    this.upsertAlarm(assetId, ev.instance);
    this.#insAlarmEvent.run(
      ev.alarmId,
      ev.tsMs,
      ev.fromState,
      ev.toState,
      ev.severity,
      finiteOrNull(ev.value),
      ev.actor,
    );
  }

  putWatermark(deviceId: string, seq: number): void {
    this.#putWatermark.run(deviceId, seq);
  }

  putScenario(
    assetId: string,
    r: {
      id: number;
      type: string;
      tsStart: number;
      tsEnd: number | null;
      params: unknown;
      source: string;
    },
  ): void {
    this.#insScenario.run(
      r.id,
      assetId,
      r.type,
      r.tsStart,
      r.tsEnd,
      JSON.stringify(r.params),
      r.source,
    );
  }

  endScenario(id: number, tsEnd: number): void {
    this.#updScenarioEnd.run(tsEnd, id);
  }

  insertAction(
    assetId: string,
    a: { id: number; tsMs: number; type: string; params: unknown; issuedBy: string },
  ): void {
    this.#insAction.run(a.id, assetId, a.tsMs, a.type, JSON.stringify(a.params), a.issuedBy);
  }
}

function finiteOrNull(v: number | null): number | null {
  return v !== null && Number.isFinite(v) ? v : null;
}
