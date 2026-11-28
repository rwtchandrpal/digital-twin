/**
 * Live connection hook: one SSE controller per mount (closed in the effect cleanup, so React
 * StrictMode's double mount leaves one connection), dispatching into the store.
 *
 *  - snapshot → reducer snapshot
 *  - resync   → clear ring/live state, then refetch /asset (t0 changes on restart) and /state
 *  - scenario → refetch /state and replace `scenarios` (event kinds differ by origin)
 */
import { useEffect } from 'react';
import { getAsset, getState, API } from './api.js';
import { createSseController } from './sse.js';
import { useTwin } from './store.js';
import type { AlarmJson, ClockJson, DgaJson, HealthJson, StateJson, TickJson } from './types.js';

const EVENTS = [
  'snapshot',
  'tick',
  'alarm',
  'health',
  'dga',
  'scenario',
  'action',
  'clock',
  'resync',
];

async function refetchAll(): Promise<void> {
  const { dispatch, setAsset } = useTwin.getState();
  const [asset, state] = await Promise.all([getAsset(), getState()]);
  setAsset(asset);
  dispatch({ type: 'snapshot', data: state });
}

export function useLive(): void {
  useEffect(() => {
    const { dispatch, setAsset } = useTwin.getState();
    let cancelled = false;
    getAsset()
      .then((a) => {
        if (!cancelled) setAsset(a);
      })
      .catch(() => undefined);

    const ctl = createSseController({
      url: `${API}/stream`,
      factory: (u) => new EventSource(u),
      events: EVENTS,
      onState: (conn) => dispatch({ type: 'conn', conn }),
      onEvent: (type, data) => {
        switch (type) {
          case 'snapshot':
            dispatch({ type: 'snapshot', data: data as StateJson });
            break;
          case 'tick':
            dispatch({ type: 'tick', data: data as TickJson });
            break;
          case 'alarm':
            dispatch({ type: 'alarm', data: data as AlarmJson });
            break;
          case 'health':
            dispatch({ type: 'health', data: data as HealthJson });
            break;
          case 'dga':
            dispatch({ type: 'dga', data: data as DgaJson });
            break;
          case 'clock':
            dispatch({ type: 'clock', data: data as ClockJson });
            break;
          case 'action':
            dispatch({ type: 'eventsChanged' });
            break;
          case 'scenario':
            dispatch({ type: 'eventsChanged' });
            getState()
              .then((s) => dispatch({ type: 'scenarios', data: s.scenarios }))
              .catch(() => undefined);
            break;
          case 'resync':
            dispatch({ type: 'resync' });
            refetchAll().catch(() => undefined);
            break;
          default:
            break;
        }
      },
    });
    ctl.start();
    return () => {
      cancelled = true;
      ctl.stop();
    };
  }, []);
}
