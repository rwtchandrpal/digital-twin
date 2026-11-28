/** REST client for `/api/v1` (architecture §6.4 [revised 28 Nov]). Same-origin (Vite proxies in dev). */
import type { AssetJson, ClockJson, DgaJson, StateJson, TelemetryJson } from './types.js';

export const API = '/api/v1';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      msg = body.error?.message ?? msg;
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, msg);
  }
  return (await res.json()) as T;
}

const qs = (o: Record<string, string | number>): string =>
  new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();

export const getAsset = (): Promise<AssetJson> => json('/asset');
export const getState = (): Promise<StateJson> => json('/state');

export const getTelemetry = (
  from: number,
  to: number,
  channels: readonly string[],
  maxPoints = 1500,
): Promise<TelemetryJson> =>
  json(
    `/telemetry?${qs({ from: Math.floor(from), to: Math.ceil(to), channels: channels.join(','), maxPoints })}`,
  );

export const getDga = (from: number, to: number): Promise<DgaJson[]> =>
  json(`/dga?${qs({ from: Math.floor(from), to: Math.ceil(to) })}`);

export interface EventsJson {
  alarms: unknown[];
  scenarios: {
    id: number;
    type: string;
    ts_start: number;
    ts_end: number | null;
    severity?: number;
  }[];
  actions: unknown[];
}
export const getEvents = (from: number, to: number): Promise<EventsJson> =>
  json(`/events?${qs({ from: Math.floor(from), to: Math.ceil(to) })}`);

export const postClock = (body: { speed?: number; paused?: boolean }): Promise<ClockJson> =>
  json('/sim/clock', { method: 'POST', body: JSON.stringify(body) });
