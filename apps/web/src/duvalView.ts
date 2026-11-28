/**
 * Duval Triangle 1 view helpers (architecture §4.4, §9.5). Geometry comes from @twin/domain:
 * duvalXY gives x = pC2H4 + pCH4/2, y = pCH4·√3/2 in percent units (C2H2 at (0,0), C2H4 at
 * (100,0), CH4 at (50, 86.6)). Here it is scaled into an SVG box with y pointing down.
 */
import { duvalXY, type DuvalPoint, type DuvalVertex, type DuvalXY } from '@twin/domain';
import type { DgaJson } from './types.js';

export interface TriSize {
  w: number;
  pad: number;
}

const PCT = 100;
const H = (Math.sqrt(3) / 2) * PCT;

export function triangleToSvg(p: DuvalXY, s: TriSize): { x: number; y: number } {
  const k = (s.w - 2 * s.pad) / PCT;
  return { x: s.pad + p.x * k, y: s.pad + (H - p.y) * k };
}

export const svgHeight = (s: TriSize): number => 2 * s.pad + H * ((s.w - 2 * s.pad) / PCT);

export function zonePolygonSvg(verts: readonly DuvalVertex[], s: TriSize): string {
  return verts
    .map(([ch4, c2h4, c2h2]) => {
      const xy = duvalXY(ch4, c2h4, c2h2);
      if (xy === null) return '';
      const p = triangleToSvg(xy, s);
      return `${p.x.toFixed(2)},${p.y.toFixed(2)}`;
    })
    .filter((x) => x !== '')
    .join(' ');
}

export interface TrajPoint {
  ts: number;
  point: DuvalPoint;
  status: number | null;
}

/**
 * The trailing run of non-null incremental points in the fetched rows (the current episode),
 * then live rows newer than the last fetched one. A null incremental in the live tail ends the
 * episode, so the trajectory restarts after it.
 */
export function duvalTrajectory(
  fetched: readonly DgaJson[],
  live: readonly DgaJson[],
): TrajPoint[] {
  const lastTs = fetched.length === 0 ? -Infinity : (fetched.at(-1) as DgaJson).ts;
  const rows = [...fetched, ...live.filter((r) => r.ts > lastTs)];
  const out: TrajPoint[] = [];
  for (const r of rows) {
    if (r.duvalIncremental === null) out.length = 0;
    else out.push({ ts: r.ts, point: r.duvalIncremental, status: r.status });
  }
  return out;
}
