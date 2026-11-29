/**
 * HMI Pass 1 analog helpers (apps/web/src/analog.ts; DECISIONS 29 Nov).
 *  - barPct: position on a display scale, clamped to [0, 100], null when unknown.
 *  - barFill: neutral unless a rung is ACTIVE (colour by exception, same rule as the chart lines).
 *  - factorTint: HI factor score (§4.7, 4 best … 0 worst) → neutral 4/3, warn 2, crit 1/0.
 */
import { describe, expect, it } from 'vitest';
import { BAR_SCALE, barFill, barPct, factorTint } from '../src/analog.js';

describe('barPct', () => {
  it('maps the scale linearly and clamps', () => {
    expect(barPct(90, BAR_SCALE.hotspotC)).toBeCloseTo(50, 9);
    expect(barPct(0.75, BAR_SCALE.loadPu)).toBeCloseTo(50, 9);
    expect(barPct(5, BAR_SCALE.hotspotC)).toBe(0);
    expect(barPct(200, BAR_SCALE.hotspotC)).toBe(100);
  });
  it('is null for unknown values or a degenerate scale', () => {
    expect(barPct(null, BAR_SCALE.lifePct)).toBeNull();
    expect(barPct(undefined, BAR_SCALE.lifePct)).toBeNull();
    expect(barPct(Number.NaN, BAR_SCALE.lifePct)).toBeNull();
    expect(barPct(1, { min: 1, max: 1 })).toBeNull();
  });
});

describe('barFill', () => {
  it('is neutral when no rung is active', () => {
    expect(barFill([])).toBe('--bar-fill');
    expect(barFill([{ active: false, color: '--text-muted' }])).toBe('--bar-fill');
  });
  it("takes the active rung's colour", () => {
    expect(
      barFill([
        { active: false, color: '--text-muted' },
        { active: true, color: '--crit' },
      ]),
    ).toBe('--crit');
  });
});

describe('factorTint', () => {
  it('keeps 4 and 3 neutral, 2 warn, 1 and 0 crit, null no data', () => {
    expect(factorTint(4)).toBe('neutral');
    expect(factorTint(3)).toBe('neutral');
    expect(factorTint(2)).toBe('warn');
    expect(factorTint(1)).toBe('crit');
    expect(factorTint(0)).toBe('crit');
    expect(factorTint(null)).toBe('nodata');
  });
});
