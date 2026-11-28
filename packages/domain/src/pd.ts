/**
 * Partial discharge: learned baseline, ratio ρ and the H₂ correlation finding (architecture §4.5).
 *
 *   baseline = median of the meanWindowH means of pd_max over seeded days [fromDay, toDay)
 *              (learned at boot, not configured: online PD cannot be calibrated to absolute pC)
 *   ρ        = mean over (now − ratioMeanWindowH, now] of pd_max / baseline
 *   PD_CONFIRMED_BY_H2 = ρ ≥ PD.LEVEL warning setpoint  AND  H₂ slope > dga H₂ rate limit
 *
 * Pure apart from the small PdBaseline accumulator. Timestamps are sim-time epoch ms.
 */
import type { TxConfig } from './config.js';
import { mean, median } from './stats.js';

export type PdConfig = TxConfig['pd'];

export interface PdSample {
  readonly tsMs: number;
  readonly pdMaxPc: number;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** Bucketed means over [fromMs, toMs), buckets of meanWindowMs aligned to fromMs. */
class BucketMeans {
  private readonly buckets = new Map<number, { sum: number; n: number }>();
  constructor(
    readonly fromMs: number,
    readonly toMs: number,
    private readonly meanWindowMs: number,
  ) {}

  add(tsMs: number, value: number): void {
    if (tsMs < this.fromMs || tsMs >= this.toMs || !Number.isFinite(value)) return;
    const idx = Math.floor((tsMs - this.fromMs) / this.meanWindowMs);
    const b = this.buckets.get(idx);
    if (b === undefined) this.buckets.set(idx, { sum: value, n: 1 });
    else {
      b.sum += value;
      b.n += 1;
    }
  }

  medianOfMeans(): number | null {
    return median([...this.buckets.values()].map((b) => b.sum / b.n));
  }
}

/** Median of bucket means over [fromMs, toMs); empty buckets are skipped; null if no data. */
export function pdBaseline(
  samples: readonly PdSample[],
  fromMs: number,
  toMs: number,
  meanWindowMs: number,
): number | null {
  const acc = new BucketMeans(fromMs, toMs, meanWindowMs);
  for (const s of samples) acc.add(s.tsMs, s.pdMaxPc);
  return acc.medianOfMeans();
}

/** Learner for the boot-time PD baseline: window [boot + fromDay, boot + toDay) from config. */
export class PdBaseline {
  readonly fromMs: number;
  readonly toMs: number;
  private readonly acc: BucketMeans;

  constructor(bootMs: number, cfg: PdConfig) {
    this.fromMs = bootMs + cfg.baseline.fromDay * MS_PER_DAY;
    this.toMs = bootMs + cfg.baseline.toDay * MS_PER_DAY;
    this.acc = new BucketMeans(this.fromMs, this.toMs, cfg.baseline.meanWindowH * MS_PER_HOUR);
  }

  /** Samples outside the baseline window are ignored. */
  add(tsMs: number, pdMaxPc: number): void {
    this.acc.add(tsMs, pdMaxPc);
  }

  value(): number | null {
    return this.acc.medianOfMeans();
  }
}

/** ρ = mean pd_max over (now − ratioMeanWindowH, now] / baseline; null without data or baseline. */
export function pdRatio(
  samples: readonly PdSample[],
  nowMs: number,
  baselinePc: number | null,
  cfg: PdConfig,
): number | null {
  if (baselinePc === null || !(baselinePc > 0)) return null;
  const fromMs = nowMs - cfg.ratioMeanWindowH * MS_PER_HOUR;
  const m = mean(samples.filter((s) => s.tsMs > fromMs && s.tsMs <= nowMs).map((s) => s.pdMaxPc));
  return m === null ? null : m / baselinePc;
}

/** PD warning setpoint (ρ) from the PD.LEVEL rule ladder. */
function pdWarningSetpoint(cfg: TxConfig): number {
  const rule = cfg.alarms.rules.find((r) => r.id === 'PD.LEVEL');
  const sp = rule?.ladder.find((l) => l.severity === 'warning')?.setpoint;
  if (sp === undefined) throw new Error('config: PD.LEVEL rule has no warning setpoint');
  return sp;
}

/** Finding PD_CONFIRMED_BY_H2: ρ ≥ PD warning setpoint AND H₂ OLS slope > H₂ rate limit. */
export function pdConfirmedByH2(
  rho: number | null,
  h2SlopePerDay: number | null,
  cfg: TxConfig,
): boolean {
  if (rho === null || h2SlopePerDay === null) return false;
  return rho >= pdWarningSetpoint(cfg) && h2SlopePerDay > cfg.dga.rate.limitsPpmPerDay.h2;
}
