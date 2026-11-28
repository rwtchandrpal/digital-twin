/**
 * Plant partial-discharge process (architecture §4.5, simulation side):
 *   pd_max  = medianPc · medianMult · exp(logSigma·z1) · (burst ? pdMaxMultiplier : 1)  [pC]
 *   pd_rate = pulseRatePps · rateMult · exp(logSigma·z2)                                 [pps]
 *   noise bursts start with p = 1 − (1 − probPerSimHour)^(dtH), last U[min, max] sim-min.
 * Four uniforms per step (one Box–Muller pair for z1/z2, burst start, burst duration), always drawn.
 * The pulse rate reuses logSigma for its scatter [D].
 */
import type { TxConfig } from '@twin/domain';
import { NormalSource, type Rng } from './rng.js';

const SEC_PER_HOUR = 3600;
const SEC_PER_MIN = 60;

export interface PdActivity {
  readonly medianMult: number;
  readonly rateMult: number;
}

export interface PdReading {
  readonly pdMaxPc: number;
  readonly pdRatePps: number;
}

export class PdProcess {
  readonly #cfg: TxConfig;
  readonly #rng: Rng;
  readonly #normal: NormalSource;
  #burstLeftSec = 0;
  #pStepDtSec = Number.NaN;
  #pStep = 0;

  constructor(cfg: TxConfig, rng: Rng) {
    this.#cfg = cfg;
    this.#rng = rng;
    this.#normal = new NormalSource(rng);
  }

  get bursting(): boolean {
    return this.#burstLeftSec > 0;
  }

  next(dtSec: number, act: PdActivity): PdReading {
    const s = this.#cfg.pd.sim;
    const r = this.#rng;
    // Fixed draw order: z1 and z2 (one Box–Muller pair), burst start, burst duration.
    const z1 = this.#normal.next();
    const z2 = this.#normal.next();
    const uStart = r();
    const uDur = r();

    if (this.#burstLeftSec > 0) {
      this.#burstLeftSec -= dtSec;
    } else {
      if (dtSec !== this.#pStepDtSec) {
        this.#pStepDtSec = dtSec;
        this.#pStep = 1 - (1 - s.noiseBurst.probPerSimHour) ** (dtSec / SEC_PER_HOUR);
      }
      if (uStart < this.#pStep) {
        const d = s.noiseBurst.durationMin;
        this.#burstLeftSec = (d.min + uDur * (d.max - d.min)) * SEC_PER_MIN;
      }
    }
    const burst = this.#burstLeftSec > 0 ? s.noiseBurst.pdMaxMultiplier : 1;
    return {
      pdMaxPc: s.medianPc * act.medianMult * Math.exp(s.logSigma * z1) * burst,
      pdRatePps: s.pulseRatePps * act.rateMult * Math.exp(s.logSigma * z2),
    };
  }
}
