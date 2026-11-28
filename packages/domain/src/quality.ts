/**
 * Per-channel data quality (architecture §4.6, DECISIONS 28 Nov "P3 data-quality rules").
 *
 * - Spike: |θ − θref| > maxDeltaKPerMin × max(1, dtMin). θref = the last non-spike sample;
 *   dtMin = time since the previous sample. After rebaselineSamples consecutive spikes, the
 *   last one becomes θref (a real step is accepted).
 * - Stuck: the value has been identical for ≥ windowSamples consecutive samples AND the load
 *   moved > minLoadChangePu (max − min) over that whole identical run.
 * - Stale: now − lastApplied > max(periodMultiplier × period, (reorderTimeout + latency) × speed).
 *
 * Pure: every timestamp is sim-time epoch ms passed in; speed and period are parameters.
 */
import type { TxConfig } from './config.js';

const MS_PER_SEC = 1000;
const MS_PER_MIN = 60_000;

/** Quality bitmask for `telemetry.quality`. */
/** UNSCORED: a late row that never passed the stateful detectors (§4.6 [revised 28 Nov]). */
export const QUALITY = Object.freeze({ SPIKE: 1, STUCK: 2, UNSCORED: 4 });

export class SpikeDetector {
  private readonly maxDeltaKPerMin: number;
  private readonly rebaselineSamples: number;
  private refC: number | null = null;
  private prevTsMs: number | null = null;
  private consecutive = 0;

  constructor(cfg: TxConfig) {
    this.maxDeltaKPerMin = cfg.quality.spike.maxDeltaKPerMin;
    this.rebaselineSamples = cfg.quality.spike.rebaselineSamples;
  }

  /** true when this sample is a spike. */
  check(tsMs: number, valueC: number): boolean {
    const prevTsMs = this.prevTsMs;
    this.prevTsMs = tsMs;
    if (this.refC === null || prevTsMs === null) {
      this.refC = valueC;
      return false;
    }
    const dtMin = (tsMs - prevTsMs) / MS_PER_MIN;
    const allowedK = this.maxDeltaKPerMin * Math.max(1, dtMin);
    if (Math.abs(valueC - this.refC) > allowedK) {
      this.consecutive++;
      if (this.consecutive >= this.rebaselineSamples) {
        this.refC = valueC;
        this.consecutive = 0;
      }
      return true;
    }
    this.refC = valueC;
    this.consecutive = 0;
    return false;
  }
}

export class StuckDetector {
  private readonly windowSamples: number;
  private readonly minLoadChangePu: number;
  private value: number | null = null;
  private run = 0;
  private loadMin = Infinity;
  private loadMax = -Infinity;

  constructor(cfg: TxConfig) {
    this.windowSamples = cfg.quality.stuck.windowSamples;
    this.minLoadChangePu = cfg.quality.stuck.minLoadChangePu;
  }

  /** true when the channel is stuck at this sample. */
  check(value: number, loadPu: number): boolean {
    if (this.value === value) {
      this.run++;
    } else {
      this.value = value;
      this.run = 1;
      this.loadMin = Infinity;
      this.loadMax = -Infinity;
    }
    this.loadMin = Math.min(this.loadMin, loadPu);
    this.loadMax = Math.max(this.loadMax, loadPu);
    return this.run >= this.windowSamples && this.loadMax - this.loadMin > this.minLoadChangePu;
  }
}

/** Stale threshold in sim ms for a stream with sample period `periodSimMs` at `speed`. */
export function staleThresholdMs(periodSimMs: number, speed: number, cfg: TxConfig): number {
  const s = cfg.quality.stale;
  const floorWallS = cfg.buffers.reorderTimeoutWallS + s.transportLatencyWallS;
  return Math.max(s.periodMultiplier * periodSimMs, floorWallS * speed * MS_PER_SEC);
}

/** Stale when nothing was ever applied, or now − lastApplied > threshold (strict). */
export function isStale(
  lastAppliedMs: number | null,
  nowSimMs: number,
  thresholdMs: number,
): boolean {
  return lastAppliedMs === null || nowSimMs - lastAppliedMs > thresholdMs;
}
