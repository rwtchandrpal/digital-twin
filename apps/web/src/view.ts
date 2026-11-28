/**
 * View selection: what every panel renders (architecture §9.5 Playback "all panels render the
 * reconstructed state"; DECISIONS 28 Nov "P7 spec decisions" 4).
 *
 *  - live     → the live store (SSE snapshot + ticks).
 *  - playback → GET /playback/state only. Until the first reconstructed state arrives the view is
 *    `loading` with every value null: no live value can leak into a playback view. Fields the
 *    reconstruction does not have (forecast, PD ratio/baseline/H₂, the 24 h LoL equivalent, the
 *    fan state before the raw horizon) are null and the panels say "not available in playback".
 *  - Playback tiles show the bucket avg (the series the chart draws); `latestMax` carries the
 *    15-min max for the secondary line (user decision on finding 4).
 */
import { dpIllustrative, lolPct } from '@twin/domain';
import type { StoreData } from './reducers.js';
import type {
  AgeingJson,
  AlarmJson,
  AssetJson,
  Channels,
  DgaJson,
  ForecastJson,
  HealthJson,
  HiLite,
  ModelJson,
  PdJson,
  PlaybackAlarmJson,
  PlaybackStateJson,
  ViewAlarm,
} from './types.js';

const HOUR_MS = 3_600_000;

export interface View {
  source: 'live' | 'playback';
  /** Playback requested but no reconstructed state applied yet. */
  loading: boolean;
  /** The instant shown: live sim time, or the playback `at`. */
  endMs: number | null;
  resolution: 'live' | 'raw' | '15m';
  latest: Channels | null;
  /** 15-min bucket max (playback before the raw horizon only). */
  latestMax: Channels | null;
  model: (Omit<ModelJson, 'top_oil_c'> & { top_oil_c: number | null }) | null;
  ageing: AgeingJson | null;
  forecast: ForecastJson | null;
  pd: PdJson | null;
  hiLite: HiLite | null;
  hi: HealthJson | null;
  alarms: ViewAlarm[];
  lastDga: DgaJson | null;
  fanOn: boolean | null;
}

const EMPTY_PLAYBACK: View = {
  source: 'playback',
  loading: true,
  endMs: null,
  resolution: 'raw',
  latest: null,
  latestMax: null,
  model: null,
  ageing: null,
  forecast: null,
  pd: null,
  hiLite: null,
  hi: null,
  alarms: [],
  lastDga: null,
  fanOn: null,
};

const liveAlarm = (a: AlarmJson): ViewAlarm => a;

export function playbackAlarm(a: PlaybackAlarmJson): ViewAlarm {
  return {
    id: a.id,
    ruleId: a.ruleId,
    state: a.state,
    severity: a.severity,
    raisedAt: a.raisedAt,
    retrospective: a.retrospective,
    lastValue: a.value,
    count: null,
    ackedBy: null,
    clearedAt: null,
    explanation: null,
  };
}

/** Raw horizon: t0 + the first non-rollup-only tier's fromH (§6.4: t0 − 24 h). */
export function rawHorizonMs(asset: AssetJson): number {
  const raw = asset.config.seed.tiers.find((t) => t.store !== 'rollup15m');
  return asset.t0 + (raw?.fromH ?? 0) * HOUR_MS;
}

/** Start of retained history: t0 + the earliest seed tier's fromH (t0 − 30 d). */
export function historyStartMs(asset: AssetJson): number {
  return asset.t0 + Math.min(...asset.config.seed.tiers.map((t) => t.fromH)) * HOUR_MS;
}

function fromPlayback(pb: PlaybackStateJson, asset: AssetJson | null): View {
  const ch = pb.telemetry?.ch ?? null;
  const avg = (k: string): number | null => ch?.[k]?.avg ?? null;
  const pick = (k: string): number | null => avg(k) ?? ch?.[k]?.max ?? null;
  let latest: Channels | null = null;
  let latestMax: Channels | null = null;
  if (ch !== null) {
    latest = {};
    for (const [k, v] of Object.entries(ch)) if (v.avg !== null) latest[k] = v.avg;
    if (pb.resolution === '15m') {
      latestMax = {};
      for (const [k, v] of Object.entries(ch)) if (v.max !== null) latestMax[k] = v.max;
    }
  }
  const hsModel = avg('hotspot_model_c');
  const lol = pick('lol_h');
  const ageing: AgeingJson | null =
    lol === null || asset === null
      ? null
      : {
          v: avg('ageing_v'),
          lol_h: lol,
          lolPct: lolPct(lol, asset.config.ageing),
          dp: dpIllustrative(lol, asset.config.ageing),
          eq24h_h: null,
        };
  const fan = avg('fan_cmd');
  return {
    source: 'playback',
    loading: false,
    endMs: pb.at,
    resolution: pb.resolution,
    latest,
    latestMax,
    model:
      hsModel === null
        ? null
        : {
            hotspot_c: hsModel,
            top_oil_c: avg('top_oil_model_c'),
            residual_k: pick('residual_k'),
          },
    ageing,
    forecast: null,
    pd: null,
    hiLite:
      pb.hi === null ? null : { hi: pb.hi.hi, band: pb.hi.band, restricted: pb.hi.restricted },
    hi: pb.hi,
    alarms: pb.alarms.map(playbackAlarm),
    lastDga: pb.dga,
    fanOn: fan === null ? null : fan === 1,
  };
}

export function selectView(s: StoreData, asset: AssetJson | null): View {
  if (s.mode === 'playback') {
    const pb = s.playback.state;
    return pb === null ? EMPTY_PLAYBACK : fromPlayback(pb, asset);
  }
  const l = s.live;
  return {
    source: 'live',
    loading: l === null,
    endMs: l?.simTs ?? null,
    resolution: 'live',
    latest: l?.latest ?? null,
    latestMax: null,
    model: l?.model ?? null,
    ageing: l?.ageing ?? null,
    forecast: l?.forecast ?? null,
    pd: l?.pd ?? null,
    hiLite: l?.hiLite ?? null,
    hi: s.hi,
    alarms: Object.values(s.alarms)
      .sort((a, b) => a.id - b.id)
      .map(liveAlarm),
    lastDga: s.lastDga,
    fanOn: l?.latest?.fan_cmd === undefined ? null : l.latest.fan_cmd === 1,
  };
}
