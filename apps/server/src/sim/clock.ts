/**
 * SimClock and the 1 Hz wall tick loop (architecture §2.3, §3.1, §8).
 *
 * SimClock owns all sim time (epoch ms). Each wall tick advances `speed` sim-seconds in
 *   n = ceil(speed / maxStepSec) substeps of dt = speed / n sim-seconds.
 * It is driven manually (tick / advance), so tests never need real timers.
 *
 * TickLoop is the ONLY code in the simulator that reads wall time (performance.now by default).
 * It is drift-corrected: tick k fires at anchor + k·period, so per-tick work does not accumulate
 * lateness. An overrun of more than one period is counted and not caught up (§8).
 */
import type { TxConfig } from '@twin/domain';

const MS_PER_SEC = 1000;

export interface SubstepPlan {
  readonly n: number;
  readonly dtSec: number;
}

export function substepPlan(speed: number, maxStepSec: number): SubstepPlan {
  if (!(speed > 0) || !(maxStepSec > 0))
    throw new Error(`invalid speed ${speed} / maxStepSec ${maxStepSec}`);
  const n = Math.ceil(speed / maxStepSec);
  return { n, dtSec: speed / n };
}

export interface SimClockOptions {
  readonly t0Ms: number;
  readonly speed: number;
  readonly speeds: readonly number[];
  readonly maxStepSec: number;
  readonly paused?: boolean;
}

export class SimClock {
  readonly speeds: readonly number[];
  readonly maxStepSec: number;
  #nowMs: number;
  #speed: number;
  #paused: boolean;

  constructor(opts: SimClockOptions) {
    this.speeds = opts.speeds;
    this.maxStepSec = opts.maxStepSec;
    this.#nowMs = opts.t0Ms;
    this.#speed = this.#checkSpeed(opts.speed);
    this.#paused = opts.paused ?? false;
  }

  static fromConfig(cfg: TxConfig, t0Ms: number, speed?: number): SimClock {
    const c = cfg.sim.clock;
    return new SimClock({
      t0Ms,
      speed: speed ?? c.defaultSpeed,
      speeds: c.speeds,
      maxStepSec: c.maxStepSec,
    });
  }

  get nowMs(): number {
    return this.#nowMs;
  }
  get speed(): number {
    return this.#speed;
  }
  get paused(): boolean {
    return this.#paused;
  }

  setSpeed(speed: number): void {
    this.#speed = this.#checkSpeed(speed);
  }

  setPaused(paused: boolean): void {
    this.#paused = paused;
  }

  plan(): SubstepPlan {
    return substepPlan(this.#speed, this.maxStepSec);
  }

  /**
   * One wall tick: n substeps; `onSubstep(dtSec, tsMs)` runs after each advance with the new
   * sim time. Returns the number of substeps run (0 while paused).
   */
  tick(onSubstep?: (dtSec: number, tsMs: number) => void): number {
    if (this.#paused) return 0;
    const { n, dtSec } = this.plan();
    for (let i = 0; i < n; i++) {
      const ts = this.advance(dtSec);
      onSubstep?.(dtSec, ts);
    }
    return n;
  }

  /** Advance by one explicit physics step (used by tick and by the seed tiers). */
  advance(dtSec: number): number {
    if (!(dtSec > 0) || dtSec > this.maxStepSec) {
      throw new Error(`step ${dtSec} s must be in (0, maxStepSec = ${this.maxStepSec}]`);
    }
    const dtMs = dtSec * MS_PER_SEC;
    if (!Number.isInteger(dtMs)) throw new Error(`step ${dtSec} s is not a whole number of ms`);
    this.#nowMs += dtMs;
    return this.#nowMs;
  }

  #checkSpeed(speed: number): number {
    if (!this.speeds.includes(speed)) {
      throw new Error(`speed ${speed} not in sim.clock.speeds [${this.speeds.join(', ')}]`);
    }
    return speed;
  }
}

// ---------------------------------------------------------------- wall tick loop

export interface TickLoopOptions {
  readonly periodMs: number;
  /** Wall clock in ms. Default: performance.now (monotonic). */
  readonly now?: () => number;
  readonly schedule?: (fn: () => void, delayMs: number) => unknown;
  readonly cancel?: (handle: unknown) => void;
}

export class TickLoop {
  readonly stats = { ticks: 0, overruns: 0 };
  readonly #onTick: () => void;
  readonly #periodMs: number;
  readonly #now: () => number;
  readonly #schedule: (fn: () => void, delayMs: number) => unknown;
  readonly #cancel: (handle: unknown) => void;
  #handle: unknown = null;
  #nextAt = 0;
  #running = false;

  constructor(onTick: () => void, opts: TickLoopOptions) {
    this.#onTick = onTick;
    this.#periodMs = opts.periodMs;
    this.#now = opts.now ?? (() => performance.now());
    this.#schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.#cancel = opts.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#nextAt = this.#now() + this.#periodMs;
    this.#arm();
  }

  stop(): void {
    this.#running = false;
    if (this.#handle !== null) this.#cancel(this.#handle);
    this.#handle = null;
  }

  #arm(): void {
    this.#handle = this.#schedule(() => this.#fire(), Math.max(0, this.#nextAt - this.#now()));
  }

  #fire(): void {
    this.#handle = null;
    if (!this.#running) return;
    this.stats.ticks++;
    this.#onTick();
    const now = this.#now();
    this.#nextAt += this.#periodMs;
    if (now > this.#nextAt) {
      // Overrun beyond one period: skip the missed ticks, re-anchor one period from now.
      this.stats.overruns++;
      this.#nextAt = now + this.#periodMs;
    }
    if (this.#running) this.#arm();
  }
}
