/**
 * Zustand store (P6): a thin wrapper around the pure reducers, plus the asset (GET /asset).
 * `mode: 'live' | 'playback'` exists now; playback behaviour is wired in P7.
 */
import { create } from 'zustand';
import { initialState, reduce, type Action, type StoreData } from './reducers.js';
import type { AlarmJson, AssetJson } from './types.js';

/** Ring size until /asset arrives (config buffers.liveChartPoints replaces it). */
const DEFAULT_RING = 3600;

interface TwinStore {
  data: StoreData;
  asset: AssetJson | null;
  dispatch: (a: Action) => void;
  setAsset: (a: AssetJson) => void;
}

export const useTwin = create<TwinStore>((set) => ({
  data: initialState(DEFAULT_RING),
  asset: null,
  dispatch: (a) => set((s) => ({ data: reduce(s.data, a) })),
  setAsset: (asset) =>
    set((s) => ({ asset, data: { ...s.data, ringSize: asset.config.buffers.liveChartPoints } })),
}));

/** Active alarms as a stable-ordered array (by id). */
export const alarmList = (alarms: Record<number, AlarmJson>): AlarmJson[] =>
  Object.values(alarms).sort((a, b) => a.id - b.id);

export const TIME_ZONE_FALLBACK = 'Asia/Kolkata';
export const timeZoneOf = (asset: AssetJson | null): string =>
  asset?.config.assumptions.site.timeZone ?? TIME_ZONE_FALLBACK;
