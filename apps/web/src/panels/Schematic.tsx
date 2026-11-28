/**
 * Flat 2D schematic (architecture §9.5 [revised 28 Nov]): 1.5 px strokes in --border-strong, no
 * fills when normal; a region is coloured only while a governing alarm is active (pure mapping in
 * schematic.ts). Bushings are dashed "not monitored". Fan glyph shows ON/OFF text. Hover → native
 * SVG <title> tooltip with the governing values.
 */
import { fmtPc, fmtTemp } from '../format.js';
import { regionStates, statusToken, type RegionState } from '../schematic.js';
import { useView } from '../store.js';

const SW = 1.5;
const tintFill = (s: RegionState): string =>
  s === 'warning'
    ? 'var(--warn-bg)'
    : s === 'alarm' || s === 'critical'
      ? 'var(--crit-bg)'
      : s === 'sensor'
        ? 'var(--off-bg)'
        : 'none';
const strokeW = (s: RegionState): number => (s === null ? SW : 2.5);

export function Schematic() {
  // Live or reconstructed (playback) state, never mixed (view.ts).
  const live = useView();
  const lastDga = live.lastDga;
  const rs = regionStates(live.alarms, lastDga?.zone ?? null);
  const ch = live.latest;
  const fanOn = live.fanOn === true;
  const dash = '5 4';

  const sev = (s: RegionState): string => (s === null ? 'normal' : s);

  return (
    <section className="panel" aria-labelledby="sch-title">
      <h2 className="panel-title" id="sch-title">
        <span>TX-01 schematic</span>
        <span className="caption">grey = normal · colour = abnormal</span>
      </h2>
      <svg viewBox="0 0 440 250" width="100%" role="img" aria-label="Transformer schematic">
        {/* conservator */}
        <g>
          <title>Conservator (free-breathing) · not monitored</title>
          <rect
            x="70"
            y="14"
            width="150"
            height="26"
            rx="13"
            fill="none"
            stroke="var(--border-strong)"
            strokeWidth={SW}
          />
          <line x1="145" y1="40" x2="145" y2="62" stroke="var(--border-strong)" strokeWidth={SW} />
          <text x="145" y="31" fontSize="10" textAnchor="middle" fill="var(--text-muted)">
            conservator
          </text>
        </g>
        {/* bushings: not monitored, dashed */}
        {[
          { x: 95, label: 'HV' },
          { x: 195, label: 'LV' },
        ].map((b) => (
          <g key={b.label}>
            <title>{b.label} bushing · not monitored (outside this twin's scope)</title>
            <rect
              x={b.x - 8}
              y="44"
              width="16"
              height="18"
              fill="none"
              stroke="var(--border-strong)"
              strokeWidth={SW}
              strokeDasharray={dash}
            />
            <text x={b.x} y="56" fontSize="8" textAnchor="middle" fill="var(--text-muted)">
              {b.label}
            </text>
          </g>
        ))}
        <text x="240" y="56" fontSize="9" fill="var(--text-muted)">
          bushings: not monitored
        </text>
        {/* tank / oil */}
        <g>
          <title>
            {`Tank / oil (${sev(rs.oilTank)}) · top oil ${fmtTemp(ch?.top_oil_c)} (model ${fmtTemp(live.model?.top_oil_c)}) · DGA status ${lastDga?.status ?? '—'}`}
          </title>
          <rect
            x="40"
            y="62"
            width="250"
            height="170"
            rx="4"
            fill={tintFill(rs.oilTank)}
            stroke={statusToken(rs.oilTank)}
            strokeWidth={strokeW(rs.oilTank)}
          />
          <text x="50" y="78" fontSize="10" fill="var(--text-muted)">
            tank / oil
          </text>
        </g>
        {/* windings */}
        <g>
          <title>
            {`Windings (${sev(rs.windings)}) · hot spot FO ${fmtTemp(ch?.hotspot_fo_c)} · model ${fmtTemp(live.model?.hotspot_c)} · residual ${live.model?.residual_k?.toFixed(1) ?? '—'} K`}
          </title>
          {[85, 185].map((x) => (
            <g key={x}>
              <rect
                x={x}
                y="96"
                width="60"
                height="110"
                rx="6"
                fill={tintFill(rs.windings)}
                stroke={statusToken(rs.windings)}
                strokeWidth={strokeW(rs.windings)}
              />
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <line
                  key={i}
                  x1={x + 6}
                  x2={x + 54}
                  y1={110 + i * 16}
                  y2={110 + i * 16}
                  stroke={statusToken(rs.windings)}
                  strokeWidth="1"
                />
              ))}
            </g>
          ))}
          <text x="165" y="222" fontSize="10" textAnchor="middle" fill="var(--text-muted)">
            windings
          </text>
        </g>
        {/* FO probe */}
        <g>
          <title>{`Fibre-optic hot-spot probe (${sev(rs.foProbe)}) · ${fmtTemp(ch?.hotspot_fo_c)}`}</title>
          <circle
            cx="115"
            cy="104"
            r="5"
            fill={rs.foProbe === null ? 'var(--bg-surface)' : statusToken(rs.foProbe)}
            stroke={statusToken(rs.foProbe)}
            strokeWidth={SW}
          />
          <text x="124" y="94" fontSize="9" fill="var(--text-muted)">
            FO
          </text>
        </g>
        {/* PD sensor */}
        <g>
          <title>{`PD sensor (${sev(rs.pdMarker)}) · ${fmtPc(ch?.pd_max_pc)} per-minute max · ρ ${live.pd?.rho?.toFixed(2) ?? '—'}`}</title>
          <path
            d="M 268 140 l 10 10 l -10 10 l -10 -10 z"
            fill={rs.pdMarker === null ? 'var(--bg-surface)' : statusToken(rs.pdMarker)}
            stroke={statusToken(rs.pdMarker)}
            strokeWidth={SW}
          />
          <text x="268" y="176" fontSize="9" textAnchor="middle" fill="var(--text-muted)">
            PD
          </text>
        </g>
        {/* radiators + fans */}
        <g>
          <title>{`Radiators + fans (${sev(rs.radiators)}) · fans ${live.fanOn === null ? 'n/a' : fanOn ? 'ON' : 'OFF'} · residual ${live.model?.residual_k?.toFixed(1) ?? '—'} K`}</title>
          <line x1="290" y1="90" x2="320" y2="90" stroke="var(--border-strong)" strokeWidth={SW} />
          <line
            x1="290"
            y1="210"
            x2="320"
            y2="210"
            stroke="var(--border-strong)"
            strokeWidth={SW}
          />
          {[0, 1, 2, 3, 4].map((i) => (
            <rect
              key={i}
              x={320 + i * 14}
              y="80"
              width="8"
              height="140"
              fill={tintFill(rs.radiators)}
              stroke={statusToken(rs.radiators)}
              strokeWidth={strokeW(rs.radiators)}
            />
          ))}
          <circle
            cx="352"
            cy="236"
            r="10"
            fill="none"
            stroke={statusToken(rs.radiators)}
            strokeWidth={SW}
          />
          <path
            d="M 352 236 l 0 -8 M 352 236 l 7 4 M 352 236 l -7 4"
            stroke={statusToken(rs.radiators)}
            strokeWidth={SW}
          />
          <text x="368" y="240" fontSize="10" fill="var(--text-secondary)">
            fans{' '}
            {live.fanOn === null
              ? live.source === 'playback'
                ? 'n/a'
                : '—'
              : fanOn
                ? 'ON'
                : 'OFF'}
          </text>
          <text x="351" y="74" fontSize="10" textAnchor="middle" fill="var(--text-muted)">
            radiators
          </text>
        </g>
      </svg>
    </section>
  );
}
