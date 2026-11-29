/**
 * Fixed-precision formatters (architecture §9.3). Every value gets its unit joined by a
 * non-breaking space; null/NaN gives a placeholder of the same width (figure dashes, which are
 * digit-width in tabular fonts). SIM timestamps use an explicit IANA zone from config
 * (`assumptions.site.timeZone`), never the browser's zone.
 */
import { HI_DECIMALS } from '@twin/domain';

export const NBSP = ' ';
/** U+2012 FIGURE DASH: the width of a digit in tabular-nums fonts. */
const FIG = '‒';

const nf = new Map<number, Intl.NumberFormat>();
function num(v: number, decimals: number): string {
  let f = nf.get(decimals);
  if (f === undefined) {
    f = new Intl.NumberFormat('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
      useGrouping: true,
    });
    nf.set(decimals, f);
  }
  const s = f.format(v);
  // "-0.0" → "0.0": a rounded zero has no sign.
  return /^-[0.,]+$/.test(s) ? s.slice(1) : s;
}

const ok = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/** Placeholder shaped like a typical value: `intDigits` dashes, then the decimals. */
function placeholder(intDigits: number, decimals: number): string {
  return FIG.repeat(intDigits) + (decimals > 0 ? `.${FIG.repeat(decimals)}` : '');
}

function make(decimals: number, unit: string, typicalInt: number) {
  const suffix = unit === '' ? '' : `${NBSP}${unit}`;
  return (v: number | null | undefined): string =>
    (ok(v) ? num(v, decimals) : placeholder(typicalInt, decimals)) + suffix;
}

export const fmtTemp = make(1, '°C', 2);
export const fmtPu = make(2, 'pu', 1);
export const fmtMva = make(1, 'MVA', 2);
export const fmtAmps = make(0, 'A', 4);
export const fmtPc = make(0, 'pC', 2);
export const fmtPps = make(1, 'pps', 1);
export const fmtPct = make(1, '%', 2);
export const fmtK = make(1, 'K', 1);
export const fmtHours = make(1, 'h', 1);
export const fmtYears = make(1, 'y', 2);
export const fmtRatio = make(2, '×', 1);
export const fmtPpmPerDay = make(1, 'ppm/d', 1);
export const fmtDp = make(0, '', 3);
/** HI at the precision it is banded at, so the number shown and the band agree (P9 e). */
export const fmtHi = make(HI_DECIMALS, '', 2);

const fmtPpm0 = make(0, 'ppm', 2);
const fmtPpm1 = make(1, 'ppm', 1);
/** Gases `0 ppm`, C₂H₂ `0.0 ppm` (§9.3). */
export const fmtGas = (gas: string, v: number | null | undefined): string =>
  gas === 'c2h2' ? fmtPpm1(v) : fmtPpm0(v);

/** Ageing rate `V 0.00×`. */
export const fmtV = (v: number | null | undefined): string =>
  `V${NBSP}${ok(v) ? num(v, 2) : placeholder(1, 2)}×`;

/** LV line current at nominal voltage: I = S / (√3 · U) (§9.7: voltage is not simulated). */
export function lvCurrentA(mva: number, lvKv: number): number {
  return (mva * 1e3) / (Math.sqrt(3) * lvKv);
}
export const fmtLvCurrent = (mva: number | null | undefined, lvKv: number): string =>
  fmtAmps(ok(mva) ? lvCurrentA(mva, lvKv) : null);

/** Forecast durations: `42 min`, `3 h 05 min`. */
export function fmtDurationMin(min: number | null | undefined): string {
  if (!ok(min)) return `${placeholder(2, 0)}${NBSP}min`;
  const m = Math.round(min);
  if (m < 60) return `${m}${NBSP}min`;
  const h = Math.floor(m / 60);
  return `${h}${NBSP}h${NBSP}${String(m % 60).padStart(2, '0')}${NBSP}min`;
}

const dtf = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, timeZone: string): Record<string, string> {
  let f = dtf.get(timeZone);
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
    dtf.set(timeZone, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(ms)) out[p.type] = p.value;
  return out;
}

/** `YYYY-MM-DD HH:mm:ss` in `timeZone` (SIM label is added by the caller). */
export function fmtSimTs(ms: number | null | undefined, timeZone: string): string {
  if (!ok(ms))
    return `${FIG.repeat(4)}-${FIG.repeat(2)}-${FIG.repeat(2)} ${FIG.repeat(2)}:${FIG.repeat(2)}:${FIG.repeat(2)}`;
  const p = parts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** `HH:mm` in `timeZone` (for "stale since hh:mm"). */
export function fmtHm(ms: number | null | undefined, timeZone: string): string {
  if (!ok(ms)) return `${FIG.repeat(2)}:${FIG.repeat(2)}`;
  const p = parts(ms, timeZone);
  return `${p.hour}:${p.minute}`;
}

/** `MM-DD HH:mm` for chart axes. */
export function fmtAxisTs(ms: number, timeZone: string, withDate: boolean): string {
  const p = parts(ms, timeZone);
  return withDate ? `${p.month}-${p.day} ${p.hour}:${p.minute}` : `${p.hour}:${p.minute}`;
}
