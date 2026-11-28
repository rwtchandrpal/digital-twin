/**
 * PD history (DECISIONS 28 Nov P6 (2)): the 24 h window is fetched at raw 1-m buckets (rollups
 * have no PD average) and aggregated here to 1-h means of the per-minute max pC, so the series
 * compares like-for-like with the 2×/5× ρ limits (ρ = 1-h mean / baseline, §4.5).
 */
const HOUR_MS = 3_600_000;

export interface MinutePoint {
  t: number;
  avg: number | null;
}

export interface HourMean {
  t: number;
  mean: number;
  n: number;
}

export function hourlyMeans(points: readonly MinutePoint[]): HourMean[] {
  const acc = new Map<number, { sum: number; n: number }>();
  for (const p of points) {
    if (p.avg === null || !Number.isFinite(p.avg)) continue;
    const h = Math.floor(p.t / HOUR_MS) * HOUR_MS;
    const a = acc.get(h) ?? { sum: 0, n: 0 };
    a.sum += p.avg;
    a.n += 1;
    acc.set(h, a);
  }
  return [...acc.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([t, a]) => ({ t, mean: a.sum / a.n, n: a.n }));
}

/** Mean of the minute avgs in (now − 1 h, now]; null when there are none. */
export function rollingHourMean(points: readonly MinutePoint[], nowMs: number): number | null {
  let sum = 0;
  let n = 0;
  for (const p of points) {
    if (p.avg === null || !Number.isFinite(p.avg)) continue;
    if (p.t > nowMs - HOUR_MS && p.t <= nowMs) {
      sum += p.avg;
      n++;
    }
  }
  return n === 0 ? null : sum / n;
}
