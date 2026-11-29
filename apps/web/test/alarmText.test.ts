/**
 * Alarm copy hygiene (apps/web/src/alarmText.ts; HMI Pass 2, DECISIONS 29 Nov).
 *  - degC → °C, <= → ≤, >= → ≥ (whole-token degC only)
 *  - hasValue: a number followed by a unit; "C2H2" alone is not a value
 *  - c2h2Clause: value to 1 decimal against config dga.c2h2Rule (absolute 3 ppm, step 1 ppm)
 */
import { describe, expect, it } from 'vitest';
import { c2h2Clause, cleanCopy, hasValue } from '../src/alarmText.js';
import { NBSP } from '../src/format.js';

const N = NBSP;

describe('cleanCopy', () => {
  it('rewrites units and comparison shorthand', () => {
    expect(cleanCopy('hot-spot 125.37 degC exceeds 120 degC alarm limit')).toBe(
      'hot-spot 125.37 °C exceeds 120 °C alarm limit',
    );
    expect(cleanCopy('healthy r <= 3.5 K')).toBe('healthy r ≤ 3.5 K');
    expect(cleanCopy('x >= 2')).toBe('x ≥ 2');
    expect(cleanCopy('degCx stays')).toBe('degCx stays');
  });
});

describe('hasValue', () => {
  it('needs a number with a unit', () => {
    expect(hasValue('DGA.C2H2: C2H2 consecutive rise or absolute level (critical)')).toBe(false);
    expect(hasValue('residual 17.45 K exceeds 7 K')).toBe(true);
    expect(hasValue('load K 1.37 pu exceeds 1.30 pu')).toBe(true);
    // DGA.STATUS: the summary already states the value, so nothing is appended twice
    expect(hasValue('DGA status (1/2/3) 3 status exceeds 3 status alarm limit')).toBe(true);
  });
});

describe('c2h2Clause', () => {
  it('formats value against the config thresholds', () => {
    expect(c2h2Clause(27.84, { absoluteAbovePpm: 3, consecutiveRisePpm: 1 })).toBe(
      `27.8${N}ppm (> 3${N}ppm critical or ≥ 1${N}ppm step)`,
    );
  });
});
