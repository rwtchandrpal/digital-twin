/**
 * Health index panel (architecture §9.5; HMI Pass 1, DECISIONS 29 Nov): a compact 180° SVG gauge
 * with band ticks (config hi.bands), value arc coloured by band, number + band label centred in
 * the arc, RESTRICTED slate tag; the five factor scores (§4.7, 0–4) as mini-bars, neutral unless
 * degraded (analog.ts factorTint); the principal finding as a callout with code chip, evidence and
 * "details" expanding to all findings.
 */
import { useState } from 'react';
import type { HiFactor } from '@twin/domain';
import { factorTint } from '../analog.js';
import { arcPath, bandTicks, bandTint, bandToken, gaugePoint } from '../gauge.js';
import { fmtHi, fmtSimTs } from '../format.js';
import { timeZoneOf, useTwin, useView } from '../store.js';
import { PanelTitle, Skeleton, Tag } from '../components/common.js';

const G = { cx: 110, cy: 110, r: 84 };
const MAX_SCORE = 4;
const FACTOR_LABEL: Readonly<Record<HiFactor, string>> = {
  dga: 'DGA',
  thermal: 'Thermal',
  pd: 'PD',
  life: 'Insulation life',
  load: 'Load history',
};
const TINT_FILL = {
  neutral: 'var(--offline)',
  warn: 'var(--warn)',
  crit: 'var(--crit)',
  nodata: 'var(--border-strong)',
} as const;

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
  const factors = hi?.factors ?? [];
  const pfTint = pf === null ? 'neutral' : factorTint(pf.score);

  return (
    <section className="panel" aria-labelledby="hi-title">
      <PanelTitle
        right={
          <span className="row" style={{ gap: 4 }}>
            {hiLite?.restricted && <Tag kind="off">RESTRICTED</Tag>}
            <Tag title="Weights illustrative, not utility-calibrated · band boundaries [C]">
              weights [D] · bands [C]
            </Tag>
          </span>
        }
      >
        <span id="hi-title">Health index</span>
      </PanelTitle>
      <div className="gauge">
        <svg
          viewBox="0 0 220 116"
          width="100%"
          role="img"
          aria-label={`Health index ${value ?? 'unknown'} ${band ?? ''}`}
        >
          <path d={arcPath(0, 100, G)} fill="none" stroke="var(--bar-track)" strokeWidth="10" />
          {value !== null && (
            <path
              d={arcPath(0, value, G)}
              fill="none"
              stroke={stale ? 'var(--offline)' : bandToken(band)}
              strokeWidth="10"
            />
          )}
          {ticks.map((t) => {
            const a = gaugePoint(t, { ...G, r: G.r - 6 });
            const b = gaugePoint(t, { ...G, r: G.r + 8 });
            const l = gaugePoint(t, { ...G, r: G.r + 17 });
            return (
              <g key={t}>
                <line
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke="var(--text-muted)"
                  strokeWidth="1.5"
                />
                <text
                  x={l.x}
                  y={l.y + 4}
                  fontSize="13"
                  textAnchor="middle"
                  fill="var(--text-muted)"
                >
                  {t}
                </text>
              </g>
            );
          })}
        </svg>
        <div className="gauge-readout">
          <span className={`gauge-num num${stale ? ' stale' : ''}`}>
            {value === null ? <Skeleton width="2ch" /> : fmtHi(value)}
          </span>
          {band !== null && <Tag kind={stale ? 'off' : bandTint(band)}>{band}</Tag>}
        </div>
      </div>
      {playback && hi !== null && (
        <p className="caption" style={{ textAlign: 'center', margin: '2px 0 0' }}>
          snapshot at {fmtSimTs(hi.ts, timeZoneOf(asset))} SIM
        </p>
      )}
      {factors.length > 0 && (
        <div className="factors" aria-label="Health index factor scores (0–4)">
          {factors.map((f) => {
            const tint = stale ? 'nodata' : factorTint(f.score);
            const pct = f.score === null ? 0 : (f.score / MAX_SCORE) * 100;
            return (
              <div key={f.factor}>
                <div className="factor-head">
                  <span>{FACTOR_LABEL[f.factor]}</span>
                  <span className="num">
                    {f.score === null ? 'no data' : `${f.score}/${MAX_SCORE}`}
                  </span>
                </div>
                <div
                  className="abar thin"
                  role="meter"
                  aria-label={`${FACTOR_LABEL[f.factor]} score`}
                  aria-valuemin={0}
                  aria-valuemax={MAX_SCORE}
                  aria-valuenow={f.score ?? undefined}
                >
                  <span
                    className="fill"
                    style={{ width: `${pct}%`, background: TINT_FILL[tint] }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      {hi === null ? (
        <div className="skeleton-block" style={{ minHeight: 48, marginTop: 8 }} />
      ) : pf === null ? (
        <div className="finding">
          <p className="muted">No findings: every factor at its best score.</p>
        </div>
      ) : (
        <div
          className={`finding${pfTint === 'warn' ? ' s-warning' : pfTint === 'crit' ? ' s-crit' : ''}`}
        >
          <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            <span className="caption">Principal</span>
            <span className="tag chip">{pf.codes.diagnostic}</span>
            <span className="tag">{pf.codes.recoveryClass}</span>
          </div>
          <p
            className="clamp"
            title={`${pf.codes.cause.replaceAll('_', ' ').toLowerCase()}${pf.evidence.length > 0 ? ` · ${pf.evidence[0]}` : ''}`}
          >
            {pf.codes.cause.replaceAll('_', ' ').toLowerCase()}
            {pf.evidence.length > 0 && <> · {pf.evidence[0]}</>}
          </p>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <span className="caption clamp" style={{ flex: 1, minWidth: 0 }}>
              {pf.standardRef.id}
              {pf.standardRef.clause ? ` · ${pf.standardRef.clause}` : ''} [
              {pf.standardRef.confidence}]
            </span>
            <button
              type="button"
              className="btn link caption"
              style={{ whiteSpace: 'nowrap' }}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open ? 'Hide' : `Details (${findings.length})`}
            </button>
          </div>
          {open && (
            <ul>
              {findings.map((f) => (
                <li key={f.factor}>
                  <span className="chip">{f.codes.diagnostic}</span> · {f.factor} score{' '}
                  {f.score ?? 'no data'} · cause {f.codes.cause} · remedial {f.codes.remedial} ·
                  recovery {f.codes.recoveryClass}
                  {f.evidence.length > 0 && <div className="caption">{f.evidence.join(' · ')}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
