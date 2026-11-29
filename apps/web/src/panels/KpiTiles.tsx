/**
 * KPI tiles (architecture §9.4/§9.5/§9.7): load in pu / MVA / A at nominal LV voltage; hot spot
 * (FO, `model` tag when the model value is shown); loss of life + 24 h equivalent; RUL at V = 1
 * plus DP (`illustrative`). Left border in a status colour only when the KPI is abnormal.
 */
import type { ReactNode } from 'react';
import { rulNominalYears } from '@twin/domain';
import {
  fmtHours,
  fmtLvCurrent,
  fmtMva,
  fmtPct,
  fmtPu,
  fmtTemp,
  fmtV,
  fmtYears,
  fmtDp,
  NBSP,
} from '../format.js';
import { kpiLoadState, regionStates, type RegionState } from '../schematic.js';
import { RULE, RULE_PREFIX } from '../ruleIds.js';
import { BAR_SCALE, barFill, barPct, type Scale } from '../analog.js';
import { thresholdStyles, type LineStyle } from '../thresholds.js';
import { timeZoneOf, useTwin, useView } from '../store.js';
import { SrcBadge, StaleNote, Tag } from '../components/common.js';

function split(s: string): { v: string; u: string } {
  const i = s.indexOf(NBSP);
  return i < 0 ? { v: s, u: '' } : { v: s.slice(0, i), u: s.slice(i + 1) };
}

interface BarSpec {
  value: number | null;
  scale: Scale;
  /** Limit ticks from the rule ladder (thresholds.ts); empty for an unruled quantity. */
  lines: readonly LineStyle[];
  label: string;
}

/** Slim analog range bar: neutral fill, coloured only while the rule has an ACTIVE instance. */
function AnalogBar({ bar, stale }: { bar: BarSpec; stale: boolean }) {
  const pct = barPct(bar.value, bar.scale);
  const fill = stale ? '--offline' : barFill(bar.lines);
  return (
    <div
      className="abar"
      role="meter"
      aria-label={`${bar.label}, scale ${bar.scale.min}–${bar.scale.max}`}
      aria-valuemin={bar.scale.min}
      aria-valuemax={bar.scale.max}
      aria-valuenow={bar.value ?? undefined}
    >
      {pct !== null && (
        <span className="fill" style={{ width: `${pct}%`, background: `var(${fill})` }} />
      )}
      {bar.lines.map((l) => {
        const p = barPct(l.value, bar.scale);
        return p === null ? null : (
          <span
            key={l.value}
            className="tick"
            title={l.label}
            style={{ left: `${p}%`, background: l.active ? `var(${l.color})` : undefined }}
          />
        );
      })}
    </div>
  );
}

function Tile({
  label,
  value,
  sub,
  state,
  tags,
  stale,
  bar,
}: {
  label: string;
  value: string;
  sub?: ReactNode;
  state?: RegionState;
  tags?: ReactNode;
  stale: boolean;
  bar?: BarSpec;
}) {
  const { v, u } = split(value);
  return (
    <div className={`kpi-tile${state ? ` s-${state}` : ''}${stale ? ' stale' : ''}`}>
      <div className="kpi-label">
        {label}
        {tags}
      </div>
      <div className="kpi">
        {v}
        {u !== '' && <span className="unit">{NBSP + u}</span>}
      </div>
      {bar !== undefined && <AnalogBar bar={bar} stale={stale} />}
      {sub !== undefined && <div className="kpi-sub num">{sub}</div>}
    </div>
  );
}

export function KpiTiles() {
  const asset = useTwin((s) => s.asset);
  // Live or reconstructed (playback) values, never mixed (view.ts).
  const live = useView();
  const conn = useTwin((s) => s.data.conn);
  const list = live.alarms;
  const tz = timeZoneOf(asset);
  const playback = live.source === 'playback';
  const comms = list.find(
    (a) =>
      a.ruleId.startsWith(RULE_PREFIX.commsStale) &&
      a.state !== 'NORMAL' &&
      a.state !== 'RTN_UNACK',
  );
  // In playback a COMMS.STALE active at `at` still greys the values (they were stale then).
  const stale = (!playback && conn !== 'live') || comms !== undefined;
  const staleSince = !playback && conn !== 'live' ? live.endMs : (comms?.raisedAt ?? null);

  if (asset === null || live.loading)
    return (
      <section className="panel" aria-label="Key values">
        <div className="kpis">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton-block" style={{ minHeight: 72 }} />
          ))}
        </div>
      </section>
    );

  const cfg = asset.config;
  const baseMva = cfg.assumptions.puBaseMva;
  const lvKv = cfg.assumptions.nameplate.lvKv;
  const loadPu = live.latest?.load_pu ?? null;
  const max = live.latestMax;
  const mva = loadPu === null ? null : loadPu * baseMva;
  const rs = regionStates(list, null);
  const foBad = rs.foProbe !== null;
  const hs = foBad ? (live.model?.hotspot_c ?? null) : (live.latest?.hotspot_fo_c ?? null);
  const ag = live.ageing;
  const rul = ag === null ? null : rulNominalYears(ag.lol_h, cfg.ageing);
  const hsState = rs.windings;
  const linesOf = (id: string): LineStyle[] => {
    const rule = asset.rules.find((r) => r.id === id);
    return rule === undefined ? [] : thresholdStyles(rule, list);
  };

  return (
    <section className="panel" aria-label="Key values">
      <div className="kpis">
        <Tile
          label="Load"
          value={fmtPu(loadPu)}
          state={kpiLoadState(list)}
          stale={stale}
          bar={{
            value: loadPu,
            scale: BAR_SCALE.loadPu,
            lines: linesOf(RULE.loadOver),
            label: 'Load (pu)',
          }}
          sub={
            <>
              {fmtMva(mva)} · {fmtLvCurrent(mva, lvKv)} @ {lvKv}
              {NBSP}kV (nom)
              {max?.load_pu !== undefined && <> · 15-min max {fmtPu(max.load_pu)}</>}
            </>
          }
        />
        <Tile
          label="Hot spot"
          value={fmtTemp(hs)}
          state={hsState}
          stale={stale}
          bar={{
            value: hs,
            scale: BAR_SCALE.hotspotC,
            lines: linesOf(RULE.thermHs),
            label: 'Hot spot (°C)',
          }}
          tags={
            <>
              {foBad ? (
                <Tag title="FO probe faulted: IEC 60076-7 model value shown">model</Tag>
              ) : (
                <span className="caption">FO</span>
              )}
              {live.resolution === '15m' && (
                <Tag title="Before the raw horizon: 15-min rollup average">15-min avg</Tag>
              )}
            </>
          }
          sub={
            max?.hotspot_fo_c !== undefined && !foBad ? (
              <>
                15-min max {fmtTemp(max.hotspot_fo_c)} · {fmtV(ag?.v)}
              </>
            ) : (
              <>
                model {fmtTemp(live.model?.hotspot_c)} · {fmtV(ag?.v)}
              </>
            )
          }
        />
        <Tile
          label="Loss of life"
          value={fmtPct(ag?.lolPct)}
          stale={stale}
          tags={<SrcBadge src={asset.sources['ageing.normalLifeH']} />}
          bar={{
            value: ag?.lolPct ?? null,
            scale: BAR_SCALE.lifePct,
            lines: [],
            label: 'Insulation life consumed (%)',
          }}
          sub={
            playback ? (
              <span className="caption">24 h equivalent: not available in playback</span>
            ) : (
              <>
                +{fmtHours(ag?.eq24h_h)}/24{NBSP}h equivalent
              </>
            )
          }
        />
        <Tile
          label="Remaining life"
          value={fmtYears(rul)}
          stale={stale}
          tags={<SrcBadge src={asset.sources['ageing.normalLifeH']} />}
          sub={
            <>
              @ V = 1 · DP ≈ {fmtDp(ag?.dp)} <Tag>illustrative</Tag>
            </>
          }
        />
      </div>
      {stale && (
        <div style={{ marginTop: 8 }}>
          <StaleNote sinceMs={staleSince} timeZone={tz} />
        </div>
      )}
    </section>
  );
}
