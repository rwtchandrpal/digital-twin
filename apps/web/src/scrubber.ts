/**
 * Playback scrubber (architecture §9.5 Playback; DECISIONS 28 Nov "P7 spec decisions" 12).
 *  - Presets 24 h / 7 d / 30 d end at live now, clamped to the start of retained history
 *    (view.ts historyStartMs: t0 + the seed's earliest tier fromH).
 *  - Keys: ←/→ ±1 min, PageDown/PageUp ±1 h, Home/End → range ends, clamped.
 *  - Entry point: live now − 1 h.
 *  - Go-to field: "YYYY-MM-DDTHH:mm" in the site zone (assumptions.site.timeZone) ↔ epoch ms,
 *    with no date library: the zone offset comes from Intl.
 */

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type PresetId = '24h' | '7d' | '30d';
export const PRESETS: readonly { id: PresetId; label: string; ms: number }[] = [
  { id: '24h', label: '24 h', ms: DAY_MS },
  { id: '7d', label: '7 d', ms: 7 * DAY_MS },
  { id: '30d', label: '30 d', ms: 30 * DAY_MS },
];

export interface Range {
  from: number;
  to: number;
}

export function presetRange(id: PresetId, liveNowMs: number, historyStartMs: number): Range {
  const ms = PRESETS.find((p) => p.id === id)?.ms ?? DAY_MS;
  return { from: Math.max(liveNowMs - ms, historyStartMs), to: liveNowMs };
}

export const entryAt = (liveNowMs: number): number => liveNowMs - HOUR_MS;

export const clampTo = (at: number, r: Range): number => Math.min(r.to, Math.max(r.from, at));

export function scrubKey(key: string, at: number, r: Range): number | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      return clampTo(at + MIN_MS, r);
    case 'ArrowLeft':
    case 'ArrowDown':
      return clampTo(at - MIN_MS, r);
    case 'PageUp':
      return clampTo(at + HOUR_MS, r);
    case 'PageDown':
      return clampTo(at - HOUR_MS, r);
    case 'Home':
      return r.from;
    case 'End':
      return r.to;
    default:
      return null;
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function zoneParts(ms: number, timeZone: string): Record<string, number> {
  let f = fmtCache.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    fmtCache.set(timeZone, f);
  }
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(ms)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

/** Zone offset (ms) at `ms`: local wall time read as UTC, minus the instant. */
function offsetMs(ms: number, timeZone: string): number {
  const p = zoneParts(ms, timeZone);
  const asUtc = Date.UTC(p.year ?? 0, (p.month ?? 1) - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const pad = (n: number | undefined): string => String(n ?? 0).padStart(2, '0');

export function toLocalInput(ms: number, timeZone: string): string {
  const p = zoneParts(ms, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

export function fromLocalInput(value: string, timeZone: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (m === null) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // Two passes handle a zone whose offset differs between the guess and the answer (DST).
  let t = wall - offsetMs(wall, timeZone);
  t = wall - offsetMs(t, timeZone);
  return Number.isFinite(t) ? t : null;
}
