/**
 * Insulation ageing, loss of life, nominal remaining life and illustrative DP (architecture §4.2).
 *
 *   V  = 2^((θh − θref)/doublingK)                 θref = 98 °C, doublingK = 6 K
 *   L += V · dt_hours                              equivalent ageing hours
 *   LoL% = 100 · L / normalLifeH
 *   RUL_nominal (years) = (normalLifeH − L) / 8,760   "at V = 1"
 *   DP = 1 / (1/dpNew + k·L),  k = (1/dpEnd − 1/dpNew) / normalLifeH   (illustrative)
 *
 * Pure. Parameters come from `config.ageing` via loadConfig.
 */
import type { TxConfig } from './config.js';

export type AgeingParams = TxConfig['ageing'];

const HOURS_PER_YEAR = 24 * 365;

/** Relative ageing rate V (dimensionless). */
export function ageingRate(hotSpotC: number, p: AgeingParams): number {
  return 2 ** ((hotSpotC - p.refHotSpotC) / p.doublingK);
}

/** L + V · dtH, in equivalent ageing hours. */
export function accumulate(lH: number, v: number, dtH: number): number {
  return lH + v * dtH;
}

/** Loss of life in percent of normal life. */
export function lolPct(lH: number, p: AgeingParams): number {
  return (100 * lH) / p.normalLifeH;
}

/** Nominal remaining life in years at V = 1. */
export function rulNominalYears(lH: number, p: AgeingParams): number {
  return (p.normalLifeH - lH) / HOURS_PER_YEAR;
}

/** Illustrative degree of polymerisation, Emsley-type kinetics (labelled "illustrative" in UI). */
export function dpIllustrative(lH: number, p: AgeingParams): number {
  const k = (1 / p.dpEndOfLife - 1 / p.dpNew) / p.normalLifeH;
  return 1 / (1 / p.dpNew + k * lH);
}
