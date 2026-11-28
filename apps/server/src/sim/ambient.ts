/**
 * Ambient (architecture §1.1 A3): mean ± daily amplitude, cosine peaking at ambientPeakHour
 * (site local time), plus an additive AR(1) weather perturbation (sim.ambient) [D].
 */
import type { TxConfig } from '@twin/domain';
import { localClock } from './load.js';
import { Ar1, type Rng } from './rng.js';

const HOURS_PER_DAY = 24;
const SEC_PER_MIN = 60;

export function a3AmbientC(cfg: TxConfig, hour: number): number {
  const s = cfg.assumptions.site;
  return (
    s.ambientMeanC +
    s.ambientDailyAmplitudeK * Math.cos((2 * Math.PI * (hour - s.ambientPeakHour)) / HOURS_PER_DAY)
  );
}

export interface AmbientSource {
  next(tsMs: number, dtSec: number): number;
}

export class AmbientModel implements AmbientSource {
  readonly #cfg: TxConfig;
  readonly #dev: Ar1;

  constructor(cfg: TxConfig, rng: Rng) {
    const a = cfg.sim.ambient;
    this.#cfg = cfg;
    this.#dev = new Ar1(rng, a.ar1Phi, a.ar1SigmaC, a.ar1RefStepMin * SEC_PER_MIN);
  }

  next(tsMs: number, dtSec: number): number {
    const dev = this.#dev.next(dtSec);
    const { hour } = localClock(tsMs, this.#cfg.assumptions.site.utcOffsetMin);
    return a3AmbientC(this.#cfg, hour) + dev;
  }
}
