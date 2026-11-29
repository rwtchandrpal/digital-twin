/**
 * Flat 2D engineering schematic (architecture §9.5 [revised 28 Nov]; HMI Pass 2, DECISIONS
 * 29 Nov). Primary outlines in --offline (4.76:1 on white), detail lines in --line-secondary.
 * A region is coloured only while a governing alarm is active (pure mapping in schematic.ts): a
 * 2 px status stroke and a light tint, never an opaque fill. Dashed = not monitored (conservator,
 * Buchholz, bushings: honest scope). Live callouts sit beside their components (θo, θh, load,
 * PD); the fan pill shows ON/OFF. Hover or keyboard focus → an HTML tooltip inside the panel with
 * the governing values, monitoring scope and active alarms.
 */
import { useRef, useState, type FocusEvent, type MouseEvent, type ReactNode } from 'react';
import { fmtK, fmtLvCurrent, fmtPc, fmtPu, fmtRatio, fmtTemp, fmtV, NBSP } from '../format.js';
import {
  alarmsForRegion,
  regionStates,
  statusToken,
  tintOf,
  type Region,
  type RegionState,
} from '../schematic.js';
import { SEV_ICON } from '../components/common.js';
import { useTwin, useView } from '../store.js';

const PRIMARY = 'var(--offline)';
const SECONDARY = 'var(--line-secondary)';
const SW = 1.5;
const SW_ALARM = 2;
const DASH = '4 3';
const FONT = 12;

type Part =
  | 'conservator'
  | 'buchholz'
  | 'hv'
  | 'lv'
  | 'tank'
  | 'windings'
  | 'fo'
  | 'pd'
  | 'radiators'
  | 'fans';

const REGION_OF: Partial<Record<Part, Region>> = {
  tank: 'oilTank',
  windings: 'windings',
  fo: 'foProbe',
  pd: 'pdMarker',
  radiators: 'radiators',
  fans: 'radiators',
};

const tint = (s: RegionState): string =>
  s === 'warning'
    ? 'var(--warn-bg)'
    : s === 'alarm' || s === 'critical'
      ? 'var(--crit-bg)'
      : s === 'sensor'
        ? 'var(--off-bg)'
        : 'none';
const stroke = (s: RegionState): string => (s === null ? PRIMARY : statusToken(s));
const strokeW = (s: RegionState): number => (s === null ? SW : SW_ALARM);

interface Tip {
  part: Part;
  x: number;
  y: number;
}

const TIP_W = 248;
const TIP_GAP = 12;

/** Callout: muted symbol + bold tabular value, white halo so lines never cut through it. */
function Callout({
  x,
  y,
  label,
  value,
  anchor = 'start',
}: {
  x: number;
  y: number;
  label: string;
  value: string;
  anchor?: 'start' | 'middle' | 'end';
}) {
  return (
    <text x={x} y={y} fontSize={FONT + 1} textAnchor={anchor} className="sch-callout num">
      <tspan fill="var(--text-muted)">{label}</tspan>
      <tspan fill="var(--text-primary)" fontWeight={600}>
        {NBSP}
        {value}
      </tspan>
    </text>
  );
}

export function Schematic() {
  // Live or reconstructed (playback) state, never mixed (view.ts).
  const live = useView();
  const asset = useTwin((s) => s.asset);
  const lastDga = live.lastDga;
  const zone = lastDga?.zone ?? null;
  const rs = regionStates(live.alarms, zone);
  const ch = live.latest;
  const fanText =
    live.fanOn === null ? (live.source === 'playback' ? 'n/a' : '—') : live.fanOn ? 'ON' : 'OFF';
  const foBad = rs.foProbe !== null;
  const hs = foBad ? (live.model?.hotspot_c ?? null) : (ch?.hotspot_fo_c ?? null);
  const loadPu = ch?.load_pu ?? null;
  const lvKv = asset?.config.assumptions.nameplate.lvKv ?? null;
  const hvKv = asset?.config.assumptions.nameplate.hvKv ?? null;
  const baseMva = asset?.config.assumptions.puBaseMva ?? null;
  const mva = loadPu === null || baseMva === null ? null : loadPu * baseMva;

  const panel = useRef<HTMLElement | null>(null);
  const [tip, setTip] = useState<Tip | null>(null);

  const place = (part: Part, clientX: number, clientY: number) => {
    const r = panel.current?.getBoundingClientRect();
    if (r === undefined) return;
    let x = clientX - r.left + TIP_GAP;
    if (x + TIP_W > r.width) x = Math.max(4, clientX - r.left - TIP_W - TIP_GAP);
    setTip({ part, x, y: clientY - r.top + TIP_GAP });
  };
  const hover = (part: Part) => ({
    tabIndex: 0,
    className: 'sch-part',
    onMouseMove: (e: MouseEvent<SVGGElement>) => place(part, e.clientX, e.clientY),
    onMouseLeave: () => setTip(null),
    onFocus: (e: FocusEvent<SVGGElement>) => {
      const b = e.currentTarget.getBoundingClientRect();
      place(part, b.left + b.width / 2, b.top + b.height / 2);
    },
    onBlur: () => setTip(null),
  });

  const tipBody = (part: Part): { title: string; scope: string; rows: [string, string][] } => {
    switch (part) {
      case 'conservator':
        return { title: 'Conservator (free-breathing)', scope: 'Not monitored', rows: [] };
      case 'buchholz':
        return {
          title: 'Buchholz relay',
          scope: 'Not monitored (no gas or trip input in this twin)',
          rows: [],
        };
      case 'hv':
        return {
          title: `HV bushing${hvKv === null ? '' : ` ${hvKv}${NBSP}kV`}`,
          scope: "Not monitored (outside this twin's scope)",
          rows: [['Load', fmtPu(loadPu)]],
        };
      case 'lv':
        return {
          title: `LV bushing${lvKv === null ? '' : ` ${lvKv}${NBSP}kV`}`,
          scope: "Not monitored (outside this twin's scope)",
          rows: [
            ['Load', fmtPu(loadPu)],
            ['LV current (nom)', lvKv === null ? '—' : fmtLvCurrent(mva, lvKv)],
          ],
        };
      case 'tank':
        return {
          title: 'Tank / oil',
          scope: 'Monitored: top-oil temperature, DGA',
          rows: [
            ['Top oil', fmtTemp(ch?.top_oil_c)],
            ['Top oil (model)', fmtTemp(live.model?.top_oil_c)],
            ['DGA status', String(lastDga?.status ?? '—')],
            ['Duval zone', zone ?? 'not evaluated'],
          ],
        };
      case 'windings':
        return {
          title: 'Windings',
          scope: 'Monitored: FO hot spot, IEC 60076-7 model',
          rows: [
            ['Hot spot FO', fmtTemp(ch?.hotspot_fo_c)],
            ['Hot spot model', fmtTemp(live.model?.hotspot_c)],
            ['Residual r', fmtK(live.model?.residual_k)],
            ['Ageing', fmtV(live.ageing?.v)],
          ],
        };
      case 'fo':
        return {
          title: 'Fibre-optic hot-spot probe',
          scope: foBad ? 'Faulted: model value shown' : 'Monitored',
          rows: [['Reading', fmtTemp(ch?.hotspot_fo_c)]],
        };
      case 'pd':
        return {
          title: 'PD sensor',
          scope: 'Monitored: per-minute max pC, ratio ρ',
          rows: [
            ['Max (per minute)', fmtPc(ch?.pd_max_pc)],
            ['ρ', fmtRatio(live.pd?.rho)],
          ],
        };
      case 'radiators':
      case 'fans':
        return {
          title: part === 'fans' ? 'Cooling fans (ONAF)' : 'Radiators',
          scope: 'Monitored via cooling residual r',
          rows: [
            ['Fans', fanText],
            ['Residual r', fmtK(live.model?.residual_k)],
          ],
        };
    }
  };

  const tipAlarms = (part: Part) => {
    const region = REGION_OF[part];
    return region === undefined ? [] : alarmsForRegion(live.alarms, region, zone);
  };

  const bushing = (x: number, part: Part, label: string): ReactNode => (
    <g key={part} {...hover(part)} aria-label={`${label} bushing, not monitored`}>
      <rect x={x - 12} y={66} width={24} height={6} fill="var(--bg-surface)" stroke={PRIMARY} />
      <path
        d={`M ${x - 5} 66 L ${x - 5} 38 M ${x + 5} 66 L ${x + 5} 38`}
        stroke={PRIMARY}
        strokeWidth={SW}
        strokeDasharray={DASH}
      />
      {[60, 53, 46, 40].map((y) => (
        <line
          key={y}
          x1={x - 10}
          x2={x + 10}
          y1={y}
          y2={y}
          stroke={PRIMARY}
          strokeWidth={SW}
          strokeDasharray={DASH}
        />
      ))}
      <rect x={x - 2.5} y={31} width={5} height={7} fill="none" stroke={PRIMARY} />
      <text x={x} y={24} fontSize={FONT} textAnchor="middle" fill="var(--text-secondary)">
        {label}
      </text>
    </g>
  );

  const coil = (x: number) => (
    <g key={x}>
      <rect
        x={x}
        y={110}
        width={50}
        height={108}
        rx={4}
        fill={tint(rs.windings)}
        stroke={stroke(rs.windings)}
        strokeWidth={strokeW(rs.windings)}
      />
      {[0, 1, 2, 3, 4, 5, 6].map((i) => (
        <line
          key={i}
          x1={x + 6}
          x2={x + 44}
          y1={124 + i * 13}
          y2={124 + i * 13}
          stroke={rs.windings === null ? SECONDARY : statusToken(rs.windings)}
          strokeWidth={1}
        />
      ))}
    </g>
  );

  const body = tip === null ? null : tipBody(tip.part);
  const alarms = tip === null ? [] : tipAlarms(tip.part);

  return (
    <section
      className="panel sch-panel"
      aria-labelledby="sch-title"
      ref={panel}
      onMouseLeave={() => setTip(null)}
    >
      <h2 className="panel-title" id="sch-title">
        <span>TX-01 schematic</span>
        <span className="caption sch-legend">
          grey normal · colour abnormal · dashed not monitored
        </span>
      </h2>
      <svg
        viewBox="0 0 480 250"
        className="schematic-svg"
        role="group"
        aria-label="Transformer schematic"
      >
        {/* conservator + pipe + Buchholz relay (not monitored: dashed) */}
        <g {...hover('conservator')} aria-label="Conservator, not monitored">
          <rect
            x={236}
            y={8}
            width={180}
            height={26}
            rx={13}
            fill="var(--bg-surface)"
            stroke={PRIMARY}
            strokeWidth={SW}
            strokeDasharray={DASH}
          />
          <text x={326} y={25} fontSize={FONT} textAnchor="middle" fill="var(--text-muted)">
            conservator
          </text>
        </g>
        <line x1={262} y1={34} x2={286} y2={72} stroke={PRIMARY} strokeWidth={2} />
        <g {...hover('buchholz')} aria-label="Buchholz relay, not monitored">
          <rect
            x={266}
            y={48}
            width={16}
            height={10}
            transform="rotate(57.7 274 53)"
            fill="var(--bg-surface)"
            stroke={PRIMARY}
            strokeWidth={SW}
            strokeDasharray="3 2"
          />
        </g>

        {/* bushings (not monitored: dashed) + load callout */}
        {bushing(70, 'hv', `HV ${hvKv ?? ''}${NBSP}kV`)}
        {bushing(168, 'lv', `LV ${lvKv ?? ''}${NBSP}kV`)}
        <Callout x={186} y={50} label="Load" value={fmtPu(loadPu)} />

        {/* tank / oil */}
        <g {...hover('tank')} aria-label="Tank and oil">
          <rect
            x={20}
            y={72}
            width={280}
            height={166}
            rx={3}
            fill={tint(rs.oilTank)}
            stroke={stroke(rs.oilTank)}
            strokeWidth={strokeW(rs.oilTank)}
          />
          {/* top-oil level */}
          <line x1={24} x2={296} y1={84} y2={84} stroke={SECONDARY} strokeDasharray="6 3" />
          <Callout x={294} y={104} label="θo" value={fmtTemp(ch?.top_oil_c)} anchor="end" />
          <text x={294} y={232} fontSize={FONT} textAnchor="end" fill="var(--text-muted)">
            tank / oil
          </text>
        </g>

        {/* core and coils */}
        <g {...hover('windings')} aria-label="Windings">
          <rect x={30} y={100} width={180} height={128} fill="none" stroke={SECONDARY} />
          {coil(40)}
          {coil(150)}
          <text x={120} y={156} fontSize={FONT} textAnchor="middle" fill="var(--text-muted)">
            θh{foBad ? ' (model)' : ''}
          </text>
          <text
            x={120}
            y={172}
            fontSize={FONT + 1}
            fontWeight={600}
            textAnchor="middle"
            className="sch-callout num"
            fill="var(--text-primary)"
          >
            {fmtTemp(hs)}
          </text>
        </g>

        {/* FO probe on the HV coil */}
        <g {...hover('fo')} aria-label="Fibre-optic probe">
          <line x1={90} x2={100} y1={128} y2={128} stroke={stroke(rs.foProbe)} />
          <circle
            cx={90}
            cy={128}
            r={5}
            fill={rs.foProbe === null ? 'var(--bg-surface)' : statusToken(rs.foProbe)}
            stroke={stroke(rs.foProbe)}
            strokeWidth={SW}
          />
          <text
            x={102}
            y={132}
            fontSize={FONT}
            fontWeight={600}
            className="sch-callout"
            fill="var(--text-secondary)"
          >
            FO
          </text>
        </g>

        {/* PD sensor on the tank wall */}
        <g {...hover('pd')} aria-label="PD sensor">
          <path
            d="M 300 178 l 8 8 l -8 8 l -8 -8 z"
            fill={rs.pdMarker === null ? 'var(--bg-surface)' : statusToken(rs.pdMarker)}
            stroke={stroke(rs.pdMarker)}
            strokeWidth={SW}
          />
          <Callout x={288} y={190} label="PD" value={fmtPc(ch?.pd_max_pc)} anchor="end" />
        </g>

        {/* radiators with header pipes */}
        <g {...hover('radiators')} aria-label="Radiators">
          {[90, 206].map((y) => (
            <line
              key={y}
              x1={300}
              x2={418}
              y1={y}
              y2={y}
              stroke={stroke(rs.radiators)}
              strokeWidth={2}
            />
          ))}
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <rect
              key={i}
              x={320 + i * 14}
              y={90}
              width={8}
              height={116}
              fill={tint(rs.radiators)}
              stroke={stroke(rs.radiators)}
              strokeWidth={strokeW(rs.radiators)}
            />
          ))}
          <text x={369} y={82} fontSize={FONT} textAnchor="middle" fill="var(--text-muted)">
            radiators
          </text>
        </g>

        {/* fan assembly + status pill */}
        <g {...hover('fans')} aria-label={`Cooling fans ${fanText}`}>
          <circle
            cx={340}
            cy={226}
            r={10}
            fill="var(--bg-surface)"
            stroke={stroke(rs.radiators)}
            strokeWidth={SW}
          />
          <path
            d="M 340 226 l 0 -8 M 340 226 l 7 4 M 340 226 l -7 4"
            stroke={stroke(rs.radiators)}
            strokeWidth={SW}
          />
          <rect
            x={358}
            y={217}
            width={80}
            height={18}
            rx={9}
            fill="var(--bg-subtle)"
            stroke={stroke(rs.radiators)}
          />
          <text
            x={398}
            y={230}
            fontSize={FONT}
            fontWeight={600}
            textAnchor="middle"
            fill="var(--text-primary)"
          >
            FANS {fanText}
          </text>
        </g>
      </svg>
      {tip !== null && body !== null && (
        <div className="sch-tip" role="tooltip" style={{ left: tip.x, top: tip.y, width: TIP_W }}>
          <div className="sch-tip-title">{body.title}</div>
          <div className="caption">{body.scope}</div>
          {body.rows.length > 0 && (
            <dl>
              {body.rows.map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd className="num">{v}</dd>
                </div>
              ))}
            </dl>
          )}
          {alarms.length > 0 && (
            <ul>
              {alarms.map((a) => (
                <li key={a.id}>
                  <span className={`tag ${a.severity === 'info' ? '' : tintOf(a.severity)}`}>
                    {SEV_ICON[a.severity] ?? '●'} {a.severity}
                  </span>{' '}
                  {a.ruleId} <span className="caption">{a.state.replace('_', ' ')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
