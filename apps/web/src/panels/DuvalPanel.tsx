/**
 * Duval Triangle 1 panel (architecture §4.4, §9.5). Zones from @twin/domain DUVAL_ZONES as very
 * light neutral fills (alternating --bg-subtle / --bg-surface) with grey borders and labels, not the
 * usual rainbow. Gate banner when not evaluated. Incremental trajectory as a grey polyline with
 * the latest point coloured by DGA status; cumulative point as a hollow marker. 7-gas table with
 * band chips (gasBand) and the 24 h OLS slope.
 */
import { useEffect, useRef, useState } from 'react';
import {
  BANDED_GASES,
  DUVAL_ZONES,
  GASES,
  gasBand,
  type BandedGas,
  type DuvalZone,
  type Gas,
} from '@twin/domain';
import { getDga } from '../api.js';
import { duvalTrajectory, svgHeight, triangleToSvg, zonePolygonSvg } from '../duvalView.js';
import { fmtGas, fmtPpmPerDay } from '../format.js';
import { useTwin, useView } from '../store.js';
import type { DgaJson } from '../types.js';
import { PanelTitle, Tag } from '../components/common.js';

const SIZE = { w: 260, pad: 14 };
const DAY_MS = 86_400_000;
const FETCH_DAYS = 30;
const GAS_LABEL: Readonly<Record<Gas, string>> = {
  h2: 'H₂',
  ch4: 'CH₄',
  c2h6: 'C₂H₆',
  c2h4: 'C₂H₄',
  c2h2: 'C₂H₂',
  co: 'CO',
  co2: 'CO₂',
};
const statusColor = (s: number | null): string =>
  s === 3 ? 'var(--crit)' : s === 2 ? 'var(--warn)' : 'var(--offline)';
const bandTint = (b: number): 'warn' | 'crit' | undefined =>
  b >= 3 ? 'crit' : b === 2 ? 'warn' : undefined;

function centroid(zone: DuvalZone): { x: number; y: number } {
  const pts = zonePolygonSvg(DUVAL_ZONES[zone], SIZE)
    .split(' ')
    .map((p) => p.split(',').map(Number) as [number, number]);
  const x = pts.reduce((a, p) => a + p[0], 0) / pts.length;
  const y = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  return { x, y };
}

export function DuvalPanel() {
  const asset = useTwin((s) => s.asset);
  const view = useView();
  // Live or reconstructed (playback: latest DGA ≤ at, trajectory up to at; P7 decision 4).
  const lastDga = view.lastDga;
  const playback = view.source === 'playback';
  const pbAt = playback ? view.endMs : null;
  const dgaLiveStore = useTwin((s) => s.data.dgaLive);
  const [pbFetched, setPbFetched] = useState<DgaJson[] | null>(null);
  const pbSeq = useRef(0);
  const epoch = useTwin((s) => s.data.historyEpoch);
  const haveLive = useTwin((s) => s.data.live !== null);
  const [fetched, setFetched] = useState<DgaJson[] | null>(null);

  useEffect(() => {
    setFetched(null);
    const now = useTwin.getState().data.live?.simTs;
    if (now === undefined) return;
    getDga(now - FETCH_DAYS * DAY_MS, now + 1)
      .then(setFetched)
      .catch(() => undefined);
  }, [epoch, haveLive]);

  useEffect(() => {
    if (pbAt === null) {
      setPbFetched(null);
      return;
    }
    const my = ++pbSeq.current;
    getDga(pbAt - FETCH_DAYS * DAY_MS, pbAt + 1)
      .then((d) => {
        if (my === pbSeq.current) setPbFetched(d);
      })
      .catch(() => undefined);
  }, [pbAt]);

  const source = playback ? pbFetched : fetched;
  const traj = source === null ? [] : duvalTrajectory(source, playback ? [] : dgaLiveStore);
  const evaluated = lastDga?.gated === true;
  const cum = lastDga?.duvalCumulative ?? null;
  const h = svgHeight(SIZE);
  const zones = Object.keys(DUVAL_ZONES) as DuvalZone[];
  const pts = traj
    .map((t) => (t.point.xy === null ? null : triangleToSvg(t.point.xy, SIZE)))
    .filter((p): p is { x: number; y: number } => p !== null);
  const latest = traj.at(-1);
  const latestXY = pts.at(-1);
  // Hollow cumulative marker only once evaluated: a healthy background sits in T2 (§4.4), and
  // drawing it under a "Not evaluated" banner would still read as a diagnosis (AI choice, for review).
  const cumXY = cum?.evaluated === true && cum.xy !== null ? triangleToSvg(cum.xy, SIZE) : null;
  const limits = asset?.config.dga.rate.limitsPpmPerDay as Record<string, number> | undefined;

  return (
    <section className="panel" aria-labelledby="duval-title">
      <PanelTitle
        right={
          lastDga === null ? undefined : evaluated && lastDga.zone ? (
            <span className="tag chip">DGA.{lastDga.zone}</span>
          ) : !evaluated ? (
            // Gate status in the title row (HMI Pass 1: saves a banner line in Band 2).
            <span className="tag" role="status">
              {lastDga.status === 1 || lastDga.status === null
                ? 'Not evaluated: DGA normal (Status 1)'
                : `Not evaluated: gate closed (Status ${lastDga.status}, gas sum below the gate)`}
            </span>
          ) : undefined
        }
      >
        <span id="duval-title">Duval triangle 1</span>
      </PanelTitle>
      {lastDga === null ? (
        <div className="skeleton-block" style={{ minHeight: 200 }} />
      ) : (
        <>
          <div className="duval-plot">
            <svg viewBox={`0 0 ${SIZE.w} ${h}`} role="img" aria-label="Duval triangle 1">
              {zones.map((z, i) => (
                <polygon
                  key={z}
                  points={zonePolygonSvg(DUVAL_ZONES[z], SIZE)}
                  fill={i % 2 === 0 ? 'var(--bg-subtle)' : 'var(--bg-surface)'}
                  stroke="var(--line-secondary)"
                  strokeWidth="1"
                />
              ))}
              {zones.map((z) => {
                const c = centroid(z);
                return (
                  <text
                    key={z}
                    x={c.x}
                    y={c.y + 4}
                    fontSize={z === 'PD' ? 7 : 13}
                    textAnchor="middle"
                    fill="var(--text-muted)"
                    className="halo"
                  >
                    {z === 'PD' ? '' : z}
                  </text>
                );
              })}
              <text
                x={SIZE.w / 2}
                y={SIZE.pad - 3}
                fontSize="12"
                textAnchor="middle"
                fill="var(--text-muted)"
                className="halo"
              >
                CH₄
              </text>
              <text
                x={SIZE.pad - 4}
                y={h - 2}
                fontSize="12"
                fill="var(--text-muted)"
                className="halo"
              >
                C₂H₂
              </text>
              <text
                x={SIZE.w - SIZE.pad - 20}
                y={h - 2}
                fontSize="12"
                fill="var(--text-muted)"
                className="halo"
              >
                C₂H₄
              </text>
              {pts.length > 1 && (
                <polyline
                  points={pts.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="none"
                  stroke="var(--text-muted)"
                  strokeWidth="1.5"
                />
              )}
              {cumXY !== null && (
                <circle
                  cx={cumXY.x}
                  cy={cumXY.y}
                  r="5"
                  fill="none"
                  stroke="var(--text-secondary)"
                  strokeWidth="1.5"
                >
                  <title>Cumulative point (all gas)</title>
                </circle>
              )}
              {latestXY !== undefined && latest !== undefined && (
                <circle
                  cx={latestXY.x}
                  cy={latestXY.y}
                  r="5"
                  fill={statusColor(latest.status)}
                  stroke="var(--text-primary)"
                  strokeWidth="1"
                >
                  <title>Latest incremental point (increase since onset)</title>
                </circle>
              )}
            </svg>
            <p className="caption duval-legend">
              ● incremental (since onset)
              <br />○ cumulative
              <br />
              IEC 60599 Annex [V %, C boundaries]
            </p>
          </div>
          <table className="gas">
            <thead>
              <tr>
                <th>Gas</th>
                <th style={{ textAlign: 'right' }}>Value</th>
                <th>Band</th>
                <th style={{ textAlign: 'right' }}>24 h slope</th>
              </tr>
            </thead>
            <tbody>
              {GASES.map((g) => {
                const v = lastDga.ppm[g];
                const banded = (BANDED_GASES as readonly string[]).includes(g);
                const b = banded && asset ? gasBand(g as BandedGas, v, asset.config.dga) : null;
                const slope = lastDga.rates?.[g] ?? null;
                const lim = limits?.[g];
                const over = slope !== null && lim !== undefined && slope > lim;
                return (
                  <tr key={g}>
                    <td>{GAS_LABEL[g]}</td>
                    <td className="num">{fmtGas(g, v)}</td>
                    <td>
                      {b === null ? (
                        <span className="caption">—</span>
                      ) : (
                        <Tag kind={bandTint(b)}>L{b}</Tag>
                      )}
                    </td>
                    <td className="num">
                      {slope === null ? <span className="caption">—</span> : fmtPpmPerDay(slope)}
                      {over && (
                        <>
                          {' '}
                          <Tag kind="warn">▲ &gt; {lim}</Tag>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
