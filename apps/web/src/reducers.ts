/**
 * Pure store reducers (P6). The Zustand store (store.ts) is a thin wrapper around `reduce`.
 *
 *  snapshot → replaces the live state, active alarms and HI
 *  tick     → updates live values and appends one ring point (evicting beyond `ringSize`)
 *  alarm    → upsert by id; NORMAL removes; unack = ACTIVE_UNACK + RTN_UNACK
 *  resync   → clears ring, live state, alarms, live DGA; bumps historyEpoch (panels refetch)
 */
import type {
  AgeingJson,
  AlarmJson,
  Channels,
  ClockJson,
  ConnState,
  DgaJson,
  ForecastJson,
  HealthJson,
  HiLite,
  ModelJson,
  PdJson,
  ScenarioJson,
  StateJson,
  TickJson,
} from './types.js';

export interface RingPoint {
  t: number;
  hsFo: number | null;
  hsFoMin: number | null;
  hsFoMax: number | null;
  hsModel: number | null;
  load: number | null;
  residual: number | null;
}

export interface LiveValues {
  simTs: number;
  speed: number;
  paused: boolean;
  latest: Channels | null;
  model: ModelJson | null;
  ageing: AgeingJson | null;
  forecast: ForecastJson | null;
  pd: PdJson | null;
  hiLite: HiLite | null;
}

export interface StoreData {
  ringSize: number;
  mode: 'live' | 'playback';
  conn: ConnState;
  live: LiveValues | null;
  hi: HealthJson | null;
  alarms: Record<number, AlarmJson>;
  unack: number;
  ring: RingPoint[];
  lastDga: DgaJson | null;
  /** Live `dga` events since the last (re)fetch, appended to the fetched trajectory. */
  dgaLive: DgaJson[];
  scenarios: ScenarioJson[];
  /** Bumped on resync: panels refetch their history when it changes. */
  historyEpoch: number;
}

export type Action =
  | { type: 'snapshot'; data: StateJson }
  | { type: 'tick'; data: TickJson }
  | { type: 'alarm'; data: AlarmJson }
  | { type: 'health'; data: HealthJson }
  | { type: 'dga'; data: DgaJson }
  | { type: 'clock'; data: ClockJson }
  | { type: 'scenarios'; data: ScenarioJson[] }
  | { type: 'resync' }
  | { type: 'conn'; conn: ConnState }
  | { type: 'mode'; mode: 'live' | 'playback' };

/** Live DGA points kept between refetches (a week of hourly samples is 168). */
const DGA_LIVE_MAX = 1000;

export function initialState(ringSize: number): StoreData {
  return {
    ringSize,
    mode: 'live',
    conn: 'connecting',
    live: null,
    hi: null,
    alarms: {},
    unack: 0,
    ring: [],
    lastDga: null,
    dgaLive: [],
    scenarios: [],
    historyEpoch: 0,
  };
}

const isUnack = (a: AlarmJson): boolean => a.state === 'ACTIVE_UNACK' || a.state === 'RTN_UNACK';
const countUnack = (m: Record<number, AlarmJson>): number =>
  Object.values(m).filter(isUnack).length;

function ringPoint(t: TickJson): RingPoint {
  const hs = t.latest?.hotspot_fo_c ?? null;
  return {
    t: t.simTs,
    hsFo: hs,
    hsFoMin: t.span.hs_fo?.min ?? hs,
    hsFoMax: t.span.hs_fo?.max ?? hs,
    hsModel: t.model?.hotspot_c ?? null,
    load: t.latest?.load_pu ?? null,
    residual: t.model?.residual_k ?? null,
  };
}

export function reduce(s: StoreData, a: Action): StoreData {
  switch (a.type) {
    case 'snapshot': {
      const d = a.data;
      const alarms: Record<number, AlarmJson> = {};
      for (const al of d.activeAlarms) if (al.state !== 'NORMAL') alarms[al.id] = al;
      return {
        ...s,
        live: {
          simTs: d.simTs,
          speed: d.speed,
          paused: d.paused,
          latest: d.latest,
          model: d.model,
          ageing: d.ageing,
          forecast: d.forecast,
          pd: d.pd,
          hiLite: { hi: d.hi.hi, band: d.hi.band, restricted: d.hi.restricted },
        },
        hi: d.hi,
        alarms,
        unack: countUnack(alarms),
        lastDga: d.lastDga,
        scenarios: d.scenarios,
      };
    }
    case 'tick': {
      const t = a.data;
      const ring =
        s.ring.length >= s.ringSize ? s.ring.slice(s.ring.length - s.ringSize + 1) : s.ring.slice();
      ring.push(ringPoint(t));
      return {
        ...s,
        ring,
        live: {
          simTs: t.simTs,
          speed: t.speed,
          paused: t.paused,
          latest: t.latest ?? s.live?.latest ?? null,
          model: t.model ?? s.live?.model ?? null,
          ageing: t.ageing ?? s.live?.ageing ?? null,
          forecast: t.forecast,
          pd: t.pd,
          hiLite: t.hiLite,
        },
      };
    }
    case 'alarm': {
      const id = a.data.id;
      const alarms =
        a.data.state === 'NORMAL'
          ? Object.fromEntries(Object.entries(s.alarms).filter(([k]) => Number(k) !== id))
          : { ...s.alarms, [id]: a.data };
      return { ...s, alarms, unack: countUnack(alarms) };
    }
    case 'health':
      return {
        ...s,
        hi: a.data,
        live:
          s.live === null
            ? null
            : {
                ...s.live,
                hiLite: { hi: a.data.hi, band: a.data.band, restricted: a.data.restricted },
              },
      };
    case 'dga': {
      const dgaLive = [...s.dgaLive, a.data];
      if (dgaLive.length > DGA_LIVE_MAX) dgaLive.shift();
      return { ...s, lastDga: a.data, dgaLive };
    }
    case 'clock':
      return {
        ...s,
        live: s.live === null ? null : { ...s.live, speed: a.data.speed, paused: a.data.paused },
      };
    case 'scenarios':
      return { ...s, scenarios: a.data };
    case 'resync':
      return {
        ...s,
        live: null,
        hi: null,
        alarms: {},
        unack: 0,
        ring: [],
        lastDga: null,
        dgaLive: [],
        scenarios: [],
        historyEpoch: s.historyEpoch + 1,
      };
    case 'conn':
      return { ...s, conn: a.conn };
    case 'mode':
      return { ...s, mode: a.mode };
  }
}
