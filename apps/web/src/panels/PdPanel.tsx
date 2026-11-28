/**
 * Partial discharge panel (architecture §9.5 [revised 28 Nov]; DECISIONS 28 Nov P6 (2)).
 * Bars: "max pC, 1-h mean" over 24 h, aggregated in the browser from raw 1-m buckets (rollups
 * have no PD average), with the learned baseline and the 2× / 5× limit lines (PD.LEVEL ladder ×
 * baseline). Pulse-rate sparkline, ρ readout and an `H₂ corroborates` chip.
 *
 * Playback (P7 decision 4): the 24 h raw window ending at `at` when that whole window is inside
 * the raw horizon (otherwise the rollup has no PD average: "not available (15-min history)").
 * ρ, baseline and the H₂ chip are not reconstructed, so they read "n/a in playback" and the
 * limit lines (ratio × baseline) are not drawn; PD.LEVEL at `at` is shown as a tag.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { getTelemetry } from '../api.js';
import { cssVar } from '../echarts.js';
import { fmtAxisTs, fmtPc, fmtPps, fmtRatio, NBSP } from '../format.js';
import { hourlyMeans, rollingHourMean, type HourMean } from '../pd.js';
import { timeZoneOf, useTwin, useView } from '../store.js';
import { rawHorizonMs } from '../view.js';
import { RULE } from '../ruleIds.js';
import { tintOf } from '../schematic.js';
import { thresholdStyles } from '../thresholds.js';
import { useChart } from '../useChart.js';
import { PanelTitle, Tag } from '../components/common.js';

const HOUR_MS = 3_600_000;
const WINDOW_MS = 24 * HOUR_MS;
const MINUTES_24H = 1440;
const REFETCH_MIN_WALL_MS = 5000;

export function PdPanel() {
  const asset = useTwin((s) => s.asset);
  const view = useView();
  const pd = view.pd;
  const nowSim = useTwin((s) => s.data.live?.simTs ?? null);
  const epoch = useTwin((s) => s.data.historyEpoch);
  const alarms = view.alarms;
  const playback = view.source === 'playback';
  const pbAt = playback ? view.endMs : null;
  const pbRaw = pbAt !== null && asset !== null && pbAt - WINDOW_MS >= rawHorizonMs(asset);
  const [pbData, setPbData] = useState<{
    pc: HourMean[];
    pps: HourMean[];
    rolling: number | null;
  } | null>(null);
  const pbSeq = useRef(0);
  const [data, setData] = useState<{
    pc: HourMean[];
    pps: HourMean[];
    rolling: number | null;
  } | null>(null);
  const mark = useRef<{ hour: number; wall: number } | null>(null);
  const tz = timeZoneOf(asset);
  const haveLive = nowSim !== null;

  const fetch24h = (now: number) => {
    mark.current = { hour: Math.floor(now / HOUR_MS), wall: Date.now() };
    getTelemetry(now - WINDOW_MS, now + 1, ['pd_max_pc', 'pd_rate_pps'], MINUTES_24H)
      .then((t) => {
        const pcMin = t.points.map((p) => ({ t: p.t, avg: p.ch.pd_max_pc?.avg ?? null }));
        const ppsMin = t.points.map((p) => ({ t: p.t, avg: p.ch.pd_rate_pps?.avg ?? null }));
        setData({
          pc: hourlyMeans(pcMin),
          pps: hourlyMeans(ppsMin),
          rolling: rollingHourMean(pcMin, now),
        });
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    setData(null);
    const now = useTwin.getState().data.live?.simTs;
    if (now !== undefined) fetch24h(now);
  }, [epoch, haveLive]);

  // Refetch when the sim hour changes (≥ 5 wall-s apart).
  useEffect(() => {
    if (nowSim === null || mark.current === null) return;
    if (
      Math.floor(nowSim / HOUR_MS) !== mark.current.hour &&
      Date.now() - mark.current.wall >= REFETCH_MIN_WALL_MS
    )
      fetch24h(nowSim);
  }, [nowSim]);

  useEffect(() => {
    if (pbAt === null || !pbRaw) {
      setPbData(null);
      return;
    }
    const my = ++pbSeq.current;
    getTelemetry(pbAt - WINDOW_MS, pbAt + 1, ['pd_max_pc', 'pd_rate_pps'], MINUTES_24H)
      .then((t) => {
        if (my !== pbSeq.current) return;
        const pcMin = t.points.map((p) => ({ t: p.t, avg: p.ch.pd_max_pc?.avg ?? null }));
        const ppsMin = t.points.map((p) => ({ t: p.t, avg: p.ch.pd_rate_pps?.avg ?? null }));
        setPbData({
          pc: hourlyMeans(pcMin),
          pps: hourlyMeans(ppsMin),
          rolling: rollingHourMean(pcMin, pbAt),
        });
      })
      .catch(() => undefined);
  }, [pbAt, pbRaw]);

  const shown = playback ? pbData : data;
  const rule = asset?.rules.find((r) => r.id === RULE.pdLevel);
  const base = pd?.baselinePc ?? null;
  const pdLevel = alarms.find(
    (a) => a.ruleId === RULE.pdLevel && (a.state === 'ACTIVE_UNACK' || a.state === 'ACTIVE_ACK'),
  );

  const option = useMemo(() => {
    if (shown === null || asset === null) return null;
    const tm = cssVar('--text-muted');
    const lines: Record<string, unknown>[] = [];
    if (base !== null) {
      lines.push({
        yAxis: base,
        lineStyle: { color: tm, type: 'dotted', width: 1 },
        label: {
          formatter: `baseline ${fmtPc(base)}`,
          position: 'insideEndTop',
          color: tm,
          fontSize: 10,
        },
      });
      // [revised 28 Nov] Neutral 2×/5× lines; only the rung of the ACTIVE PD.LEVEL severity is coloured.
      const styles =
        rule === undefined
          ? []
          : thresholdStyles(rule, alarms, { scale: base, unit: 'pC', ratio: true });
      for (const l of styles)
        lines.push({
          yAxis: l.value,
          lineStyle: { color: cssVar(l.color), type: l.type, width: l.width },
          label: {
            formatter: l.label,
            position: 'insideEndTop',
            color: cssVar(l.labelColor),
            fontSize: 10,
          },
        });
    }
    return {
      animation: false,
      grid: { left: 40, right: 12, top: 12, bottom: 24 },
      tooltip: {
        trigger: 'axis',
        valueFormatter: (v: unknown) => (typeof v === 'number' ? `${v.toFixed(1)} pC` : '—'),
      },
      xAxis: {
        type: 'time',
        axisLabel: { color: tm, fontSize: 10, formatter: (v: number) => fmtAxisTs(v, tz, false) },
      },
      yAxis: {
        type: 'value',
        name: 'pC',
        min: 0,
        max: (v: { max: number }) =>
          Math.ceil(Math.max(v.max, base === null ? 0 : 5.5 * base) / 10) * 10,
        axisLabel: { color: tm, fontSize: 10 },
        nameTextStyle: { color: tm },
        splitLine: { lineStyle: { color: cssVar('--border') } },
      },
      series: [
        {
          name: 'max pC, 1-h mean',
          type: 'bar',
          barMaxWidth: 10,
          itemStyle: { color: cssVar('--border-strong') },
          data: shown.pc.map((h) => [h.t + HOUR_MS / 2, h.mean]),
          markLine: { symbol: 'none', silent: true, data: lines },
        },
      ],
    };
  }, [shown, asset, base, rule, tz, alarms]);

  const el = useChart(option);

  const spark = (() => {
    if (shown === null || shown.pps.length < 2) return null;
    const vals = shown.pps.map((h) => h.mean);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const w = 120;
    const hgt = 24;
    return vals
      .map(
        (v, i) =>
          `${((i / (vals.length - 1)) * w).toFixed(1)},${(hgt - ((v - lo) / (hi - lo || 1)) * hgt).toFixed(1)}`,
      )
      .join(' ');
  })();

  return (
    <section className="panel" aria-labelledby="pd-title">
      <PanelTitle
        right={
          pdLevel !== undefined && playback ? (
            <Tag
              kind={tintOf(
                pdLevel.severity === 'info'
                  ? null
                  : (pdLevel.severity as Parameters<typeof tintOf>[0]),
              )}
            >
              PD.LEVEL {pdLevel.severity}
            </Tag>
          ) : pd?.confirmedByH2 ? (
            <Tag kind="warn">H₂ corroborates</Tag>
          ) : undefined
        }
      >
        <span id="pd-title">Partial discharge</span>
      </PanelTitle>
      {playback && !pbRaw ? (
        <p className="empty chart-sm-empty">
          PD chart not available (15-min history: rollups have no PD average)
        </p>
      ) : (
        option === null && <div className="skeleton-block chart-sm" />
      )}
      <div
        ref={el}
        className="chart-sm"
        style={option === null ? { display: 'none' } : undefined}
        role="img"
        aria-label="PD max pC, 1-hour means, last 24 h"
      />
      <p className="caption" style={{ margin: '2px 0 6px' }}>
        max pC, 1-h mean · {playback ? '24 h to the playback time' : `last 24${NBSP}h`} ·{' '}
        {playback
          ? 'baseline and 2×/5× limits not available in playback'
          : 'learned baseline (trend-based, not calibrated pC)'}
      </p>
      <div className="row num" style={{ justifyContent: 'space-between' }}>
        <span>
          ρ <strong>{playback ? 'n/a in playback' : fmtRatio(pd?.rho)}</strong>
        </span>
        <span>1-h mean {playback ? fmtPc(shown?.rolling) : fmtPc(pd?.mean1hPc)}</span>
      </div>
      <div className="row num" style={{ justifyContent: 'space-between', marginTop: 6 }}>
        <span className="caption">pulse rate (24 h)</span>
        {spark === null ? (
          <span className="caption">—</span>
        ) : (
          <svg width="120" height="24" aria-hidden="true">
            <polyline points={spark} fill="none" stroke="var(--text-muted)" strokeWidth="1.5" />
          </svg>
        )}
        <span>{fmtPps(shown?.pps.at(-1)?.mean)}</span>
      </div>
      {!playback && data?.rolling !== undefined && data.rolling !== null && (
        <p className="caption" style={{ margin: '6px 0 0' }} data-testid="pd-rolling">
          rolling hour from history {fmtPc(data.rolling)} (core {fmtPc(pd?.mean1hPc)})
        </p>
      )}
    </section>
  );
}
