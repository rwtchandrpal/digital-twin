/**
 * format.ts: fixed precision per architecture §9.3, units joined by U+00A0, stable-width
 * placeholders, SIM timestamps in an explicit IANA zone (§9.3 [revised 28 Nov]).
 *
 * Expected values:
 *  - Temperatures 0.0 °C; load 0.00 pu · 0.0 MVA · 0 A; gases 0 ppm (C₂H₂ 0.0 ppm); PD 0 pC,
 *    0.0 pps; ageing V 0.00×; loss of life 0.0 %; HI 0 (§9.3 table).
 *  - LV current at nominal 33 kV: I = S / (√3 · U) = 92.0e6 / (√3 · 33e3) = 1,609.6 A → "1,610 A"
 *    (§9.7: current at nominal voltage).
 *  - 2026-11-28T12:00:00Z in Asia/Kolkata (UTC+05:30) → "2026-11-28 17:30:00"; in UTC →
 *    "2026-11-28 12:00:00" (the zone argument is honoured, never the host zone).
 *    2026-11-28T18:30:00Z in Asia/Kolkata → "2026-11-29 00:00:00" (midnight is 00, not 24).
 *  - null / NaN → a placeholder of the same character count as a typical value.
 */
import { describe, expect, it } from 'vitest';
import {
  fmtAmps,
  fmtDurationMin,
  fmtGas,
  fmtHi,
  fmtHm,
  fmtLvCurrent,
  fmtMva,
  fmtPc,
  fmtPct,
  fmtPps,
  fmtPu,
  fmtSimTs,
  fmtTemp,
  fmtV,
  lvCurrentA,
  NBSP,
} from '../src/format.js';

const IST = 'Asia/Kolkata';

describe('fixed precision per quantity (§9.3)', () => {
  it('temperatures 0.0 °C', () => {
    expect(fmtTemp(72.44)).toBe(`72.4${NBSP}°C`);
    expect(fmtTemp(120)).toBe(`120.0${NBSP}°C`);
    expect(fmtTemp(-0.04)).toBe(`0.0${NBSP}°C`);
  });
  it('load 0.00 pu, 0.0 MVA, 0 A', () => {
    expect(fmtPu(0.9234)).toBe(`0.92${NBSP}pu`);
    expect(fmtMva(92)).toBe(`92.0${NBSP}MVA`);
    expect(fmtAmps(1609.6)).toBe(`1,610${NBSP}A`);
  });
  it('LV current at nominal 33 kV: 92.0 MVA → 1,610 A', () => {
    expect(lvCurrentA(92, 33)).toBeCloseTo(1609.6, 1);
    expect(fmtLvCurrent(92, 33)).toBe(`1,610${NBSP}A`);
  });
  it('gases 0 ppm, C₂H₂ 0.0 ppm, thousands separated', () => {
    expect(fmtGas('ch4', 20.6)).toBe(`21${NBSP}ppm`);
    expect(fmtGas('co2', 3000)).toBe(`3,000${NBSP}ppm`);
    expect(fmtGas('c2h2', 0.34)).toBe(`0.3${NBSP}ppm`);
  });
  it('PD 0 pC, 0.0 pps', () => {
    expect(fmtPc(20.4)).toBe(`20${NBSP}pC`);
    expect(fmtPps(5.06)).toBe(`5.1${NBSP}pps`);
  });
  it('ageing V 0.00×, loss of life 0.0 %, HI 0', () => {
    expect(fmtV(12.699)).toBe(`V${NBSP}12.70×`);
    expect(fmtPct(28.44)).toBe(`28.4${NBSP}%`);
    expect(fmtHi(95.8)).toBe('96');
  });
});

describe('null / stale placeholders keep the width', () => {
  it('same length as a typical value, no digits', () => {
    for (const [f, typical] of [
      [fmtTemp, fmtTemp(72.4)],
      [fmtPu, fmtPu(0.92)],
      [fmtMva, fmtMva(92)],
      [fmtPct, fmtPct(28.4)],
      [fmtHi, fmtHi(96)],
    ] as const) {
      const p = f(null);
      expect(p).toHaveLength(typical.length);
      expect(p).not.toMatch(/\d/);
      expect(f(Number.NaN)).toBe(p);
    }
  });
});

describe('SIM timestamps in an explicit time zone', () => {
  const noonUtc = Date.UTC(2026, 10, 28, 12, 0, 0);
  it('YYYY-MM-DD HH:mm:ss in Asia/Kolkata', () => {
    expect(fmtSimTs(noonUtc, IST)).toBe('2026-11-28 17:30:00');
  });
  it('honours the zone argument (UTC)', () => {
    expect(fmtSimTs(noonUtc, 'UTC')).toBe('2026-11-28 12:00:00');
  });
  it('local midnight renders as 00, not 24', () => {
    expect(fmtSimTs(Date.UTC(2026, 10, 28, 18, 30, 0), IST)).toBe('2026-11-29 00:00:00');
  });
  it('HH:mm for "stale since"', () => {
    expect(fmtHm(noonUtc, IST)).toBe('17:30');
  });
  it('null → placeholder of the same width', () => {
    expect(fmtSimTs(null, IST)).toHaveLength('2026-11-28 17:30:00'.length);
  });
});

describe('forecast durations', () => {
  it('minutes under an hour, h + mm above', () => {
    expect(fmtDurationMin(42.4)).toBe(`42${NBSP}min`);
    expect(fmtDurationMin(185)).toBe(`3${NBSP}h${NBSP}05${NBSP}min`);
  });
});
