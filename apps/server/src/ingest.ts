/**
 * IngestAdapter (architecture §6.2, §7 [revised 28 Nov]):
 *
 *   zod validation → seed watermark → per-device reorder buffer (contiguous release, gap timeout
 *   2 s wall from the oldest held frame's arrival) → classify → apply to the twin core
 *   (in-order / buffered only, in seq order) → queue the DB write.
 *
 * Writes are queued and committed by the tick in one transaction (commit()). For seq ≤
 * lastApplied the commit's `info.changes` decides late (new row) vs duplicate (conflict); the
 * rollup is merged only when the raw insert changed a row. On a DB error the transaction rolls
 * back, `persistOk` goes false, and the same queue is retried next commit (§8).
 *
 * Time: sim time only from `simNow` (SimClock); wall time only for the reorder timeout and
 * `ingested_wall`, via the injected `nowWall`.
 */
import { z } from 'zod';
import {
  ASSET_ID,
  DGA_DEVICE_ID,
  EDGE_DEVICE_ID,
  QUALITY,
  type DgaFrame,
  type EdgeFrame,
  type Frame,
  type TxConfig,
} from '@twin/domain';
import type { DgaApplied, EdgeApplied, TwinCore } from './core/twinCore.js';
import type { DgaRow, Store } from './db.js';
import type { TelemetryRow } from './rollup.js';

const MS_PER_SEC = 1000;

export interface IngestStats {
  accepted: number;
  duplicates: number;
  reordered: number;
  late: number;
  buffered: number;
  rejected: number;
  gaps: number;
}

export type Arrival = 'in_order' | 'buffered' | 'late';

export interface AppliedFrame {
  readonly frame: Frame;
  readonly out: EdgeApplied | DgaApplied | null;
  readonly arrival: Arrival;
}

export interface IngestDeps {
  readonly cfg: TxConfig;
  readonly store: Store;
  readonly core: TwinCore;
  readonly simNow: () => number;
  readonly nowWall: () => number;
  /** Called for every frame applied to the core (tick aggregation, SSE). */
  readonly onApplied?: (a: AppliedFrame) => void;
}

interface Held {
  readonly frame: Frame;
  readonly arrivedWall: number;
}

/** A queued write; returns an after-commit hook (counters), or undefined. */
type Write = () => (() => void) | undefined;

export function frameSchema(cfg: TxConfig) {
  const b = cfg.quality.rangeBounds;
  const range = (r: { min: number; max: number }) => z.number().finite().min(r.min).max(r.max);
  const gas = range(b.gasPpm);
  const common = {
    v: z.literal(1),
    assetId: z.literal(ASSET_ID),
    seq: z.number().int().positive(),
    eventTs: z.number().int(),
    buffered: z.boolean().optional(),
  };
  const edge = z.strictObject({
    ...common,
    kind: z.literal('edge'),
    deviceId: z.literal(EDGE_DEVICE_ID),
    ch: z.strictObject({
      ambient_c: range(b.ambientC),
      load_pu: range(b.loadPu),
      top_oil_c: range(b.temperatureC),
      hotspot_fo_c: range(b.temperatureC),
      fan_cmd: z.union([z.literal(0), z.literal(1)]),
      pd_max_pc: range(b.pdMaxPc),
      pd_rate_pps: range(b.pdRatePps),
    }),
  });
  const dga = z.strictObject({
    ...common,
    kind: z.literal('dga'),
    deviceId: z.literal(DGA_DEVICE_ID),
    ppm: z.strictObject({
      h2: gas,
      ch4: gas,
      c2h6: gas,
      c2h4: gas,
      c2h2: gas,
      co: gas,
      co2: range(b.co2Ppm),
    }),
  });
  return z.discriminatedUnion('kind', [edge, dga]);
}

export class Ingest {
  readonly stats: IngestStats = {
    accepted: 0,
    duplicates: 0,
    reordered: 0,
    late: 0,
    buffered: 0,
    rejected: 0,
    gaps: 0,
  };
  persistOk = true;
  readonly #d: IngestDeps;
  readonly #schema: ReturnType<typeof frameSchema>;
  readonly #futureMs: number;
  readonly #timeoutWallMs: number;
  readonly #capPerDevice: number;
  readonly #watermark = new Map<string, number>();
  readonly #lastApplied = new Map<string, number>();
  readonly #held = new Map<string, Map<number, Held>>();
  #queue: Write[] = [];

  constructor(deps: IngestDeps) {
    this.#d = deps;
    this.#schema = frameSchema(deps.cfg);
    this.#futureMs = deps.cfg.quality.rangeBounds.futureToleranceS * MS_PER_SEC;
    this.#timeoutWallMs = deps.cfg.buffers.reorderTimeoutWallS * MS_PER_SEC;
    this.#capPerDevice = deps.cfg.buffers.reorderPerDevice;
  }

  setWatermark(deviceId: string, seq: number): void {
    this.#watermark.set(deviceId, seq);
  }

  watermark(deviceId: string): number {
    return this.#watermark.get(deviceId) ?? 0;
  }

  lastApplied(deviceId: string): number {
    return this.#lastApplied.get(deviceId) ?? 0;
  }

  get pendingWrites(): number {
    return this.#queue.length;
  }

  receive(raw: unknown): void {
    const parsed = this.#schema.safeParse(raw);
    if (!parsed.success) {
      this.stats.rejected++;
      return;
    }
    const f = parsed.data as Frame;
    if (f.eventTs > this.#d.simNow() + this.#futureMs) {
      this.stats.rejected++;
      return;
    }
    const dev = f.deviceId;
    if (f.seq <= this.watermark(dev)) {
      this.stats.duplicates++;
      return;
    }
    const last = this.lastApplied(dev);
    if (f.seq <= last) {
      this.#queueWrite(f, 'late', null);
      return;
    }
    const held = this.#heldOf(dev);
    if (held.has(f.seq)) {
      this.stats.duplicates++;
      return;
    }
    if (f.seq === last + 1) {
      this.#apply(f);
      this.#drain(dev, true);
      return;
    }
    held.set(f.seq, { frame: f, arrivedWall: this.#d.nowWall() });
    if (held.size > this.#capPerDevice) this.#skipGap(dev); // §8 bounded buffer
  }

  /** Release gaps whose oldest held frame has waited longer than the reorder timeout (§7.2). */
  flushReorderBuffers(): void {
    const now = this.#d.nowWall();
    for (const [dev, held] of this.#held) {
      while (held.size > 0) {
        let oldest = Infinity;
        for (const h of held.values()) oldest = Math.min(oldest, h.arrivedWall);
        if (!(now - oldest > this.#timeoutWallMs)) break;
        this.#skipGap(dev);
      }
    }
  }

  /** Commit queued writes in one transaction. On error: roll back, keep the queue, persistOk=false. */
  commit(): boolean {
    if (this.#queue.length === 0) return true;
    const queue = this.#queue;
    try {
      const after = this.#d.store.transaction(() => {
        const hooks: (() => void)[] = [];
        for (const w of queue) {
          const h = w();
          if (h) hooks.push(h);
        }
        return hooks;
      });
      this.#queue = [];
      for (const h of after) h();
      this.persistOk = true;
      return true;
    } catch {
      this.persistOk = false;
      return false;
    }
  }

  /** Queue a non-frame write (alarms, HI, scenarios) into the same tick transaction. */
  enqueue(fn: () => void): void {
    this.#queue.push(() => {
      fn();
      return undefined;
    });
  }

  // -------------------------------------------------------------- internals

  #heldOf(dev: string): Map<number, Held> {
    let m = this.#held.get(dev);
    if (m === undefined) {
      m = new Map();
      this.#held.set(dev, m);
    }
    return m;
  }

  /** Skip the gap before the lowest held seq: apply it, then drain contiguous successors. */
  #skipGap(dev: string): void {
    const held = this.#heldOf(dev);
    if (held.size === 0) return;
    const lowest = Math.min(...held.keys());
    const h = held.get(lowest) as Held;
    held.delete(lowest);
    this.stats.gaps++;
    this.#apply(h.frame);
    this.#drain(dev, false);
  }

  /** Apply held frames that are now contiguous with lastApplied. */
  #drain(dev: string, filledGap: boolean): void {
    const held = this.#heldOf(dev);
    for (;;) {
      const next = held.get(this.lastApplied(dev) + 1);
      if (next === undefined) return;
      held.delete(next.frame.seq);
      if (filledGap) this.stats.reordered++;
      this.#apply(next.frame);
    }
  }

  #apply(f: Frame): void {
    const retrospective = f.buffered === true;
    const out = this.#d.core.apply(f, { retrospective });
    this.#lastApplied.set(f.deviceId, f.seq);
    const arrival: Arrival = retrospective ? 'buffered' : 'in_order';
    this.#queueWrite(f, arrival, out);
    this.#d.onApplied?.({ frame: f, out, arrival });
  }

  #queueWrite(f: Frame, arrival: Arrival, out: EdgeApplied | DgaApplied | null): void {
    const wall = this.#d.nowWall();
    const store = this.#d.store;
    const stats = this.stats;
    const isNew = (fresh: boolean): (() => void) =>
      fresh
        ? () => {
            stats.accepted++;
            if (arrival === 'late') stats.late++;
            if (arrival === 'buffered') stats.buffered++;
          }
        : () => {
            stats.duplicates++;
          };
    if (f.kind === 'edge') {
      const row = telemetryRow(f, arrival, out as EdgeApplied | null, wall);
      this.#queue.push(() => isNew(store.insertTelemetry(row)));
    } else {
      const row = dgaRow(f, arrival, out as DgaApplied | null);
      this.#queue.push(() => isNew(store.insertDga(row)));
    }
  }
}

export function telemetryRow(
  f: EdgeFrame,
  arrival: Arrival,
  out: EdgeApplied | null,
  ingestedWall: number,
): TelemetryRow {
  const ch = f.ch;
  let quality = 0;
  if (out === null) quality = arrival === 'late' ? QUALITY.UNSCORED : 0;
  else for (const q of Object.values(out.quality)) quality |= q;
  return {
    asset_id: f.assetId,
    ts: f.eventTs,
    device_id: f.deviceId,
    seq: f.seq,
    ambient_c: ch.ambient_c,
    load_pu: ch.load_pu,
    top_oil_c: ch.top_oil_c,
    hotspot_fo_c: ch.hotspot_fo_c,
    fan_cmd: ch.fan_cmd,
    pd_max_pc: ch.pd_max_pc,
    pd_rate_pps: ch.pd_rate_pps,
    hotspot_model_c: out?.model.hotSpotC ?? null,
    top_oil_model_c: out?.model.topOilC ?? null,
    residual_k: out?.residualK ?? null,
    ageing_v: out?.ageingV ?? null,
    lol_h: out?.lolH ?? null,
    quality,
    arrival,
    ingested_wall: ingestedWall,
  };
}

/** TDCG = H₂ + CH₄ + C₂H₆ + C₂H₄ + C₂H₂ + CO (IEEE C57.104 definition). */
export function dgaRow(f: DgaFrame, arrival: Arrival, out: DgaApplied | null): DgaRow {
  const p = f.ppm;
  return {
    asset_id: f.assetId,
    ts: f.eventTs,
    device_id: f.deviceId,
    seq: f.seq,
    h2: p.h2,
    ch4: p.ch4,
    c2h6: p.c2h6,
    c2h4: p.c2h4,
    c2h2: p.c2h2,
    co: p.co,
    co2: p.co2,
    tdcg: out === null ? null : p.h2 + p.ch4 + p.c2h6 + p.c2h4 + p.c2h2 + p.co,
    status: out?.status ?? null,
    gated: out !== null && out.zone !== null ? 1 : 0,
    duval_zone: out?.zone ?? null,
    duval_cum_json: out === null ? null : JSON.stringify(out.duval.cumulative),
    duval_inc_json: out?.duval.incremental ? JSON.stringify(out.duval.incremental) : null,
    co2_co: out?.co2co.ratio ?? null,
    rates_json: out === null ? null : JSON.stringify(out.rates),
    arrival,
  };
}
