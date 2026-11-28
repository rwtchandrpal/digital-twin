/**
 * Plant load (architecture §5):
 *   K(h) = base + Σ amplitude·exp(−((h − centre)/width)²)   (morning + evening peaks)
 *   ×weekendFactor on Saturday and Sunday (site local time)
 *   K = K_base · (1 + ε),  ε stationary AR(1) with σ = ar1SigmaPct %, φ per ar1RefStepMin [D]
 * A scenario load override (OVERLOAD) replaces K_base; the AR(1) term still applies.
 */
import type { TxConfig } from '@twin/domain';
import { Ar1, type Rng } from './rng.js';

const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const SEC_PER_MIN = 60;
const PCT = 100;
const HOURS_PER_DAY = 24;
/** 1970-01-01 was a Thursday; day-of-week index with Sunday = 0. */
const EPOCH_DOW = 4;
const SATURDAY = 6;
const SUNDAY = 0;
const DAYS_PER_WEEK = 7;

export interface LocalClock {
  /** Hours since local midnight, [0, 24). */
  readonly hour: number;
  readonly weekend: boolean;
}

/** Site-local hour of day and weekend flag from sim epoch ms (pure arithmetic, no Date). */
export function localClock(tsMs: number, utcOffsetMin: number): LocalClock {
  const localMs = tsMs + utcOffsetMin * MS_PER_MIN;
  const day = Math.floor(localMs / MS_PER_DAY);
  const hour = (localMs - day * MS_PER_DAY) / MS_PER_HOUR;
  const dow = (((day + EPOCH_DOW) % DAYS_PER_WEEK) + DAYS_PER_WEEK) % DAYS_PER_WEEK;
  return { hour, weekend: dow === SATURDAY || dow === SUNDAY };
}

export function profilePu(cfg: TxConfig, hour: number, weekend: boolean): number {
  const l = cfg.sim.load;
  const h = ((hour % HOURS_PER_DAY) + HOURS_PER_DAY) % HOURS_PER_DAY;
  const peak = (p: { amplitudePu: number; centreHour: number; widthH: number }): number =>
    p.amplitudePu * Math.exp(-(((h - p.centreHour) / p.widthH) ** 2));
  const k = l.basePu + peak(l.morningPeak) + peak(l.eveningPeak);
  return weekend ? k * l.weekendFactor : k;
}

/** Anything that yields the plant load (pu) for the step ending at tsMs. */
export interface LoadSource {
  next(tsMs: number, dtSec: number, overridePu: number | null): number;
}

export class LoadModel implements LoadSource {
  readonly #cfg: TxConfig;
  /** Starts in the stationary distribution, so the noise has no warm-up transient. */
  readonly #eps: Ar1;

  constructor(cfg: TxConfig, rng: Rng) {
    const l = cfg.sim.load;
    this.#cfg = cfg;
    this.#eps = new Ar1(rng, l.ar1Phi, l.ar1SigmaPct / PCT, l.ar1RefStepMin * SEC_PER_MIN);
  }

  next(tsMs: number, dtSec: number, overridePu: number | null): number {
    const eps = this.#eps.next(dtSec);
    let base = overridePu;
    if (base === null) {
      const { hour, weekend } = localClock(tsMs, this.#cfg.assumptions.site.utcOffsetMin);
      base = profilePu(this.#cfg, hour, weekend);
    }
    return Math.max(0, base * (1 + eps));
  }
}
