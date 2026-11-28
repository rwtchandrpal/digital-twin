/**
 * Chaos transport (architecture §5 "Chaos transport", §7.2), between the devices and ingest.
 *
 * Per frame, when enabled (three uniforms + one for the late delay, always drawn, from the chaos
 * stream only, so enabling chaos never changes the physics sequence):
 *   late    (p = lateRate):    held lateDelayTicks.min–max wall ticks (beyond the 2 s window)
 *   reorder (p = reorderRate): held reorderDelayTicks wall ticks
 *   dup     (p = dupRate):     a second copy delivered right after the frame (same delay)
 * Held frames are released by endTick(), after that tick's own frames, so a 1-tick delay really
 * lands behind the next tick's frames even at ×60 (one frame per tick).
 *
 * Outage: a one-shot window [start, start + N sim-min) during which the uplink is down; the
 * devices buffer (DeviceUplink). Independent of `enabled`.
 */
import type { Frame, TxConfig } from '@twin/domain';
import type { Rng } from './rng.js';

const MS_PER_MIN = 60_000;

export interface ChaosSettings {
  readonly enabled: boolean;
  readonly dupRate: number;
  readonly reorderRate: number;
  readonly reorderDelayTicks: number;
  readonly lateRate: number;
  readonly lateDelayTicksMin: number;
  readonly lateDelayTicksMax: number;
}

export function chaosDefaults(cfg: TxConfig): ChaosSettings {
  const c = cfg.sim.chaos;
  return {
    enabled: false,
    dupRate: c.dupRate,
    reorderRate: c.reorderRate,
    reorderDelayTicks: c.reorderDelayTicks,
    lateRate: c.lateRate,
    lateDelayTicksMin: c.lateDelayTicks.min,
    lateDelayTicksMax: c.lateDelayTicks.max,
  };
}

export interface ChaosStats {
  sent: number;
  delivered: number;
  duplicated: number;
  reordered: number;
  late: number;
}

interface Held {
  readonly releaseTick: number;
  readonly order: number;
  readonly frame: Frame;
}

export class ChaosTransport {
  readonly stats: ChaosStats = { sent: 0, delivered: 0, duplicated: 0, reordered: 0, late: 0 };
  readonly #rng: Rng;
  readonly #deliver: (f: Frame) => void;
  #settings: ChaosSettings;
  #tick = 0;
  #order = 0;
  #held: Held[] = [];
  #outage: { startMs: number; endMs: number } | null = null;

  constructor(settings: ChaosSettings, rng: Rng, deliver: (f: Frame) => void) {
    this.#settings = validate(settings);
    this.#rng = rng;
    this.#deliver = deliver;
  }

  get settings(): ChaosSettings {
    return this.#settings;
  }

  get inFlight(): number {
    return this.#held.length;
  }

  get outage(): { readonly startMs: number; readonly endMs: number } | null {
    return this.#outage;
  }

  configure(patch: Partial<ChaosSettings>): void {
    this.#settings = validate({ ...this.#settings, ...patch });
  }

  startOutage(nowMs: number, minutes: number): void {
    if (!(minutes > 0)) throw new RangeError(`outage minutes ${minutes} must be > 0`);
    this.#outage = { startMs: nowMs, endMs: nowMs + minutes * MS_PER_MIN };
  }

  linkUp(nowMs: number): boolean {
    const o = this.#outage;
    return o === null || nowMs < o.startMs || nowMs >= o.endMs;
  }

  send(frame: Frame): void {
    this.stats.sent++;
    const s = this.#settings;
    if (!s.enabled) {
      this.#out(frame);
      return;
    }
    const uLate = this.#rng();
    const uReorder = this.#rng();
    const uDup = this.#rng();
    const uDelay = this.#rng();
    let delay = 0;
    if (uLate < s.lateRate) {
      const span = s.lateDelayTicksMax - s.lateDelayTicksMin + 1;
      delay = s.lateDelayTicksMin + Math.min(span - 1, Math.floor(uDelay * span));
      this.stats.late++;
    } else if (uReorder < s.reorderRate) {
      delay = s.reorderDelayTicks;
      this.stats.reordered++;
    }
    const dup = uDup < s.dupRate;
    if (dup) this.stats.duplicated++;
    const copies = dup ? 2 : 1;
    for (let i = 0; i < copies; i++) {
      if (delay === 0) this.#out(frame);
      else this.#held.push({ releaseTick: this.#tick + delay, order: this.#order++, frame });
    }
  }

  /** End of a wall tick: release held frames that are due, in send order. */
  endTick(): void {
    const due = this.#held.filter((h) => h.releaseTick <= this.#tick);
    if (due.length > 0) {
      this.#held = this.#held.filter((h) => h.releaseTick > this.#tick);
      due.sort((a, b) => a.releaseTick - b.releaseTick || a.order - b.order);
      for (const h of due) this.#out(h.frame);
    }
    this.#tick++;
  }

  /** Release everything still held (end of a run / tests). */
  drain(): void {
    const all = this.#held.sort((a, b) => a.releaseTick - b.releaseTick || a.order - b.order);
    this.#held = [];
    for (const h of all) this.#out(h.frame);
  }

  #out(f: Frame): void {
    this.stats.delivered++;
    this.#deliver(f);
  }
}

function validate(s: ChaosSettings): ChaosSettings {
  for (const k of ['dupRate', 'reorderRate', 'lateRate'] as const) {
    if (!(s[k] >= 0 && s[k] <= 1)) throw new RangeError(`chaos ${k} ${s[k]} must be in [0, 1]`);
  }
  if (
    !(s.reorderDelayTicks >= 1) ||
    !(s.lateDelayTicksMin >= 1) ||
    s.lateDelayTicksMax < s.lateDelayTicksMin
  ) {
    throw new RangeError('chaos delays must be ≥ 1 tick with min ≤ max');
  }
  return s;
}
