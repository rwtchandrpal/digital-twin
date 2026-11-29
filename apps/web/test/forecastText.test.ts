/**
 * Forecast readout wording (apps/web/src/forecastText.ts; HMI Pass 2, DECISIONS 29 Nov).
 *  - below every limit, nothing forecast → "no limit crossing within 6 h" (unchanged)
 *  - below every limit, crossings forecast → each limit with its time (unchanged)
 *  - already above a limit (by the reading, or minutes = 0) → "above X °C now", then only the
 *    higher limits: their time, or "not reached within 6 h". Never "no limit crossing".
 */
import { describe, expect, it } from 'vitest';
import { forecastText } from '../src/forecastText.js';
import { fmtDurationMin, NBSP } from '../src/format.js';

const N = NBSP;
const none = { to110Min: null, to120Min: null, to140Min: null };

describe('forecastText', () => {
  it('below every limit and nothing forecast', () => {
    expect(forecastText(none, 84.3, 6)).toBe(
      `Forecast at current load: no limit crossing within 6${N}h`,
    );
  });
  it('below every limit with crossings forecast', () => {
    const fc = { to110Min: 30, to120Min: 75, to140Min: null };
    expect(forecastText(fc, 100, 6)).toBe(
      `Forecast at current load: 110${N}°C in ${fmtDurationMin(30)} · 120${N}°C in ${fmtDurationMin(75)} · 140${N}°C in ${fmtDurationMin(null)}`,
    );
  });
  it('above 120 °C now, 140 °C not reached', () => {
    expect(forecastText(none, 123.4, 6)).toBe(
      `Forecast at current load: above 120${N}°C now · 140${N}°C not reached within 6${N}h`,
    );
  });
  it('above 110 °C now (minutes = 0), 120 °C forecast, 140 °C not reached', () => {
    const fc = { to110Min: 0, to120Min: 40, to140Min: null };
    expect(forecastText(fc, 108, 6)).toBe(
      `Forecast at current load: above 110${N}°C now · 120${N}°C in ${fmtDurationMin(40)} · 140${N}°C not reached within 6${N}h`,
    );
  });
  it('above 140 °C now lists nothing higher', () => {
    expect(forecastText({ to110Min: 0, to120Min: 0, to140Min: 0 }, 141, 6)).toBe(
      `Forecast at current load: above 140${N}°C now`,
    );
  });
  it('never says "no limit crossing" while above a limit', () => {
    for (const now of [110.1, 120.1, 140.1])
      expect(forecastText(none, now, 6)).not.toContain('no limit crossing');
  });
});
