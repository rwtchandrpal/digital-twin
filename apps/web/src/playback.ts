/**
 * Playback controller (glue, not pure): one pacer for the whole page, dispatching into the store.
 * The live SSE stream keeps running underneath (architecture §6.5/§9.5 [revised 28 Nov], P7
 * decision 3): entering and leaving playback only switch the view, nothing is refetched.
 */
import { getPlayback } from './api.js';
import { createPacer } from './pacer.js';
import { entryAt } from './scrubber.js';
import { useTwin } from './store.js';
import type { PlaybackStateJson } from './types.js';

type Listener = (playing: boolean) => void;
const listeners = new Set<Listener>();

const pacer = createPacer<PlaybackStateJson>({
  load: (at, signal) => getPlayback(at, signal),
  onResult: (_at, data) => useTwin.getState().dispatch({ type: 'playbackState', data }),
  onPlayingChange: (p) => {
    for (const l of listeners) l(p);
  },
});

const dispatch = (...a: Parameters<ReturnType<typeof useTwin.getState>['dispatch']>) =>
  useTwin.getState().dispatch(...a);
const liveNow = (): number | null => useTwin.getState().data.live?.simTs ?? null;

export const playback = {
  enter(): void {
    const now = liveNow();
    if (now === null) return;
    dispatch({ type: 'mode', mode: 'playback' });
    const at = entryAt(now);
    dispatch({ type: 'playbackAt', at });
    pacer.jump(at);
  },
  exit(): void {
    pacer.dispose();
    dispatch({ type: 'mode', mode: 'live' });
  },
  /** Drag / keyboard steps: debounced. */
  scrub(at: number): void {
    dispatch({ type: 'playbackAt', at });
    pacer.scrub(at);
  },
  /** Go-to field, marker click: immediate. */
  jump(at: number): void {
    dispatch({ type: 'playbackAt', at });
    pacer.jump(at);
  },
  play(): void {
    const at = useTwin.getState().data.playback.at;
    if (at === null) return;
    pacer.play(
      at,
      () => liveNow() ?? at,
      (next) => dispatch({ type: 'playbackAt', at: next }),
    );
  },
  stop(): void {
    pacer.stop();
  },
  playing: (): boolean => pacer.playing(),
  onPlayingChange(l: Listener): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};
