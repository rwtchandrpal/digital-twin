/**
 * Live chart window (DECISIONS 28 Nov P6 "Live chart window").
 *  - 1 h / 24 h: fetched history + ring ticks newer than the last history point, trimmed to
 *    (now − R, now].
 *  - 7 d / 30 d: aggregated history only (raw ticks are not mixed into aggregated buckets);
 *    refetched when sim time has moved one bucket and ≥ 5 wall-s have passed.
 */
import type { RingPoint } from './reducers.js';

const HOUR = 3_600_000;
export type RangeId = '1h' | '24h' | '7d' | '30d';
export const RANGES: readonly { id: RangeId; label: string; ms: number; live: boolean }[] = [
  { id: '1h', label: '1 h', ms: HOUR, live: true },
  { id: '24h', label: '24 h', ms: 24 * HOUR, live: true },
  { id: '7d', label: '7 d', ms: 7 * 24 * HOUR, live: false },
  { id: '30d', label: '30 d', ms: 30 * 24 * HOUR, live: false },
];
export const REFETCH_MIN_WALL_MS = 5000;

const rangeOf = (id: RangeId) =>
  RANGES.find((r) => r.id === id) ?? (RANGES[0] as (typeof RANGES)[number]);

export function chartSeries(
  range: RangeId,
  history: readonly RingPoint[],
  ring: readonly RingPoint[],
  nowMs: number,
): RingPoint[] {
  const r = rangeOf(range);
  if (!r.live) return history.slice();
  const lastT = history.length === 0 ? -Infinity : (history.at(-1) as RingPoint).t;
  const from = nowMs - r.ms;
  return [...history, ...ring.filter((p) => p.t > lastT)].filter((p) => p.t > from && p.t <= nowMs);
}

export interface FetchMark {
  simMs: number;
  wallMs: number;
  bucketMs: number;
}

export function needsRefetch(
  range: RangeId,
  f: FetchMark,
  nowSimMs: number,
  nowWallMs: number,
): boolean {
  if (rangeOf(range).live) return false;
  return nowSimMs - f.simMs >= f.bucketMs && nowWallMs - f.wallMs >= REFETCH_MIN_WALL_MS;
}

/** Playback (DECISIONS 28 Nov "P7 spec decisions" 5): the range tab's window ending at `at`. */
export function playbackWindow(range: RangeId, atMs: number): { from: number; to: number } {
  return { from: atMs - rangeOf(range).ms, to: atMs };
}

/** The window starts before the raw horizon, so /telemetry serves ≥ 15-min rollup buckets. */
export const windowBeforeHorizon = (
  w: { from: number; to: number },
  rawHorizonMs: number,
): boolean => w.from < rawHorizonMs;

/** Fetched history trimmed to (from, to] (playback never mixes in live ring ticks). */
export const trimWindow = (history: readonly RingPoint[], w: { from: number; to: number }) =>
  history.filter((p) => p.t > w.from && p.t <= w.to);
