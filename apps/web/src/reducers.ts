/**
 * Pure store reducers (P6). The Zustand store (store.ts) is a thin wrapper around `reduce`.
 *
 *  snapshot → replaces the live state, active alarms and HI
 *  tick     → updates live values and appends one ring point (evicting beyond `ringSize`)
 *  alarm    → upsert by id; NORMAL removes; unack = ACTIVE_UNACK + RTN_UNACK
 *  resync   → clears ring, live state, alarms, live DGA; bumps historyEpoch (panels refetch)
 *
 * P7 (DECISIONS 28 Nov "P7 spec decisions" 1, 2, 3, 4):
 *  ack*      → optimistic ack: apply, confirm (POST body only while still pending, so a later
 *              SSE event is never overwritten), 409 notice + refetched row, 500 rollback
 *  mode      → playback keeps the live store updating underneath; entering or leaving resets the
 *              banner counter (liveNew); leaving drops the reconstructed state
 *  playback* → requested `at` and the reconstructed state (GET /playback/state)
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
  PlaybackStateJson,
  TickJson,
} from './types.js';
import { countsAsNew } from './banner.js';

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
  /** Optimistic acks in flight: id → the instance before the ack (for rollback). */
  ackPending: Record<number, AlarmJson>;
  /** Per-row ack notice (409 / error text). */
  ackNotice: Record<number, string>;
  /** Playback banner counter: new live alarms (raises + escalations) since entering playback. */
  liveNew: { count: number; resynced: boolean; seen: Record<number, true> };
  /** Requested playback time and the reconstructed state last applied. */
  playback: { at: number | null; state: PlaybackStateJson | null };
  /** Bumped on live alarm / scenario / action events: the scrubber refetches GET /events. */
  eventsEpoch: number;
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
  | { type: 'mode'; mode: 'live' | 'playback' }
  | { type: 'ackStart'; id: number }
  | { type: 'ackOk'; data: AlarmJson }
  | { type: 'ackConflict'; id: number }
  | { type: 'ackRefetched'; id: number; list: AlarmJson[] }
  | { type: 'ackFailed'; id: number; message: string }
  | { type: 'playbackAt'; at: number }
  | { type: 'playbackState'; data: PlaybackStateJson }
  | { type: 'eventsChanged' };

export const ACK_CONFLICT_NOTICE = 'Already acknowledged or closed';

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
    ackPending: {},
    ackNotice: {},
    liveNew: { count: 0, resynced: false, seen: {} },
    playback: { at: null, state: null },
    eventsEpoch: 0,
  };
}

const isUnack = (a: AlarmJson): boolean => a.state === 'ACTIVE_UNACK' || a.state === 'RTN_UNACK';
const countUnack = (m: Record<number, AlarmJson>): number =>
  Object.values(m).filter(isUnack).length;

const omit = <T>(m: Record<number, T>, id: number): Record<number, T> =>
  Object.fromEntries(Object.entries(m).filter(([k]) => Number(k) !== id)) as Record<number, T>;

/** Upsert one server instance; NORMAL removes it. */
function upsert(m: Record<number, AlarmJson>, a: AlarmJson): Record<number, AlarmJson> {
  return a.state === 'NORMAL' ? omit(m, a.id) : { ...m, [a.id]: a };
}

function withAlarms(s: StoreData, alarms: Record<number, AlarmJson>): StoreData {
  return { ...s, alarms, unack: countUnack(alarms) };
}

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
      const prev = s.alarms[a.data.id];
      let liveNew = s.liveNew;
      if (s.mode === 'playback') {
        const counts = countsAsNew(prev, s.liveNew.seen[a.data.id] === true, a.data);
        liveNew = {
          ...liveNew,
          count: liveNew.count + (counts ? 1 : 0),
          seen: { ...liveNew.seen, [a.data.id]: true },
        };
      }
      // An SSE event is the server's truth: it confirms any optimistic ack in flight.
      return {
        ...withAlarms(s, upsert(s.alarms, a.data)),
        ackPending: omit(s.ackPending, a.data.id),
        liveNew,
        eventsEpoch: s.eventsEpoch + 1,
      };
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
        ackPending: {},
        liveNew: s.mode === 'playback' ? { ...s.liveNew, resynced: true } : s.liveNew,
      };
    case 'conn':
      return { ...s, conn: a.conn };
    case 'mode': {
      if (a.mode === s.mode) return s;
      const seen: Record<number, true> = {};
      for (const id of Object.keys(s.alarms)) seen[Number(id)] = true;
      return {
        ...s,
        mode: a.mode,
        liveNew: { count: 0, resynced: false, seen },
        playback: { at: null, state: null },
      };
    }
    case 'ackStart': {
      const cur = s.alarms[a.id];
      if (cur === undefined || !isUnack(cur) || s.ackPending[a.id] !== undefined) return s;
      const next =
        cur.state === 'RTN_UNACK'
          ? omit(s.alarms, a.id)
          : { ...s.alarms, [a.id]: { ...cur, state: 'ACTIVE_ACK' as const, ackedBy: 'operator' } };
      return {
        ...withAlarms(s, next),
        ackPending: { ...s.ackPending, [a.id]: cur },
        ackNotice: omit(s.ackNotice, a.id),
      };
    }
    case 'ackOk': {
      // Only while still pending: after the SSE event the POST body may be older than the store.
      if (s.ackPending[a.data.id] === undefined) return s;
      return {
        ...withAlarms(s, upsert(s.alarms, a.data)),
        ackPending: omit(s.ackPending, a.data.id),
      };
    }
    case 'ackConflict':
      return {
        ...s,
        ackPending: omit(s.ackPending, a.id),
        ackNotice: { ...s.ackNotice, [a.id]: ACK_CONFLICT_NOTICE },
      };
    case 'ackRefetched': {
      const row = a.list.find((x) => x.id === a.id);
      return withAlarms(s, row === undefined ? omit(s.alarms, a.id) : upsert(s.alarms, row));
    }
    case 'ackFailed': {
      const prev = s.ackPending[a.id];
      const base = { ...s, ackNotice: { ...s.ackNotice, [a.id]: a.message } };
      if (prev === undefined) return base;
      return {
        ...withAlarms(base, { ...s.alarms, [a.id]: prev }),
        ackPending: omit(s.ackPending, a.id),
      };
    }
    case 'eventsChanged':
      return { ...s, eventsEpoch: s.eventsEpoch + 1 };
    case 'playbackAt':
      return { ...s, playback: { ...s.playback, at: a.at } };
    case 'playbackState':
      if (s.mode !== 'playback') return s;
      return { ...s, playback: { ...s.playback, state: a.data } };
  }
}
