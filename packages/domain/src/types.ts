/**
 * Ingest message contracts (architecture §6.1). Shared by the simulator devices (P4), the ingest
 * pipeline (P5) and the web app. Validation bounds (§6.2) live in config.quality.rangeBounds.
 *
 * All timestamps are sim-time epoch ms (SimClock), never wall time.
 */

export type EpochMs = number;

export const ASSET_ID = 'TX-01' as const;
export const EDGE_DEVICE_ID = 'edge-1' as const;
export const DGA_DEVICE_ID = 'dga-1' as const;
export type DeviceId = typeof EDGE_DEVICE_ID | typeof DGA_DEVICE_ID;

export interface EdgeChannels {
  readonly ambient_c: number;
  readonly load_pu: number;
  readonly top_oil_c: number;
  /** Fibre-optic measured hot spot. */
  readonly hotspot_fo_c: number;
  readonly fan_cmd: 0 | 1;
  readonly pd_max_pc: number;
  readonly pd_rate_pps: number;
}

export interface EdgeFrame {
  readonly v: 1;
  readonly kind: 'edge';
  readonly assetId: typeof ASSET_ID;
  readonly deviceId: typeof EDGE_DEVICE_ID;
  /** Monotonic per device; the ordering authority. */
  readonly seq: number;
  /** Sampling time at the edge (sim clock). */
  readonly eventTs: EpochMs;
  /** True when flushed after an outage. */
  readonly buffered?: boolean;
  readonly ch: EdgeChannels;
}

export interface DgaPpm {
  readonly h2: number;
  readonly ch4: number;
  readonly c2h6: number;
  readonly c2h4: number;
  readonly c2h2: number;
  readonly co: number;
  readonly co2: number;
}

export interface DgaFrame {
  readonly v: 1;
  readonly kind: 'dga';
  readonly assetId: typeof ASSET_ID;
  readonly deviceId: typeof DGA_DEVICE_ID;
  readonly seq: number;
  readonly eventTs: EpochMs;
  readonly buffered?: boolean;
  readonly ppm: DgaPpm;
}

export type Frame = EdgeFrame | DgaFrame;
