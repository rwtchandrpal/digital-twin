/**
 * Health index panel (architecture §9.5): 180° SVG gauge with band ticks (config hi.bands),
 * value arc coloured by band, big number + band label, RESTRICTED slate tag, principal finding
 * with code chip + evidence, and "details" expanding to all findings.
 */
import { useState } from 'react';
import { arcPath, bandTicks, bandTint, bandToken, gaugePoint } from '../gauge.js';
import { fmtHi, fmtSimTs } from '../format.js';
import { timeZoneOf, useTwin, useView } from '../store.js';
import { PanelTitle, Skeleton, Tag } from '../components/common.js';

const G = { cx: 110, cy: 104, r: 86 };

export function HealthPanel() {
  const asset = useTwin((s) => s.asset);
  const view = useView();
  const hiLite = view.hiLite;
  const hi = view.hi;
  const conn = useTwin((s) => s.data.conn);
  const [open, setOpen] = useState(false);
  const playback = view.source === 'playback';
  const ticks = asset ? bandTicks(asset.config.hi) : [];
  const value = hiLite?.hi ?? null;
  const band = hiLite?.band ?? null;
  // Playback shows stored history: never greyed as live-stale.
  const stale = !playback && conn !== 'live';
  const pf = hi?.principalFinding ?? null;
  const findings = hi?.findings ?? [];

  return (
    <section className="panel" aria-labelledby="hi-title">
      <PanelTitle right={hiLite?.restricted ? <Tag kind="off">RESTRICTED</Tag> : undefined}>
        <span id="hi-title">Health index</span>
      </PanelTitle>
      <svg
        viewBox="0 0 220 120"
        width="100%"
        role="img"
        aria-label={`Health index ${value ?? 'unknown'} ${band ?? ''}`}
      >
        <path d={arcPath(0, 100, G)} fill="none" stroke="var(--bg-subtle)" strokeWidth="14" />
        {value !== null && (
          <path
            d={arcPath(0, value, G)}
            fill="none"
            stroke={stale ? 'var(--offline)' : bandToken(band)}
            strokeWidth="14"
          />
        )}
        {ticks.map((t) => {
          const a = gaugePoint(t, { ...G, r: G.r - 10 });
          const b = gaugePoint(t, { ...G, r: G.r + 10 });
          const l = gaugePoint(t, { ...G, r: G.r + 18 });
          return (
            <g key={t}>
              <line
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                stroke="var(--border-strong)"
                strokeWidth="1.5"
              />
              <text x={l.x} y={l.y} fontSize="9" textAnchor="middle" fill="var(--text-muted)">
                {t}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="row" style={{ justifyContent: 'center', marginTop: -36 }}>
        <span className={`gauge-num num${stale ? ' stale' : ''}`}>
          {value === null ? <Skeleton width="2ch" /> : fmtHi(value)}
        </span>
        {band !== null && <Tag kind={stale ? 'off' : bandTint(band)}>{band}</Tag>}
      </div>
      <p className="caption" style={{ textAlign: 'center', margin: '4px 0 0' }}>
        Weights illustrative, not utility-calibrated · bands [C]
      </p>
      {playback && hi !== null && (
        <p className="caption" style={{ textAlign: 'center', margin: '2px 0 0' }}>
          snapshot at {fmtSimTs(hi.ts, timeZoneOf(asset))} SIM
        </p>
      )}
      <div className="finding">
        {hi === null ? (
          <div className="skeleton-block" style={{ minHeight: 48 }} />
        ) : pf === null ? (
          <p className="muted" style={{ margin: 0 }}>
            No findings: every factor at its best score.
          </p>
        ) : (
          <>
            <div className="row">
              <span className="caption">Principal finding</span>
              <span className="tag chip">{pf.codes.diagnostic}</span>
              <span className="tag">{pf.codes.recoveryClass}</span>
            </div>
            <p style={{ margin: '6px 0 0' }}>
              {pf.codes.cause.replaceAll('_', ' ').toLowerCase()}
              {pf.evidence.length > 0 && <> · {pf.evidence[0]}</>}
            </p>
            <p className="caption" style={{ margin: '2px 0 0' }}>
              {pf.standardRef.id}
              {pf.standardRef.clause ? ` · ${pf.standardRef.clause}` : ''} [
              {pf.standardRef.confidence}]
            </p>
            <button
              type="button"
              className="btn link"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open
                ? 'Hide details'
                : `Details (${findings.length} finding${findings.length === 1 ? '' : 's'})`}
            </button>
            {open && (
              <ul>
                {findings.map((f) => (
                  <li key={f.factor}>
                    <span className="chip">{f.codes.diagnostic}</span> · {f.factor} score{' '}
                    {f.score ?? 'no data'} · cause {f.codes.cause} · remedial {f.codes.remedial} ·
                    recovery {f.codes.recoveryClass}
                    {f.evidence.length > 0 && (
                      <div className="caption">{f.evidence.join(' · ')}</div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
