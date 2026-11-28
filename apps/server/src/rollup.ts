/**
 * 15-min rollup merge (architecture §6.3 write path [revised 28 Nov]).
 *
 *   avg' = (avg·n + x)/(n + 1), min/max, n + 1          measured columns (every stored row)
 *   model columns (hs_model_*, residual_max, ageing_v_avg, lol_h_end) over n_model, NULLs skipped
 *
 * One pure function serves the live path (per frame, only when the raw insert changed a row)
 * and the seed (in memory, RollupAccumulator, written once per bucket). lol_h_end is the max of
 * lol_h, which equals the value at the latest ts because loss of life never decreases, and keeps
 * the merge order-independent.
 */

export interface TelemetryRow {
  readonly asset_id: string;
  readonly ts: number;
  readonly device_id: string;
  readonly seq: number;
  readonly ambient_c: number;
  readonly load_pu: number;
  readonly top_oil_c: number;
  readonly hotspot_fo_c: number;
  readonly fan_cmd: number;
  readonly pd_max_pc: number;
  readonly pd_rate_pps: number;
  readonly hotspot_model_c: number | null;
  readonly top_oil_model_c: number | null;
  readonly residual_k: number | null;
  readonly ageing_v: number | null;
  readonly lol_h: number | null;
  readonly quality: number;
  readonly arrival: 'in_order' | 'buffered' | 'late';
  readonly ingested_wall: number;
}

export interface RollupRow {
  asset_id: string;
  bucket_ts: number;
  n: number;
  n_model: number;
  load_avg: number;
  load_max: number;
  ambient_avg: number;
  top_oil_avg: number;
  top_oil_max: number;
  hs_fo_avg: number;
  hs_fo_min: number;
  hs_fo_max: number;
  hs_model_avg: number | null;
  hs_model_max: number | null;
  residual_max: number | null;
  pd_max: number;
  pd_rate_avg: number;
  ageing_v_avg: number | null;
  lol_h_end: number | null;
}

export const ROLLUP_COLUMNS: readonly (keyof RollupRow)[] = [
  'asset_id',
  'bucket_ts',
  'n',
  'n_model',
  'load_avg',
  'load_max',
  'ambient_avg',
  'top_oil_avg',
  'top_oil_max',
  'hs_fo_avg',
  'hs_fo_min',
  'hs_fo_max',
  'hs_model_avg',
  'hs_model_max',
  'residual_max',
  'pd_max',
  'pd_rate_avg',
  'ageing_v_avg',
  'lol_h_end',
];

export const bucketOf = (tsMs: number, bucketMs: number): number =>
  Math.floor(tsMs / bucketMs) * bucketMs;

const avg = (a: number, n: number, x: number): number => (a * n + x) / (n + 1);
const nmax = (a: number | null, x: number | null): number | null =>
  x === null ? a : a === null ? x : Math.max(a, x);
const navg = (a: number | null, n: number, x: number | null): number | null =>
  x === null ? a : a === null || n === 0 ? x : avg(a, n, x);

export function mergeRollup(
  prev: RollupRow | null,
  row: TelemetryRow,
  bucketMs: number,
): RollupRow {
  const bucket = bucketOf(row.ts, bucketMs);
  if (prev === null) {
    const hasModel = row.hotspot_model_c !== null;
    return {
      asset_id: row.asset_id,
      bucket_ts: bucket,
      n: 1,
      n_model: hasModel ? 1 : 0,
      load_avg: row.load_pu,
      load_max: row.load_pu,
      ambient_avg: row.ambient_c,
      top_oil_avg: row.top_oil_c,
      top_oil_max: row.top_oil_c,
      hs_fo_avg: row.hotspot_fo_c,
      hs_fo_min: row.hotspot_fo_c,
      hs_fo_max: row.hotspot_fo_c,
      hs_model_avg: row.hotspot_model_c,
      hs_model_max: row.hotspot_model_c,
      residual_max: row.residual_k,
      pd_max: row.pd_max_pc,
      pd_rate_avg: row.pd_rate_pps,
      ageing_v_avg: hasModel ? row.ageing_v : null,
      lol_h_end: row.lol_h,
    };
  }
  if (prev.bucket_ts !== bucket)
    throw new Error(`row ts ${row.ts} not in bucket ${prev.bucket_ts}`);
  const n = prev.n;
  const nm = prev.n_model;
  const hasModel = row.hotspot_model_c !== null;
  return {
    asset_id: prev.asset_id,
    bucket_ts: bucket,
    n: n + 1,
    n_model: nm + (hasModel ? 1 : 0),
    load_avg: avg(prev.load_avg, n, row.load_pu),
    load_max: Math.max(prev.load_max, row.load_pu),
    ambient_avg: avg(prev.ambient_avg, n, row.ambient_c),
    top_oil_avg: avg(prev.top_oil_avg, n, row.top_oil_c),
    top_oil_max: Math.max(prev.top_oil_max, row.top_oil_c),
    hs_fo_avg: avg(prev.hs_fo_avg, n, row.hotspot_fo_c),
    hs_fo_min: Math.min(prev.hs_fo_min, row.hotspot_fo_c),
    hs_fo_max: Math.max(prev.hs_fo_max, row.hotspot_fo_c),
    hs_model_avg: hasModel ? navg(prev.hs_model_avg, nm, row.hotspot_model_c) : prev.hs_model_avg,
    hs_model_max: nmax(prev.hs_model_max, row.hotspot_model_c),
    residual_max: nmax(prev.residual_max, row.residual_k),
    pd_max: Math.max(prev.pd_max, row.pd_max_pc),
    pd_rate_avg: avg(prev.pd_rate_avg, n, row.pd_rate_pps),
    ageing_v_avg: hasModel ? navg(prev.ageing_v_avg, nm, row.ageing_v) : prev.ageing_v_avg,
    lol_h_end: nmax(prev.lol_h_end, row.lol_h),
  };
}

/** Seed path: the same merge, in memory, one row per bucket. */
export class RollupAccumulator {
  readonly #bucketMs: number;
  readonly #rows = new Map<number, RollupRow>();

  constructor(bucketMs: number) {
    this.#bucketMs = bucketMs;
  }

  add(row: TelemetryRow): void {
    const b = bucketOf(row.ts, this.#bucketMs);
    this.#rows.set(b, mergeRollup(this.#rows.get(b) ?? null, row, this.#bucketMs));
  }

  get size(): number {
    return this.#rows.size;
  }

  rows(): RollupRow[] {
    return [...this.#rows.values()].sort((a, b) => a.bucket_ts - b.bucket_ts);
  }

  clear(): void {
    this.#rows.clear();
  }
}
