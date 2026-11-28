/**
 * Playback scrubber markers from GET /events (architecture §6.4, §9.5 Playback; DECISIONS
 * 28 Nov "P7 spec decisions" 12, 14). /events returns DB rows (snake_case), typed here.
 *  - Alarm raises only (from_state null or NORMAL → ACTIVE_*): critical/alarm → red ticks,
 *    warning → amber, sensor → slate tick, info skipped.
 *  - Scenarios: slate flags at ts_start. Control actions: blue ticks.
 */

export interface AlarmEventRow {
  id: number;
  alarm_id: number;
  ts: number;
  from_state: string | null;
  to_state: string;
  severity: string;
  value: number | null;
  actor: string;
  rule_id: string;
}
export interface ScenarioEventRow {
  id: number;
  asset_id: string;
  type: string;
  ts_start: number;
  ts_end: number | null;
  params_json: string;
  source: string;
}
export interface ActionRow {
  id: number;
  asset_id: string;
  ts: number;
  type: string;
  params_json: string | null;
  issued_by: string;
}
export interface EventsBody {
  alarms: AlarmEventRow[];
  scenarios: ScenarioEventRow[];
  actions: ActionRow[];
}

export type MarkerTone = 'crit' | 'warn' | 'off' | 'action';
export interface Marker {
  ts: number;
  kind: 'alarm' | 'scenario' | 'action';
  tone: MarkerTone;
  label: string;
}

const TONE: Readonly<Record<string, MarkerTone>> = {
  critical: 'crit',
  alarm: 'crit',
  warning: 'warn',
  sensor: 'off',
};

const isRaise = (r: AlarmEventRow): boolean =>
  (r.from_state === null || r.from_state === 'NORMAL') &&
  (r.to_state === 'ACTIVE_UNACK' || r.to_state === 'ACTIVE_ACK');

function actionLabel(a: ActionRow): string {
  let params = '';
  try {
    const p =
      a.params_json === null ? null : (JSON.parse(a.params_json) as Record<string, unknown>);
    if (p !== null && typeof p.targetPu === 'number') params = ` ${p.targetPu.toFixed(2)} pu`;
  } catch {
    /* not JSON */
  }
  return `${a.type}${params}`;
}

export function scrubberMarkers(ev: EventsBody, from: number, to: number): Marker[] {
  const out: Marker[] = [];
  const inRange = (ts: number) => ts >= from && ts <= to;
  for (const r of ev.alarms) {
    const tone = TONE[r.severity];
    if (tone === undefined || !isRaise(r) || !inRange(r.ts)) continue;
    out.push({ ts: r.ts, kind: 'alarm', tone, label: `${r.rule_id} ${r.severity}` });
  }
  for (const s of ev.scenarios)
    if (inRange(s.ts_start))
      out.push({ ts: s.ts_start, kind: 'scenario', tone: 'off', label: s.type });
  for (const a of ev.actions)
    if (inRange(a.ts))
      out.push({ ts: a.ts, kind: 'action', tone: 'action', label: actionLabel(a) });
  return out.sort((a, b) => a.ts - b.ts);
}

export const markerPct = (ts: number, from: number, to: number): number =>
  to <= from ? 0 : Math.min(1, Math.max(0, (ts - from) / (to - from)));
