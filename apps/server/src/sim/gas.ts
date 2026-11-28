/**
 * Plant dissolved-gas process and the DGA analyser (architecture §4.4):
 *   dC/dt = b_g + f_g(θh) + F_g(t) − λ·(C − C_bg,g)     [ppm/day],  λ = 1/lossTimeConstantDays
 *   f_g(θh) = a_g · max(0, θh − onsetHotSpotC) / scaleK  (CH₄, C₂H₆, C₂H₄, CO, CO₂ only)
 *   b_g = 0 [D]: C_bg is the healthy equilibrium by construction.
 * Explicit Euler; dtSec → dtDay in exactly one place.
 * Analyser: Gaussian, σ = dgaRelSigma·C, floored at c2h2FloorSigmaPpm for C₂H₂; clamped ≥ 0.
 */
import { GASES, type Gas, type GasPpm, type TxConfig } from '@twin/domain';
import { gaussian, type Rng } from './rng.js';

const SEC_PER_DAY = 86_400;

export type GasRatesPpmPerDay = Partial<Record<Gas, number>>;

const GAS_INDEX = Object.fromEntries(GASES.map((g, i) => [g, i])) as Record<Gas, number>;

export function thermalTermPpmPerDay(cfg: TxConfig, gas: Gas, hotSpotC: number | null): number {
  if (hotSpotC === null) return 0;
  const t = cfg.dga.thermalTerm;
  const a = (t.aPpmPerDay as Partial<Record<Gas, number>>)[gas];
  if (a === undefined) return 0;
  return (a * Math.max(0, hotSpotC - t.onsetHotSpotC)) / t.scaleK;
}

export class GasModel {
  readonly #c: Float64Array;
  readonly #bg: Float64Array;
  /** Thermal-term coefficient a_g (0 for gases without one). */
  readonly #a: Float64Array;
  readonly #onsetC: number;
  readonly #scaleK: number;
  readonly #lambdaPerDay: number;
  readonly #fault = new Float64Array(GASES.length);

  constructor(cfg: TxConfig) {
    const t = cfg.dga.thermalTerm;
    const a = t.aPpmPerDay as Partial<Record<Gas, number>>;
    this.#bg = Float64Array.from(GASES, (g) => cfg.dga.backgroundPpm[g]);
    this.#c = Float64Array.from(this.#bg);
    this.#a = Float64Array.from(GASES, (g) => a[g] ?? 0);
    this.#onsetC = t.onsetHotSpotC;
    this.#scaleK = t.scaleK;
    this.#lambdaPerDay = 1 / cfg.dga.lossTimeConstantDays;
  }

  get ppm(): GasPpm {
    const out = {} as Record<Gas, number>;
    GASES.forEach((g, i) => (out[g] = this.#c[i] as number));
    return out;
  }

  /** `hotSpotC` null → no thermal term (gas-only studies). Same formula as thermalTermPpmPerDay. */
  step(dtSec: number, hotSpotC: number | null, faultPpmPerDay: GasRatesPpmPerDay): void {
    const dtDay = dtSec / SEC_PER_DAY;
    const excessK = hotSpotC === null ? 0 : Math.max(0, hotSpotC - this.#onsetC) / this.#scaleK;
    const c = this.#c;
    const f = this.#fault;
    f.fill(0);
    for (const g in faultPpmPerDay) f[GAS_INDEX[g as Gas]] = faultPpmPerDay[g as Gas] ?? 0;
    for (let i = 0; i < c.length; i++) {
      const ci = c[i] as number;
      const dC =
        (this.#a[i] as number) * excessK +
        (f[i] as number) -
        this.#lambdaPerDay * (ci - (this.#bg[i] as number));
      c[i] = Math.max(0, ci + dtDay * dC);
    }
  }
}

export function readAnalyser(cfg: TxConfig, truth: GasPpm, rng: Rng): GasPpm {
  const n = cfg.sim.noise;
  const out = {} as Record<Gas, number>;
  for (const g of GASES) {
    const rel = n.dgaRelSigma * truth[g];
    const sigma = g === 'c2h2' ? Math.max(rel, n.c2h2FloorSigmaPpm) : rel;
    out[g] = Math.max(0, truth[g] + sigma * gaussian(rng));
  }
  return out;
}
