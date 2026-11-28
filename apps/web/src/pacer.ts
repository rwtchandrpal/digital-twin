/**
 * Playback request pacing (architecture §9.5 Playback; DECISIONS 28 Nov "P7 spec decisions" 6).
 *  - scrub(at): trailing debounce (150 ms) for drags.
 *  - jump(at): immediate (Go-to field, marker click, keyboard steps settle through scrub).
 *  - Latest request wins: a new request aborts the previous one, and a response whose request
 *    has been superseded is dropped, so a slow old response never overwrites a newer state.
 *  - play(): advances `stepMs` (1 sim-h) per `stepWallMs` (1 wall-s), bypassing the debounce.
 *    The next step starts only when both the step timer and the previous response are done, so
 *    requests never pile up. It stops at the live edge after one final request there. Any
 *    scrub/jump stops play.
 */

const HOUR_MS = 3_600_000;

export interface PacerOptions<T> {
  readonly load: (at: number, signal: AbortSignal) => Promise<T>;
  readonly onResult: (at: number, value: T) => void;
  readonly onError?: (at: number, err: unknown) => void;
  readonly debounceMs?: number;
  readonly stepMs?: number;
  readonly stepWallMs?: number;
  /** Called when play starts or stops (also when it stops itself at the live edge). */
  readonly onPlayingChange?: (playing: boolean) => void;
}

export interface Pacer {
  scrub(at: number): void;
  jump(at: number): void;
  play(fromAt: number, until: () => number, onAt: (at: number) => void): void;
  stop(): void;
  playing(): boolean;
  dispose(): void;
}

export function createPacer<T>(o: PacerOptions<T>): Pacer {
  const debounceMs = o.debounceMs ?? 150;
  const stepMs = o.stepMs ?? HOUR_MS;
  const stepWallMs = o.stepWallMs ?? 1000;
  let seq = 0;
  let ctl: AbortController | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let playToken = 0;
  let isPlaying = false;
  let stepTimer: ReturnType<typeof setTimeout> | null = null;

  const request = (at: number): Promise<void> => {
    const my = ++seq;
    ctl?.abort();
    const c = new AbortController();
    ctl = c;
    return o.load(at, c.signal).then(
      (v) => {
        if (my === seq) o.onResult(at, v);
      },
      (err: unknown) => {
        if (my === seq && !c.signal.aborted) o.onError?.(at, err);
      },
    );
  };

  const clearDebounce = (): void => {
    if (debounce !== null) clearTimeout(debounce);
    debounce = null;
  };

  const setPlaying = (v: boolean): void => {
    if (v === isPlaying) return;
    isPlaying = v;
    o.onPlayingChange?.(v);
  };

  const stop = (): void => {
    setPlaying(false);
    playToken++;
    if (stepTimer !== null) clearTimeout(stepTimer);
    stepTimer = null;
  };

  const step = (token: number, prevAt: number, until: () => number, onAt: (at: number) => void) => {
    if (token !== playToken) return;
    const edge = until();
    const at = Math.min(prevAt + stepMs, edge);
    const final = at >= edge;
    onAt(at);
    let timerDone = false;
    let respDone = false;
    const next = (): void => {
      if (token !== playToken || !timerDone || !respDone) return;
      if (final) {
        setPlaying(false);
        return;
      }
      step(token, at, until, onAt);
    };
    stepTimer = setTimeout(() => {
      stepTimer = null;
      timerDone = true;
      next();
    }, stepWallMs);
    void request(at).finally(() => {
      respDone = true;
      next();
    });
  };

  return {
    scrub(at) {
      stop();
      clearDebounce();
      debounce = setTimeout(() => {
        debounce = null;
        void request(at);
      }, debounceMs);
    },
    jump(at) {
      stop();
      clearDebounce();
      void request(at);
    },
    play(fromAt, until, onAt) {
      stop();
      clearDebounce();
      setPlaying(true);
      step(playToken, fromAt, until, onAt);
    },
    stop,
    playing: () => isPlaying,
    dispose() {
      stop();
      clearDebounce();
      seq++;
      ctl?.abort();
      ctl = null;
    },
  };
}
