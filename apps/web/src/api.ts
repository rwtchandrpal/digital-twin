/** REST client for `/api/v1` (architecture §6.4 [revised 28 Nov]). Same-origin (Vite proxies in dev). */
import type { ControlBody } from './alarmTable.js';
import type { EventsBody } from './markers.js';
import type { ScenarioBody } from './scenarioCards.js';
import type {
  AlarmJson,
  AssetJson,
  ChaosJson,
  ClockJson,
  DgaJson,
  IngestStatsJson,
  PlaybackStateJson,
  StateJson,
  TelemetryJson,
} from './types.js';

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

export const getEvents = (from: number, to: number): Promise<EventsBody> =>
  json(`/events?${qs({ from: Math.floor(from), to: Math.ceil(to) })}`);

export const postClock = (body: { speed?: number; paused?: boolean }): Promise<ClockJson> =>
  json('/sim/clock', { method: 'POST', body: JSON.stringify(body) });

export const getAlarms = (q: { state: 'active' | 'all'; from?: number; to?: number }) =>
  json<AlarmJson[]>(
    `/alarms?${qs(Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined)) as Record<string, string | number>)}`,
  );

export const postAck = (id: number, by = 'operator'): Promise<AlarmJson> =>
  json(`/alarms/${id}/ack`, { method: 'POST', body: JSON.stringify({ by }) });

export const getPlayback = (at: number, signal?: AbortSignal): Promise<PlaybackStateJson> =>
  json(`/playback/state?${qs({ at: Math.round(at) })}`, signal ? { signal } : undefined);

export const postScenario = (body: ScenarioBody): Promise<{ id: number }> =>
  json('/sim/scenarios', { method: 'POST', body: JSON.stringify(body) });

export const deleteScenario = (id: number): Promise<unknown> =>
  json(`/sim/scenarios/${id}`, { method: 'DELETE' });

export const getChaos = (): Promise<ChaosJson> => json('/sim/chaos');

export const postChaos = (body: {
  enabled?: boolean;
  dupRate?: number;
  reorderRate?: number;
  lateRate?: number;
  outageMin?: number;
}): Promise<ChaosJson> => json('/sim/chaos', { method: 'POST', body: JSON.stringify(body) });

export const postControl = (body: ControlBody | { type: 'CLEAR' }): Promise<unknown> =>
  json('/control/actions', { method: 'POST', body: JSON.stringify(body) });

export const getStats = (): Promise<IngestStatsJson> => json('/stats/ingest');
