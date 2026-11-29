/**
 * Analog context for KPI tiles and HI factors (HMI Pass 1, DECISIONS 29 Nov; ISA-101 colour by
 * exception). Pure, so it is unit-tested.
 *
 * The scales are display ranges for the bar track only, not limits: every limit tick comes from
 * the alarm rule's ladder in GET /asset (thresholds.ts), and the fill is coloured only while that
 * rule has an ACTIVE instance, exactly like the chart limit lines.
 */
import type { HiScore } from '@twin/domain';
import type { LineStyle } from './thresholds.js';

export interface Scale {
  readonly min: number;
  readonly max: number;
}

/** Display ranges of the analog bars (the hot-spot chart's axes use the same spans). */
export const BAR_SCALE = {
  hotspotC: { min: 20, max: 160 },
  loadPu: { min: 0, max: 1.5 },
  lifePct: { min: 0, max: 100 },
} as const satisfies Record<string, Scale>;

/** Position of `v` on the scale in percent, clamped to [0, 100]; null when unknown. */
export function barPct(v: number | null | undefined, s: Scale): number | null {
  if (v === null || v === undefined || !Number.isFinite(v) || s.max <= s.min) return null;
  return Math.min(100, Math.max(0, ((v - s.min) / (s.max - s.min)) * 100));
}

/** Fill colour token: the active rung's colour, else neutral (--bar-fill). */
export function barFill(lines: readonly Pick<LineStyle, 'active' | 'color'>[]): string {
  return lines.find((l) => l.active)?.color ?? '--bar-fill';
}

export type FactorTint = 'neutral' | 'warn' | 'crit' | 'nodata';

/**
 * HI factor bar colour from its score (architecture §4.7: 4 best … 0 worst). Scores 4 and 3 stay
 * neutral (a healthy unit at boot already has life = 3); 2 is degraded (warn); 1 and 0 are crit
 * (0 also triggers the HI worst-case cap). No data → slate.
 */
export function factorTint(score: HiScore | null): FactorTint {
  if (score === null) return 'nodata';
  if (score <= 1) return 'crit';
  if (score === 2) return 'warn';
  return 'neutral';
}
