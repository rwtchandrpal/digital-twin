/**
 * Wire types for the dashboard, mirroring what the server really emits
 * (apps/server/src/{app,api,payloads}.ts; architecture §6.4/§6.5 [revised 28 Nov]).
 * Domain types are reused where the server passes domain objects through unchanged.
 */
import type {
  AlarmExplanation,
  AlarmState,
  DuvalPoint,
  EpisodeState,
  HiBand,
  HiFactorResult,
  HiFinding,
  Severity,
  SrcTag,
  TxConfig,
} from '@twin/domain';

export type Channels = Record<string, number>;

export interface ModelJson {
  hotspot_c: number;
  top_oil_c: number;
  residual_k: number | null;
}

export interface AgeingJson {
  v: number | null;
  lol_h: number;
  lolPct: number;
  dp: number;
  eq24h_h: number | null;
}

export interface ForecastJson {
  to110Min: number | null;
  to120Min: number | null;
  to140Min: number | null;
}

export interface PdJson {
  rho: number | null;
  baselinePc: number | null;
  mean1hPc: number | null;
  confirmedByH2: boolean;
}

export interface HiLite {
  hi: number | null;
  band: HiBand | null;
  restricted: boolean;
}

export interface HealthJson {
  ts: number;
  hi: number | null;
  hiRaw?: number | null;
  band: HiBand | null;
  capped?: boolean;
  restricted: boolean;
  factors: readonly HiFactorResult[] | null;
  principalFinding: HiFinding | null;
  findings: readonly HiFinding[] | null;
}

export interface AlarmJson {
  id: number;
  ruleId: string;
  state: AlarmState;
  severity: Severity;
  raisedAt: number;
  ackedAt: number | null;
  ackedBy: string | null;
  clearedAt: number | null;
  peakValue: number | null;
  lastValue: number | null;
  count: number;
  retrospective: boolean;
  explanation: AlarmExplanation | null;
}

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
  status: 1 | 2 | 3 | null;
  gated: boolean;
  zone: string | null;
  duvalCumulative: DuvalPoint | null;
  duvalIncremental: DuvalPoint | null;
  co2co: number | null;
  rates: Record<string, number | null> | null;
  arrival: 'in_order' | 'buffered' | 'late';
  episode: EpisodeState | null;
  duvalUngatedZone: string | null;
}

export interface ScenarioJson {
  id: number;
  type: string;
  severity?: number;
  tsStart?: number;
  tsEnd?: number | null;
  [k: string]: unknown;
}

/** GET /state and SSE `snapshot` (one builder server-side). */
export interface StateJson {
  simTs: number;
  speed: number;
  paused: boolean;
  latest: Channels | null;
  model: ModelJson | null;
  ageing: AgeingJson;
  forecast: ForecastJson | null;
  pd: PdJson;
  hi: HealthJson;
  activeAlarms: AlarmJson[];
  lastDga: DgaJson | null;
  scenarios: ScenarioJson[];
  stats: Record<string, number | boolean>;
}

export interface TickJson {
  simTs: number;
  speed: number;
  paused: boolean;
  latest: Channels | null;
  span: {
    hs_fo: { min: number; max: number } | null;
    load: { min: number; max: number } | null;
  };
  model: ModelJson | null;
  ageing: AgeingJson | null;
  forecast: ForecastJson | null;
  pd: PdJson;
  hiLite: HiLite | null;
}

export interface ClockJson {
  speed: number;
  paused: boolean;
  simTs: number;
}

export interface AssetJson {
  id: string;
  config: TxConfig;
  rules: TxConfig['alarms']['rules'];
  t0: number;
  sources: Record<string, SrcTag>;
}

export interface TelemetryPoint {
  t: number;
  ch: Record<string, { avg: number | null; min: number | null; max: number | null }>;
}

export interface TelemetryJson {
  bucketMs: number;
  points: TelemetryPoint[];
}

export type ConnState = 'connecting' | 'live' | 'reconnecting';

/** One alarm in GET /playback/state (architecture §6.4 [revised 28 Nov], P7 decision 4). */
export interface PlaybackAlarmJson {
  id: number;
  ruleId: string;
  state: AlarmState;
  severity: Severity;
  raisedAt: number;
  retrospective: boolean;
  /** alarm_events.value of the latest event ≤ at. */
  value: number | null;
}

/** GET /playback/state?at= (reconstructed snapshot; no explanation: it would leak later values). */
export interface PlaybackStateJson {
  at: number;
  resolution: 'raw' | '15m';
  telemetry: { ts: number; ch: TelemetryPoint['ch'] } | null;
  hi: HealthJson | null;
  dga: DgaJson | null;
  alarms: PlaybackAlarmJson[];
}

/**
 * An alarm row as the panels and the table see it, live (AlarmJson) or reconstructed
 * (PlaybackAlarmJson adapted): fields that playback cannot reconstruct are null.
 */
export interface ViewAlarm {
  id: number;
  ruleId: string;
  state: AlarmState;
  severity: Severity;
  raisedAt: number;
  retrospective: boolean;
  lastValue: number | null;
  count: number | null;
  ackedBy: string | null;
  clearedAt: number | null;
  explanation: AlarmExplanation | null;
}

export interface ChaosJson {
  settings: {
    enabled: boolean;
    dupRate: number;
    reorderRate: number;
    reorderDelayTicks: number;
    lateRate: number;
    lateDelayTicksMin: number;
    lateDelayTicksMax: number;
  };
  outage: { startMs: number; endMs: number } | null;
}

export interface IngestStatsJson {
  accepted: number;
  duplicates: number;
  reordered: number;
  late: number;
  buffered: number;
  rejected: number;
  gaps: number;
}
