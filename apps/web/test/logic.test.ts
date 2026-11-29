/**
 * Pure panel logic: HI gauge geometry (§9.5, §4.7 bands), PD 1-h means (DECISIONS 28 Nov P6 (2)),
 * the live chart window (P6 "Live chart window"), the Duval trajectory (P6 (3)) and SVG mapping.
 *
 * Expected values:
 *  - Gauge: 180° arc, centre (100, 100), r 80. value 0 → (20, 100); 50 → (100, 20); 100 → (180, 100).
 *    Band ticks at hi.bands 30/50/70/85 (config). Band colours: Very Good/Good → --ok,
 *    Fair → --warn, Poor/Very Poor → --crit, null → --offline.
 *  - PD: 1-m bucket avgs [10, 20, 30] in hour H and [40] in hour H+1 → hourly means 20 and 40;
 *    null buckets skipped; the rolling hour (now − 1 h, now] mean of the minute avgs.
 *  - Chart window: history points + ring ticks newer than the last history point, trimmed to
 *    (now − R, now]; 7 d / 30 d use history only. Refetch when sim time moved ≥ bucketMs since
 *    the fetch and ≥ 5 wall-s passed; 1 h / 24 h never refetch on ticks.
 *  - Duval trajectory: the trailing run of non-null duvalIncremental points, then live points
 *    newer than the last fetched one.
 */
import { describe, expect, it } from 'vitest';
import { duvalXY, DUVAL_ZONES } from '@twin/domain';
import { arcPath, bandTicks, bandToken, gaugePoint } from '../src/gauge.js';
import { hourlyMeans, rollingHourMean } from '../src/pd.js';
import {
  chartSeries,
  needsRefetch,
  RANGES,
  rangeDisabled,
  sliceWithAnchor,
} from '../src/chartWindow.js';
import { duvalTrajectory, triangleToSvg, zonePolygonSvg } from '../src/duvalView.js';
import type { DgaJson } from '../src/types.js';
import { config } from './support.js';

const MIN = 60_000;
const HOUR = 3_600_000;

describe('HI gauge geometry', () => {
  const g = { cx: 100, cy: 100, r: 80 };
  it('value → point on the 180° arc', () => {
    const p0 = gaugePoint(0, g);
    const p50 = gaugePoint(50, g);
    const p100 = gaugePoint(100, g);
    expect(p0.x).toBeCloseTo(20, 9);
    expect(p0.y).toBeCloseTo(100, 9);
    expect(p50.x).toBeCloseTo(100, 9);
    expect(p50.y).toBeCloseTo(20, 9);
    expect(p100.x).toBeCloseTo(180, 9);
    expect(p100.y).toBeCloseTo(100, 9);
  });
  it('values are clamped to 0…100', () => {
    expect(gaugePoint(-5, g)).toEqual(gaugePoint(0, g));
    expect(gaugePoint(120, g)).toEqual(gaugePoint(100, g));
  });
  it('arc path from 0 to the value, sweep clockwise, small arc', () => {
    expect(arcPath(0, 50, g)).toBe('M 20.00 100.00 A 80 80 0 0 1 100.00 20.00');
    expect(arcPath(0, 100, g)).toBe('M 20.00 100.00 A 80 80 0 0 1 180.00 100.00');
  });
  it('band ticks from config: 30/50/70/85', () => {
    expect(bandTicks(config().hi)).toEqual([30, 50, 70, 85]);
  });
  it('band → status token', () => {
    expect(bandToken('Very Good')).toBe('var(--ok)');
    expect(bandToken('Good')).toBe('var(--ok)');
    expect(bandToken('Fair')).toBe('var(--warn)');
    expect(bandToken('Poor')).toBe('var(--crit)');
    expect(bandToken('Very Poor')).toBe('var(--crit)');
    expect(bandToken(null)).toBe('var(--offline)');
  });
});

describe('PD 1-h means from 1-m buckets', () => {
  const h0 = 10 * HOUR;
  const pts = [
    { t: h0, avg: 10 },
    { t: h0 + MIN, avg: 20 },
    { t: h0 + 2 * MIN, avg: null },
    { t: h0 + 3 * MIN, avg: 30 },
    { t: h0 + HOUR + 5 * MIN, avg: 40 },
  ];
  it('hourly means of the minute avgs, nulls skipped, empty hours absent', () => {
    expect(hourlyMeans(pts)).toEqual([
      { t: h0, mean: 20, n: 3 },
      { t: h0 + HOUR, mean: 40, n: 1 },
    ]);
  });
  it('rolling hour (now − 1 h, now]', () => {
    // (h0, h0 + 60 min] holds the 20 and 30 minutes (h0 itself is excluded).
    expect(rollingHourMean(pts, h0 + HOUR)).toBeCloseTo((20 + 30) / 2, 12);
    // (h0 + 5 min, h0 + 65 min] holds only the 40 minute.
    expect(rollingHourMean(pts, h0 + HOUR + 5 * MIN)).toBeCloseTo(40, 12);
    expect(rollingHourMean(pts, h0 + 5 * HOUR)).toBeNull();
  });
});

describe('live chart window', () => {
  const now = 100 * HOUR;
  const hist = [
    {
      t: now - 30 * MIN,
      hsFo: 70,
      hsFoMin: 69,
      hsFoMax: 71,
      hsModel: 69.5,
      load: 0.6,
      residual: 0.5,
    },
    {
      t: now - 20 * MIN,
      hsFo: 71,
      hsFoMin: 70,
      hsFoMax: 72,
      hsModel: 70.5,
      load: 0.6,
      residual: 0.5,
    },
  ];
  const ring = [
    { t: now - 25 * MIN, hsFo: 1, hsFoMin: 1, hsFoMax: 1, hsModel: 1, load: 1, residual: 1 },
    { t: now - 10 * MIN, hsFo: 72, hsFoMin: 72, hsFoMax: 72, hsModel: 71, load: 0.61, residual: 1 },
    { t: now, hsFo: 73, hsFoMin: 72, hsFoMax: 74, hsModel: 72, load: 0.62, residual: 1 },
  ];
  it('1 h: history + ring points newer than the last history point', () => {
    expect(chartSeries('1h', hist, ring, now).map((p) => p.t)).toEqual([
      now - 30 * MIN,
      now - 20 * MIN,
      now - 10 * MIN,
      now,
    ]);
  });
  it('trims to (now − R, now]', () => {
    const later = now + 45 * MIN;
    expect(chartSeries('1h', hist, ring, later).map((p) => p.t)).toEqual([now - 10 * MIN, now]);
  });
  it('anchor: keeps the latest point at or before now − R (×600: no 10-min left gap)', () => {
    const later = now + 45 * MIN; // window (now − 15 min, now + 45 min]
    expect(chartSeries('1h', hist, ring, later, { anchor: true }).map((p) => p.t)).toEqual([
      now - 20 * MIN,
      now - 10 * MIN,
      now,
    ]);
  });
  it('anchor: ×3600 (1 tick per hour) still gives a drawable segment', () => {
    const ticks = [0, 1, 2, 3].map((h) => ({ ...(ring[2] as (typeof ring)[number]), t: h * HOUR }));
    expect(sliceWithAnchor(ticks, 2 * HOUR, 3 * HOUR).map((p) => p.t)).toEqual([
      2 * HOUR,
      3 * HOUR,
    ]);
    expect(sliceWithAnchor(ticks, 2.5 * HOUR, 3.5 * HOUR).map((p) => p.t)).toEqual([
      2 * HOUR,
      3 * HOUR,
    ]);
    expect(sliceWithAnchor(ticks, -HOUR, 0).map((p) => p.t)).toEqual([0]);
    expect(sliceWithAnchor([], 0, HOUR)).toEqual([]);
  });
  it('1 h tab disabled only while running at ≥ ×3600 in live', () => {
    expect(rangeDisabled('1h', { speed: 3600, paused: false }, false)).toBe(true);
    expect(rangeDisabled('1h', { speed: 3600, paused: true }, false)).toBe(false);
    expect(rangeDisabled('1h', { speed: 600, paused: false }, false)).toBe(false);
    expect(rangeDisabled('1h', { speed: 3600, paused: false }, true)).toBe(false);
    expect(rangeDisabled('24h', { speed: 3600, paused: false }, false)).toBe(false);
    expect(rangeDisabled('1h', null, false)).toBe(false);
  });
  it('7 d / 30 d: history only', () => {
    expect(chartSeries('7d', hist, ring, now)).toEqual(hist);
    expect(chartSeries('30d', hist, ring, now)).toEqual(hist);
  });
  it('ranges are 1 h, 24 h, 7 d, 30 d', () => {
    expect(RANGES.map((r) => [r.id, r.ms])).toEqual([
      ['1h', HOUR],
      ['24h', 24 * HOUR],
      ['7d', 7 * 24 * HOUR],
      ['30d', 30 * 24 * HOUR],
    ]);
  });
  it('refetch rule for aggregated ranges', () => {
    const f = { simMs: now, wallMs: 1_000_000, bucketMs: 15 * MIN };
    expect(needsRefetch('7d', f, now + 14 * MIN, f.wallMs + 60_000)).toBe(false);
    expect(needsRefetch('7d', f, now + 15 * MIN, f.wallMs + 4_999)).toBe(false);
    expect(needsRefetch('7d', f, now + 15 * MIN, f.wallMs + 5_000)).toBe(true);
    expect(needsRefetch('1h', f, now + 15 * HOUR, f.wallMs + 60_000)).toBe(false);
  });
});

describe('Duval trajectory and SVG mapping', () => {
  const pt = (ch4: number, c2h4: number, c2h2: number) => ({
    evaluated: true,
    sumPpm: ch4 + c2h4 + c2h2,
    pct: { ch4, c2h4, c2h2 },
    xy: duvalXY(ch4, c2h4, c2h2),
    zone: null,
  });
  const row = (ts: number, inc: ReturnType<typeof pt> | null) =>
    ({ ts, duvalIncremental: inc }) as unknown as DgaJson;
  it('trailing run of non-null incremental points, plus newer live points', () => {
    const a = pt(85, 13, 2);
    const b = pt(60, 38, 2);
    const c = pt(25, 72, 3);
    const fetched = [row(1, a), row(2, null), row(3, a), row(4, b)];
    const liveRows = [row(4, b), row(5, c)];
    expect(duvalTrajectory(fetched, liveRows).map((p) => p.ts)).toEqual([3, 4, 5]);
    expect(duvalTrajectory([row(1, a), row(2, null)], [])).toEqual([]);
  });
  it('triangle corners map to the SVG frame (C2H2 bottom-left, C2H4 bottom-right, CH4 top)', () => {
    const size = { w: 200, pad: 10 };
    const bl = triangleToSvg(nn(duvalXY(0, 0, 100)), size);
    const br = triangleToSvg(nn(duvalXY(0, 100, 0)), size);
    const top = triangleToSvg(nn(duvalXY(100, 0, 0)), size);
    expect(bl.x).toBeCloseTo(10, 9);
    expect(br.x).toBeCloseTo(190, 9);
    expect(bl.y).toBeCloseTo(br.y, 9);
    expect(top.x).toBeCloseTo(100, 9);
    expect(top.y).toBeLessThan(bl.y);
  });
  it('every zone polygon renders as a closed SVG points list', () => {
    for (const [zone, verts] of Object.entries(DUVAL_ZONES)) {
      const pts = zonePolygonSvg(verts, { w: 200, pad: 10 }).trim().split(' ');
      expect(pts, zone).toHaveLength(verts.length);
    }
  });
});

function nn<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('unexpected null');
  return v;
}
