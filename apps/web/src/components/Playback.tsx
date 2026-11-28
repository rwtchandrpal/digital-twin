/**
 * Playback banner + scrubber (architecture §9.4, §9.5 Playback; DECISIONS 28 Nov "P7 spec
 * decisions" 2, 3, 6, 12).
 *  - Banner: "PLAYBACK MODE — Viewing <ts> SIM | n new live alarms | Return to Live". The live
 *    stream keeps running underneath; Return to Live only switches the view.
 *  - Scrubber: a native range input (role slider with aria values) over the preset range
 *    24 h / 7 d / 30 d ending at live now. ←/→ 1 min, PageUp/PageDown 1 h, Home/End. Markers
 *    from GET /events (alarm raises, scenario flags, control actions) jump to their ts on click
 *    or Enter. A Go-to datetime field in the site zone sets `at` exactly. Play ▶ at 1 h/s.
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { getEvents } from '../api.js';
import { fmtSimTs } from '../format.js';
import { markerPct, scrubberMarkers, type Marker } from '../markers.js';
import { playback } from '../playback.js';
import {
  clampTo,
  fromLocalInput,
  PRESETS,
  presetRange,
  scrubKey,
  toLocalInput,
  type PresetId,
} from '../scrubber.js';
import { timeZoneOf, useTwin } from '../store.js';
import { historyStartMs, rawHorizonMs } from '../view.js';

const MIN_MS = 60_000;
const EVENTS_REFETCH_WALL_MS = 2000;

export function PlaybackBanner() {
  const asset = useTwin((s) => s.asset);
  const pb = useTwin((s) => s.data.playback);
  const liveNew = useTwin((s) => s.data.liveNew);
  const tz = timeZoneOf(asset);
  const shown = pb.state?.at ?? pb.at;
  const n = liveNew.count;
  return (
    <div className="playback-banner">
      <strong>PLAYBACK MODE</strong>
      <span>
        — Viewing <span className="num">{fmtSimTs(shown, tz)}</span> SIM
        {pb.state === null && <span className="caption"> (loading)</span>}
      </span>
      <span aria-hidden="true">|</span>
      <span className={n > 0 ? 'tag crit' : undefined}>
        {n}
        {liveNew.resynced ? '+' : ''} new live alarm{n === 1 ? '' : 's'}
        {liveNew.resynced ? ' · live view resynced' : ''}
      </span>
      <span aria-hidden="true">|</span>
      <button type="button" className="btn primary" onClick={() => playback.exit()}>
        Return to Live <span className="caption">(L)</span>
      </button>
    </div>
  );
}

export function PlaybackScrubber() {
  const asset = useTwin((s) => s.asset);
  const liveNow = useTwin((s) => s.data.live?.simTs ?? null);
  const at = useTwin((s) => s.data.playback.at);
  const resolution = useTwin((s) => s.data.playback.state?.resolution ?? null);
  const eventsEpoch = useTwin((s) => s.data.eventsEpoch);
  const [preset, setPreset] = useState<PresetId>('24h');
  const [markers, setMarkers] = useState<Marker[]>([]);
  const [playing, setPlaying] = useState(playback.playing());
  const [goTo, setGoTo] = useState('');
  const [goErr, setGoErr] = useState<string | null>(null);
  const lastEvents = useRef<{ key: string; wall: number } | null>(null);
  const tz = timeZoneOf(asset);

  useEffect(() => playback.onPlayingChange(setPlaying), []);

  const range =
    asset !== null && liveNow !== null ? presetRange(preset, liveNow, historyStartMs(asset)) : null;
  const from = range?.from ?? 0;
  const to = range?.to ?? 0;

  // Markers for the range: refetch on preset change and on live alarm/scenario/action events.
  useEffect(() => {
    if (range === null) return;
    const wall = Date.now();
    const key = `${preset}`;
    const last = lastEvents.current;
    if (last !== null && last.key === key && wall - last.wall < EVENTS_REFETCH_WALL_MS) return;
    lastEvents.current = { key, wall };
    getEvents(range.from, range.to + 1)
      .then((ev) => setMarkers(scrubberMarkers(ev, range.from, range.to)))
      .catch(() => undefined);
  }, [preset, eventsEpoch, range === null]);

  // Keep `at` inside the range when the preset changes.
  useEffect(() => {
    if (range === null || at === null) return;
    if (at < range.from) playback.jump(clampTo(at, range));
  }, [preset]);

  if (range === null || at === null || asset === null) return null;

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const next = scrubKey(e.key, at, range);
    if (next === null) return;
    e.preventDefault();
    playback.scrub(next);
  };

  const onGo = (e: FormEvent) => {
    e.preventDefault();
    const t = fromLocalInput(goTo, tz);
    if (t === null) {
      setGoErr('Enter a date and time');
      return;
    }
    const hs = historyStartMs(asset);
    if (t < hs || t > to) {
      setGoErr(`Outside history (${fmtSimTs(hs, tz).slice(0, 16)} – now)`);
      return;
    }
    setGoErr(null);
    if (t < from) setPreset('30d');
    playback.jump(t);
  };

  const before = at < rawHorizonMs(asset);
  return (
    <section className="panel scrubber" aria-label="Playback scrubber">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="row">
          <div className="seg" role="group" aria-label="Scrubber range">
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                aria-pressed={preset === p.id}
                onClick={() => setPreset(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn"
            aria-pressed={playing}
            aria-label={playing ? 'Pause playback' : 'Play playback at 1 hour per second'}
            onClick={() => (playing ? playback.stop() : playback.play())}
          >
            {playing ? '❚❚' : '▶'} <span className="caption">1 h/s</span>
          </button>
          <span className="num">{fmtSimTs(at, tz)} SIM</span>
          {(resolution === '15m' || before) && (
            <span className="tag off" title="Before the raw horizon only 15-min rollups exist">
              15-min rollup
            </span>
          )}
        </div>
        <form className="row" onSubmit={onGo}>
          <label className="caption" htmlFor="pb-goto">
            Go to (site time)
          </label>
          <input
            id="pb-goto"
            type="datetime-local"
            value={goTo}
            onChange={(e) => setGoTo(e.target.value)}
            onFocus={() => goTo === '' && setGoTo(toLocalInput(at, tz))}
          />
          <button type="submit" className="btn">
            Go
          </button>
          {goErr !== null && (
            <span className="caption" role="status">
              {goErr}
            </span>
          )}
        </form>
      </div>
      <div className="scrub-track">
        <div className="scrub-markers" aria-label="Timeline markers">
          {markers.map((m) => (
            <button
              key={`${m.kind}-${m.ts}-${m.label}`}
              type="button"
              className={`marker m-${m.kind} t-${m.tone}`}
              style={{ left: `${(markerPct(m.ts, from, to) * 100).toFixed(3)}%` }}
              title={`${m.label} · ${fmtSimTs(m.ts, tz)}`}
              aria-label={`${m.kind} ${m.label} at ${fmtSimTs(m.ts, tz)}, jump`}
              onClick={() => playback.jump(m.ts)}
            >
              {m.kind === 'scenario' ? '⚑' : ''}
            </button>
          ))}
        </div>
        <input
          type="range"
          className="scrub-input"
          min={from}
          max={to}
          step={MIN_MS}
          value={clampTo(at, range)}
          aria-label="Playback time"
          aria-valuetext={`${fmtSimTs(at, tz)} SIM`}
          onChange={(e) => playback.scrub(Number(e.target.value))}
          onKeyDown={onKey}
        />
        <div className="row caption" style={{ justifyContent: 'space-between' }}>
          <span>{fmtSimTs(from, tz).slice(0, 16)}</span>
          <span>
            ←/→ 1 min · PgUp/PgDn 1 h · Home/End · markers: alarm raises (red/amber), scenarios ⚑,
            actions (blue)
          </span>
          <span>now</span>
        </div>
      </div>
    </section>
  );
}
