/**
 * Top bar (architecture §9.4/§9.5): asset header, live indicator, SIM clock, speed segmented
 * control (POST /sim/clock), pause, playback toggle, unack badge (scrolls to Band 3; the
 * aria-live region is the active-alarm count in Band 3, §9.6 / P7 decision 13) and the
 * simulator-drawer button. Indicator (P7 A3): RECONNECTING wins over PLAYBACK, which wins over
 * LIVE. HMI Pass 2 (DECISIONS 29 Nov): while COMMS.STALE.* is active on a live stream the pill reads
 * "LIVE · FIELD DATA STALE" (slate); in playback the clock shows the viewed time and the speed /
 * pause controls are disabled (they drive the live clock, not the scrubber).
 */
import { useState, type MutableRefObject } from 'react';
import { playback } from '../playback.js';
import { postClock } from '../api.js';
import { fmtSimTs, NBSP } from '../format.js';
import { timeZoneOf, useTwin } from '../store.js';
import { RULE_PREFIX } from '../ruleIds.js';

function LiveIndicator() {
  const conn = useTwin((s) => s.data.conn);
  const mode = useTwin((s) => s.data.mode);
  const fieldStale = useTwin((s) =>
    Object.values(s.data.alarms).some(
      (a) =>
        a.ruleId.startsWith(RULE_PREFIX.commsStale) &&
        a.state !== 'NORMAL' &&
        a.state !== 'RTN_UNACK',
    ),
  );
  if (conn !== 'live')
    return (
      <span className="live-ind offline">
        <span className="dot" style={{ background: 'var(--offline)' }} aria-hidden="true" />
        {conn === 'connecting' ? 'CONNECTING' : 'RECONNECTING'}
      </span>
    );
  if (mode === 'playback')
    return (
      <span className="live-ind playback">
        <span className="dot" style={{ background: 'var(--warn)' }} aria-hidden="true" />
        PLAYBACK
      </span>
    );
  if (fieldStale)
    return (
      <span className="live-ind field-stale" title="COMMS.STALE active: no fresh field frames">
        <span className="dot" style={{ background: 'var(--offline)' }} aria-hidden="true" />
        LIVE · FIELD DATA STALE
      </span>
    );
  return (
    <span className="live-ind">
      <span className="dot pulse" style={{ background: 'var(--ok)' }} aria-hidden="true" />
      LIVE
    </span>
  );
}

export function TopBar({
  onToggleDrawer,
  drawerOpen,
  drawerButtonRef,
}: {
  onToggleDrawer: () => void;
  drawerOpen: boolean;
  drawerButtonRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const asset = useTwin((s) => s.asset);
  const live = useTwin((s) => s.data.live);
  const conn = useTwin((s) => s.data.conn);
  const mode = useTwin((s) => s.data.mode);
  const unack = useTwin((s) => s.data.unack);
  const pbAt = useTwin((s) => s.data.playback.state?.at ?? s.data.playback.at);
  const pbMode = mode === 'playback';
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

  const np = asset?.config.assumptions.nameplate;
  // Spec strip from the nameplate (config), e.g. "132/33 kV · 60/100 MVA · ONAN/ONAF".
  const spec =
    np === undefined
      ? null
      : `${np.hvKv}/${np.lvKv}${NBSP}kV · ${np.ratingOnanMva}/${np.ratingOnafMva}${NBSP}MVA · ONAN/ONAF`;
  return (
    <header className={`topbar${mode === 'playback' ? ' playback' : ''}`}>
      <div className="row">
        <h1 title={asset?.config.asset.name}>{asset?.config.asset.id ?? 'TX-01'}</h1>
        {spec !== null && <span className="spec">{spec}</span>}
        <span className="sep" aria-hidden="true" />
        <LiveIndicator />
        {pbMode ? (
          <span className="ts num viewing" aria-label="Viewed playback time">
            <span className="caption">VIEWING</span> {fmtSimTs(pbAt, tz)} SIM
          </span>
        ) : (
          <span className={`ts num${conn !== 'live' ? ' stale' : ''}`} aria-label="Simulation time">
            <span className="caption">SIM</span> {fmtSimTs(live?.simTs ?? null, tz)} IST
          </span>
        )}
        {live?.paused && <span className="tag off">paused</span>}
      </div>
      <span className="spacer" />
      <div className="row">
        <div className="seg" role="group" aria-label="Simulation speed">
          {speeds.map((sp) => (
            <button
              key={sp}
              type="button"
              aria-pressed={live?.speed === sp}
              disabled={pbMode}
              title={pbMode ? 'Live clock control: not available in playback' : undefined}
              onClick={() => !busy && clock({ speed: sp })}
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
          disabled={busy || live === null || pbMode}
          title={pbMode ? 'Live clock control: not available in playback' : undefined}
          onClick={() => clock({ paused: !(live?.paused ?? false) })}
        >
          {live?.paused ? '▶' : '❚❚'}
        </button>
        <span className="sep" aria-hidden="true" />
        <button
          type="button"
          className="btn"
          aria-pressed={mode === 'playback'}
          disabled={live === null}
          onClick={() => (mode === 'playback' ? playback.exit() : playback.enter())}
        >
          Playback ⇄
        </button>
        <button
          type="button"
          className={`tag badge-unack${unack > 0 ? ' crit' : ''}`}
          onClick={() => document.getElementById('band3')?.scrollIntoView({ behavior: 'auto' })}
          aria-label={`${unack} unacknowledged alarms, go to alarms`}
        >
          <span>⚑ {unack} unack</span>
        </button>
        <button
          ref={drawerButtonRef}
          type="button"
          className="btn"
          aria-expanded={drawerOpen}
          aria-label="Simulator controls"
          onClick={onToggleDrawer}
        >
          ⚙ Simulator
        </button>
      </div>
    </header>
  );
}
