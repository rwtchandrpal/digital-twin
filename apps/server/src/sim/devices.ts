/**
 * Simulated field devices (architecture §2.2, §6.1, A5):
 *  - edge-1: one EdgeFrame per physics substep, seq++ (monotonic, the ordering authority).
 *  - dga-1: one DgaFrame every sim.clock.dgaPeriodMin of sim time, on the grid t0 + k·period.
 *  - DeviceUplink: while the link is down (chaos outage) frames are held; on the first send
 *    after the link returns they are flushed in seq order with buffered: true (IEC 61850
 *    buffered-report style), followed by the live frame.
 */
import {
  ASSET_ID,
  DGA_DEVICE_ID,
  EDGE_DEVICE_ID,
  type DgaFrame,
  type DgaPpm,
  type EdgeChannels,
  type EdgeFrame,
  type Frame,
} from '@twin/domain';

export class EdgeDevice {
  #seq = 0;

  sample(tsMs: number, ch: EdgeChannels): EdgeFrame {
    return {
      v: 1,
      kind: 'edge',
      assetId: ASSET_ID,
      deviceId: EDGE_DEVICE_ID,
      seq: ++this.#seq,
      eventTs: tsMs,
      ch,
    };
  }
}

export class DgaDevice {
  readonly #periodMs: number;
  #nextDueMs: number;
  #seq = 0;

  constructor(t0Ms: number, periodMs: number) {
    this.#periodMs = periodMs;
    this.#nextDueMs = t0Ms + periodMs;
  }

  /** True once per period: the first step ending at or after the next grid point. */
  due(tsMs: number): boolean {
    if (tsMs < this.#nextDueMs) return false;
    while (this.#nextDueMs <= tsMs) this.#nextDueMs += this.#periodMs;
    return true;
  }

  sample(tsMs: number, ppm: DgaPpm): DgaFrame {
    return {
      v: 1,
      kind: 'dga',
      assetId: ASSET_ID,
      deviceId: DGA_DEVICE_ID,
      seq: ++this.#seq,
      eventTs: tsMs,
      ppm,
    };
  }
}

export class DeviceUplink<F extends Frame = Frame> {
  readonly #held: F[] = [];

  get bufferedCount(): number {
    return this.#held.length;
  }

  /** Frames to transmit now for this freshly sampled frame. */
  emit(frame: F, linkUp: boolean): F[] {
    if (!linkUp) {
      this.#held.push(frame);
      return [];
    }
    if (this.#held.length === 0) return [frame];
    const flushed = this.#held.splice(0).map((f) => ({ ...f, buffered: true }));
    return [...flushed, frame];
  }
}
