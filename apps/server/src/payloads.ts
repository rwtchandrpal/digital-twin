/**
 * JSON payload builders shared by REST and SSE (architecture §6.4/§6.5 [revised 28 Nov],
 * DECISIONS 28 Nov "P6 spec decisions" 3).
 *
 * DGA has ONE shape everywhere (GET /dga, /playback/state, SSE `dga`, `snapshot`/`GET /state`
 * `lastDga`): the REST field names plus `episode` and `duvalUngatedZone`. Live payloads are built
 * from the very row that ingest persists (`dgaRow`), so the two paths cannot drift.
 *   - `episode` is not persisted: null from the DB, the core's episode state live.
 *   - `duvalUngatedZone` from the DB is re-derived from the stored cumulative percentages
 *     (Duval is scale-invariant, so classifying the percentages = classifying the ppm).
 */
import { duvalClassify, type DgaFrame, type DuvalPoint, type EpisodeState } from '@twin/domain';
import type { DgaApplied } from './core/twinCore.js';
import { dgaRow, type Arrival } from './ingest.js';

const jsonOrNull = (v: unknown): unknown => (typeof v === 'string' ? JSON.parse(v) : null);

export interface DgaJson {
  ts: number;
  seq: number;
  ppm: {
    h2: number;
    ch4: number;
    c2h6: number;
    c2h4: number;
    c2h2: number;
    co: number;
    co2: number;
  };
  tdcg: number | null;
  status: number | null;
  gated: boolean;
  zone: string | null;
  duvalCumulative: DuvalPoint | null;
  duvalIncremental: DuvalPoint | null;
  co2co: number | null;
  rates: Record<string, number | null> | null;
  arrival: Arrival;
  episode: EpisodeState | null;
  duvalUngatedZone: string | null;
}

export function dgaRowJson(
  r: Record<string, unknown>,
  episode: EpisodeState | null = null,
): DgaJson {
  const cum = jsonOrNull(r.duval_cum_json) as DuvalPoint | null;
  const pct = cum?.pct ?? null;
  return {
    ts: r.ts as number,
    seq: r.seq as number,
    ppm: {
      h2: r.h2 as number,
      ch4: r.ch4 as number,
      c2h6: r.c2h6 as number,
      c2h4: r.c2h4 as number,
      c2h2: r.c2h2 as number,
      co: r.co as number,
      co2: r.co2 as number,
    },
    tdcg: (r.tdcg as number | null) ?? null,
    status: (r.status as number | null) ?? null,
    gated: r.gated === 1,
    zone: (r.duval_zone as string | null) ?? null,
    duvalCumulative: cum,
    duvalIncremental: jsonOrNull(r.duval_inc_json) as DuvalPoint | null,
    co2co: (r.co2_co as number | null) ?? null,
    rates: jsonOrNull(r.rates_json) as Record<string, number | null> | null,
    arrival: r.arrival as Arrival,
    episode,
    duvalUngatedZone: pct === null ? null : duvalClassify(pct.ch4, pct.c2h4, pct.c2h2),
  };
}

/** Live DGA payload: the persisted row's JSON plus the core's episode state. */
export function dgaLiveJson(f: DgaFrame, arrival: Arrival, out: DgaApplied): DgaJson {
  const row = dgaRow(f, arrival, out) as unknown as Record<string, unknown>;
  return { ...dgaRowJson(row, out.episode), duvalUngatedZone: out.duvalUngatedZone };
}

export function healthRowJson(r: Record<string, unknown>) {
  return {
    ts: r.ts,
    hi: r.hi,
    band: r.band,
    restricted: r.restricted === 1,
    principalFinding: jsonOrNull(r.principal_json),
    factors: jsonOrNull(r.factors_json),
    findings: jsonOrNull(r.findings_json),
  };
}
