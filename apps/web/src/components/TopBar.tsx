/**
 * Top bar (architecture §9.4/§9.5): asset header, live indicator, SIM clock, speed segmented
 * control (POST /sim/clock), pause, playback toggle (P7 placeholder), unack badge
 * (aria-live polite, scrolls to Band 3) and the simulator-drawer button.
 */
import { useState } from 'react';
import { postClock } from '../api.js';
import { fmtSimTs } from '../format.js';
import { timeZoneOf, useTwin } from '../store.js';

function LiveIndicator() {
  const conn = useTwin((s) => s.data.conn);
  const mode = useTwin((s) => s.data.mode);
  if (mode === 'playback')
    return (
      <span className="live-ind">
        <span className="dot" style={{ background: 'var(--warn)' }} aria-hidden="true" />
        PLAYBACK
      </span>
    );
  if (conn === 'live')
    return (
      <span className="live-ind">
        <span className="dot pulse" style={{ background: 'var(--ok)' }} aria-hidden="true" />
        LIVE
      </span>
    );
  return (
    <span className="live-ind" style={{ color: 'var(--off-fg)' }}>
      <span className="dot" style={{ background: 'var(--offline)' }} aria-hidden="true" />
      {conn === 'connecting' ? 'CONNECTING' : 'RECONNECTING'}
    </span>
  );
}

export function TopBar({
  onToggleDrawer,
  drawerOpen,
}: {
  onToggleDrawer: () => void;
  drawerOpen: boolean;
}) {
  const asset = useTwin((s) => s.asset);
  const live = useTwin((s) => s.data.live);
  const conn = useTwin((s) => s.data.conn);
  const mode = useTwin((s) => s.data.mode);
  const unack = useTwin((s) => s.data.unack);
  const dispatch = useTwin((s) => s.dispatch);
  const [busy, setBusy] = useState(false);
  const tz = timeZoneOf(asset);
  const speeds = asset?.config.sim.clock.speeds ?? [1, 60, 600, 3600];

  const clock = (body: { speed?: number; paused?: boolean }) => {
    setBusy(true);
    postClock(body)
      .then((c) => dispatch({ type: 'clock', data: c }))
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };

  const name = asset ? `${asset.config.asset.id} · ${asset.config.asset.name}` : 'TX-01';
  return (
    <header className={`topbar${mode === 'playback' ? ' playback' : ''}`}>
      <div className="row">
        <h1>{name}</h1>
        <LiveIndicator />
        <span className={`ts${conn !== 'live' ? ' stale' : ''}`} aria-label="Simulation time">
          <span className="caption">SIM</span> {fmtSimTs(live?.simTs ?? null, tz)} IST
        </span>
        {live?.paused && <span className="tag off">paused</span>}
      </div>
      <div className="row">
        <div className="seg" role="group" aria-label="Simulation speed">
          {speeds.map((sp) => (
            <button
              key={sp}
              type="button"
              aria-pressed={live?.speed === sp}
              disabled={busy}
              onClick={() => clock({ speed: sp })}
            >
              ×{sp}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn"
          aria-pressed={live?.paused ?? false}
          aria-label={live?.paused ? 'Resume simulation' : 'Pause simulation'}
          disabled={busy || live === null}
          onClick={() => clock({ paused: !(live?.paused ?? false) })}
        >
          {live?.paused ? '▶' : '❚❚'}
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="btn"
          aria-pressed={mode === 'playback'}
          onClick={() =>
            dispatch({ type: 'mode', mode: mode === 'playback' ? 'live' : 'playback' })
          }
        >
          Playback ⇄
        </button>
        <button
          type="button"
          className={`tag badge-unack${unack > 0 ? ' crit' : ''}`}
          onClick={() => document.getElementById('band3')?.scrollIntoView({ behavior: 'auto' })}
          aria-label={`${unack} unacknowledged alarms, go to alarms`}
        >
          <span aria-live="polite">⚑ {unack} unack</span>
        </button>
        <button type="button" className="btn" aria-expanded={drawerOpen} onClick={onToggleDrawer}>
          ⚙ Simulator controls
        </button>
      </div>
    </header>
  );
}
