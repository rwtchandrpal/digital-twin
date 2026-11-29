/**
 * Hot-spot chart (architecture §9.5; DECISIONS 28 Nov P6 "Live chart window"). One ECharts
 * instance (useChart): measured FO solid, IEC model dashed, min/max band at aggregated
 * resolutions, load on the right axis, labelled threshold markLines from the THERM.HS rule in
 * GET /asset, the residual area only while COOL.RESIDUAL is active, scenario flags, the forecast
 * readout and 1 h / 24 h / 7 d / 30 d range tabs. Series never use status colours.
 *
 * Playback (P7 decision 5): the range tab's window ending at `at`, fetched for that window only
 * (no ring ticks), a vertical cursor at `at`, threshold colours from the alarms active at `at`,
 * and a "15-min rollup" note when the window starts before the raw horizon. The live history
 * keeps its own state, so Return to Live needs no refetch.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { getEvents, getTelemetry } from '../api.js';
import { thresholdStyles } from '../thresholds.js';
import {
  chartSeries,
  needsRefetch,
  playbackWindow,
  RANGES,
  rangeDisabled,
  trimWindow,
  windowBeforeHorizon,
  type FetchMark,
  type RangeId,
} from '../chartWindow.js';
import { cssVar } from '../echarts.js';
import { fmtAxisTs, fmtSimTs, fmtTemp, NBSP } from '../format.js';
import { forecastText } from '../forecastText.js';
import type { RingPoint } from '../reducers.js';
import { timeZoneOf, useTwin, useView } from '../store.js';
import { rawHorizonMs } from '../view.js';
import { RULE } from '../ruleIds.js';
import { useChart } from '../useChart.js';
import type { TelemetryJson } from '../types.js';
import { PanelTitle } from '../components/common.js';

const CHANNELS = ['hotspot_fo_c', 'hotspot_model_c', 'load_pu', 'residual_k'];
const BAND_MIN_BUCKET_MS = 60_000;
const LOAD_LABEL = 'Load (pu · right)';
// Legend icons drawn to match each series (HMI Pass 3), replacing the default circle-on-line.
const ICON_SOLID = 'path://M0,0 L18,0 L18,2.5 L0,2.5 Z';
const ICON_DASHED =
  'path://M0,0 L5,0 L5,2 L0,2 Z M7,0 L12,0 L12,2 L7,2 Z M14,0 L19,0 L19,2 L14,2 Z';
const ICON_SWATCH = 'path://M0,0 L18,0 L18,7 L0,7 Z';

function toPoints(t: TelemetryJson): RingPoint[] {
  return t.points.map((p) => {
    const c = (k: string) => p.ch[k] ?? { avg: null, min: null, max: null };
    return {
      t: p.t,
      hsFo: c('hotspot_fo_c').avg,
      hsFoMin: c('hotspot_fo_c').min,
      hsFoMax: c('hotspot_fo_c').max,
      hsModel: c('hotspot_model_c').avg,
      load: c('load_pu').avg,
      residual: c('residual_k').avg ?? c('residual_k').max,
    };
  });
}

interface Flag {
  ts: number;
  label: string;
}

export function HotSpotChart() {
  const asset = useTwin((s) => s.asset);
  const live = useTwin((s) => s.data.live);
  const ring = useTwin((s) => s.data.ring);
  const epoch = useTwin((s) => s.data.historyEpoch);
  const view = useView();
  const alarms = view.alarms;
  const playback = view.source === 'playback';
  const pbAt = playback ? view.endMs : null;
  const scenarios = useTwin((s) => s.data.scenarios);
  const [pbHist, setPbHist] = useState<{
    at: number;
    range: RangeId;
    pts: RingPoint[];
    bucketMs: number;
    flags: Flag[];
  } | null>(null);
  const pbSeq = useRef(0);
  const [range, setRange] = useState<RangeId>('24h');
  const [history, setHistory] = useState<{ pts: RingPoint[]; bucketMs: number } | null>(null);
  const [flags, setFlags] = useState<Flag[]>([]);
  const mark = useRef<FetchMark | null>(null);
  const inflight = useRef(false);
  const tz = timeZoneOf(asset);
  const nowSim = live?.simTs ?? null;
  const haveLive = nowSim !== null;
  const clockLive = live === null ? null : { speed: live.speed, paused: live.paused };
  const oneHourOff = rangeDisabled('1h', clockLive, playback);

  // ×3600 running: 1 h is one tick wide, so switch to 24 h (pausing re-enables the 1 h tab).
  useEffect(() => {
    if (oneHourOff && range === '1h') setRange('24h');
  }, [oneHourOff, range]);

  const fetchHistory = (now: number, r: RangeId) => {
    const ms = (RANGES.find((x) => x.id === r) ?? RANGES[0])?.ms ?? 0;
    inflight.current = true;
    Promise.all([getTelemetry(now - ms, now + 1, CHANNELS), getEvents(now - ms, now + 1)])
      .then(([t, ev]) => {
        setHistory({ pts: toPoints(t), bucketMs: t.bucketMs });
        setFlags(ev.scenarios.map((s) => ({ ts: s.ts_start, label: s.type })));
        mark.current = { simMs: now, wallMs: Date.now(), bucketMs: t.bucketMs };
      })
      .catch(() => undefined)
      .finally(() => {
        inflight.current = false;
      });
  };

  // (Re)fetch on range change, on resync (epoch) and once live data first arrives.
  useEffect(() => {
    setHistory(null);
    mark.current = null;
    const now = useTwin.getState().data.live?.simTs;
    if (now !== undefined) fetchHistory(now, range);
  }, [range, epoch, haveLive]);

  // Aggregated ranges: refetch when sim time moved one bucket (≥ 5 wall-s apart).
  useEffect(() => {
    if (nowSim === null || mark.current === null || inflight.current) return;
    if (needsRefetch(range, mark.current, nowSim, Date.now())) fetchHistory(nowSim, range);
  }, [nowSim, range]);

  // Playback: fetch the window ending at the applied `at`; latest request wins.
  useEffect(() => {
    if (pbAt === null) {
      setPbHist(null);
      return;
    }
    const my = ++pbSeq.current;
    const w = playbackWindow(range, pbAt);
    Promise.all([getTelemetry(w.from, w.to + 1, CHANNELS), getEvents(w.from, w.to + 1)])
      .then(([t, ev]) => {
        if (my !== pbSeq.current) return;
        setPbHist({
          at: pbAt,
          range,
          pts: toPoints(t),
          bucketMs: t.bucketMs,
          flags: ev.scenarios.map((x) => ({ ts: x.ts_start, label: x.type })),
        });
      })
      .catch(() => undefined);
  }, [pbAt, range]);

  const list = alarms;
  const residualActive = list.some(
    (a) =>
      a.ruleId === RULE.coolResidual && (a.state === 'ACTIVE_UNACK' || a.state === 'ACTIVE_ACK'),
  );

  const option = useMemo(() => {
    if (asset === null) return null;
    const rangeMs = (RANGES.find((x) => x.id === range) ?? RANGES[0])?.ms ?? 0;
    let pts: RingPoint[];
    let endMs: number;
    let bucketMs: number;
    let fetchedFlags: Flag[];
    if (playback) {
      if (pbHist === null || pbAt === null) return null;
      const w = playbackWindow(range, pbHist.at);
      pts = trimWindow(pbHist.pts, w);
      endMs = pbHist.at;
      bucketMs = pbHist.bucketMs;
      fetchedFlags = pbHist.flags;
    } else {
      if (history === null || nowSim === null) return null;
      pts = chartSeries(range, history.pts, ring, nowSim, { anchor: true });
      endMs = nowSim;
      bucketMs = history.bucketMs;
      fetchedFlags = flags;
    }
    const tp = cssVar('--text-primary');
    const tm = cssVar('--text-muted');
    const grid = cssVar('--border');
    // [revised 28 Nov] Neutral lines; only the rung of the ACTIVE THERM.HS severity is coloured.
    const rule = asset.rules.find((r) => r.id === RULE.thermHs);
    const thresholds = (rule === undefined ? [] : thresholdStyles(rule, list)).map((l) => ({
      yAxis: l.value,
      lineStyle: { color: cssVar(l.color), type: l.type, width: l.width },
      label: {
        formatter: l.label,
        position: 'insideEndTop',
        color: cssVar(l.labelColor),
        fontSize: 11,
      },
    }));
    const from = endMs - rangeMs;
    const allFlags = [
      ...fetchedFlags,
      // Live scenarios only in the live view (no live value leaks into playback).
      ...(playback ? [] : scenarios)
        .filter((s) => typeof s.tsStart === 'number')
        .map((s) => ({ ts: s.tsStart as number, label: s.type })),
    ].filter(
      (f, i, arr) =>
        f.ts > from &&
        f.ts <= endMs &&
        arr.findIndex((g) => g.ts === f.ts && g.label === f.label) === i,
    );
    const flagLines = allFlags.map((f) => ({
      xAxis: f.ts,
      lineStyle: { color: cssVar('--offline'), type: 'dashed', width: 1 },
      label: {
        // Short, horizontal, above the plot (HMI Pass 1): never prints over the limit labels.
        formatter: `⚑ ${f.label.split('_')[0] ?? f.label}`,
        position: 'end',
        distance: 4,
        color: cssVar('--off-fg'),
        fontSize: 11,
      },
    }));
    const cursor = playback
      ? [
          {
            xAxis: endMs,
            lineStyle: { color: cssVar('--text-primary'), type: 'solid', width: 1 },
            label: {
              formatter: `at ${fmtSimTs(endMs, tz).slice(11, 16)}`,
              position: 'end',
              distance: 4,
              color: cssVar('--text-primary'),
              fontSize: 11,
            },
          },
        ]
      : [];
    const showBand = bucketMs >= BAND_MIN_BUCKET_MS && range !== '1h';
    const xy = (f: (p: RingPoint) => number | null) => pts.map((p) => [p.t, f(p)]);
    const series: Record<string, unknown>[] = [];
    if (showBand) {
      series.push(
        {
          name: 'min',
          type: 'line',
          stack: 'band',
          symbol: 'none',
          lineStyle: { opacity: 0 },
          data: xy((p) => p.hsFoMin),
          silent: true,
          tooltip: { show: false },
        },
        {
          name: 'FO min–max',
          type: 'line',
          stack: 'band',
          symbol: 'none',
          lineStyle: { opacity: 0 },
          areaStyle: { color: cssVar('--bg-subtle'), opacity: 1 },
          data: xy((p) =>
            p.hsFoMax === null || p.hsFoMin === null ? null : p.hsFoMax - p.hsFoMin,
          ),
          silent: true,
          tooltip: { show: false },
        },
      );
    }
    if (residualActive) {
      series.push(
        {
          name: 'res-base',
          type: 'line',
          stack: 'res',
          symbol: 'none',
          lineStyle: { opacity: 0 },
          data: xy((p) => p.hsModel),
          silent: true,
          tooltip: { show: false },
        },
        {
          name: 'Residual r',
          type: 'line',
          stack: 'res',
          symbol: 'none',
          lineStyle: { opacity: 0 },
          areaStyle: { color: cssVar('--crit-bg'), opacity: 1 },
          itemStyle: { color: cssVar('--crit-bg'), borderColor: cssVar('--border-strong') },
          data: xy((p) =>
            p.hsFo === null || p.hsModel === null ? null : Math.max(0, p.hsFo - p.hsModel),
          ),
          silent: true,
          tooltip: { show: false },
        },
      );
    }
    // HMI Pass 3: told apart by weight, dash and a non-status hue (never green/amber/red).
    const model = cssVar('--trend-model');
    const loadC = cssVar('--line-secondary');
    series.push(
      {
        name: 'Measured (FO)',
        type: 'line',
        symbol: 'none',
        lineStyle: { color: tp, width: 2 },
        itemStyle: { color: tp },
        data: xy((p) => p.hsFo),
        markLine: {
          symbol: 'none',
          silent: true,
          data: [...thresholds, ...flagLines, ...cursor],
        },
      },
      {
        name: 'IEC 60076-7 model',
        type: 'line',
        symbol: 'none',
        lineStyle: { color: model, width: 1.75, type: [5, 4] },
        itemStyle: { color: model },
        data: xy((p) => p.hsModel),
      },
      {
        name: LOAD_LABEL,
        type: 'line',
        yAxisIndex: 1,
        symbol: 'none',
        lineStyle: { color: loadC, width: 1.25 },
        itemStyle: { color: loadC },
        areaStyle: { color: loadC, opacity: 0.1 },
        data: xy((p) => p.load),
      },
    );
    const withDate = rangeMs > 24 * 3_600_000 || range === '24h';
    return {
      animation: false,
      // Legend row, then a 22 px strip for scenario flags above the plot (HMI Pass 1).
      grid: { left: 44, right: 44, top: 46, bottom: 24 },
      // Centred legend: clear of the °C (left) and pu (right) axis names (HMI Pass 2).
      legend: {
        top: 2,
        left: 'center',
        // Path icons keep their aspect (symbolKeepAspect) inside the 19×14 slot: thin lines,
        // not stretched blocks. Each icon mirrors its series' stroke.
        itemWidth: 19,
        itemHeight: 14,
        symbolKeepAspect: true,
        itemGap: 12,
        textStyle: { color: tm, fontSize: 11 },
        data: [
          {
            name: 'Measured (FO)',
            icon: ICON_SOLID,
            itemStyle: { color: tp, borderWidth: 0 },
          },
          {
            name: 'IEC 60076-7 model',
            icon: ICON_DASHED,
            itemStyle: { color: model, borderWidth: 0 },
          },
          {
            name: LOAD_LABEL,
            icon: ICON_SWATCH,
            itemStyle: { color: loadC, opacity: 0.45, borderWidth: 0 },
          },
          ...(residualActive ? ['Residual r'] : []),
        ],
      },
      tooltip: {
        trigger: 'axis',
        valueFormatter: (v: unknown) => (typeof v === 'number' ? v.toFixed(2) : '—'),
      },
      xAxis: {
        type: 'time',
        min: from,
        max: endMs,
        axisLabel: {
          color: tm,
          fontSize: 11,
          formatter: (v: number) => fmtAxisTs(v, tz, withDate),
        },
        axisLine: { lineStyle: { color: grid } },
      },
      yAxis: [
        {
          type: 'value',
          name: '°C',
          min: (v: { min: number }) => Math.floor(Math.min(v.min, 40) / 10) * 10,
          max: (v: { max: number }) => Math.max(150, Math.ceil(v.max / 10) * 10),
          axisLabel: { color: tm, fontSize: 11 },
          nameTextStyle: { color: tm, fontSize: 11, align: 'right' },
          nameGap: 20,
          splitLine: { lineStyle: { color: grid } },
        },
        {
          type: 'value',
          name: 'pu',
          min: 0,
          max: (v: { max: number }) => Math.max(1.5, Math.ceil(v.max * 10) / 10),
          axisLabel: { color: tm, fontSize: 11 },
          nameTextStyle: { color: tm, fontSize: 11, align: 'left' },
          nameGap: 20,
          splitLine: { show: false },
        },
      ],
      series: series.map((x) => ({ ...x, clip: true })),
    };
  }, [
    asset,
    history,
    ring,
    nowSim,
    range,
    flags,
    scenarios,
    residualActive,
    tz,
    alarms,
    playback,
    pbHist,
    pbAt,
  ]);

  const el = useChart(option);
  const fc = view.forecast;
  const fcText = playback
    ? 'Forecast: not available in playback'
    : fc === null || asset === null
      ? 'Forecast: —'
      : forecastText(
          fc,
          view.latest?.hotspot_fo_c ?? view.model?.hotspot_c ?? null,
          asset.config.forecast.horizonMin / 60,
        );

  return (
    <section className="panel" aria-labelledby="hs-title">
      <PanelTitle
        right={
          <div className="seg tabs" role="tablist" aria-label="Chart range">
            {RANGES.map((r) => {
              const off = rangeDisabled(r.id, clockLive, playback);
              return (
                <button
                  key={r.id}
                  type="button"
                  role="tab"
                  aria-selected={range === r.id}
                  aria-pressed={range === r.id}
                  aria-disabled={off}
                  title={
                    off ? '1 h spans 1 tick at ×3600 — pause or lower speed to inspect' : undefined
                  }
                  style={off ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
                  onClick={() => !off && setRange(r.id)}
                >
                  {r.label}
                </button>
              );
            })}
          </div>
        }
      >
        <span id="hs-title">Hot spot: measured vs IEC model</span>
      </PanelTitle>
      {option === null && <div className="skeleton-block chart" />}
      <div
        ref={el}
        className="chart"
        style={option === null ? { display: 'none' } : undefined}
        role="img"
        aria-label={`Hot-spot chart, ${range}`}
      />
      <div className="chart-readout">
        {fcText}
        {view.latest && view.endMs !== null && (
          <span className="muted">
            {' '}
            · {playback ? 'at' : 'now'} {fmtTemp(view.latest.hotspot_fo_c)}
            {view.resolution === '15m' ? ' (15-min avg)' : ''} at{' '}
            {fmtSimTs(view.endMs, tz).slice(11)}
          </span>
        )}
        {(() => {
          const b = playback ? (pbHist?.bucketMs ?? null) : (history?.bucketMs ?? null);
          if (b === null) return null;
          return (
            <span className="caption">
              {' '}
              · bucket {b >= 60_000 ? `${b / 60_000}${NBSP}min` : `${b / 1000}${NBSP}s`}
            </span>
          );
        })()}
        {playback &&
          asset !== null &&
          pbAt !== null &&
          windowBeforeHorizon(playbackWindow(range, pbAt), rawHorizonMs(asset)) && (
            <span className="tag off" style={{ marginLeft: 6 }}>
              15-min rollup (before raw horizon)
            </span>
          )}
      </div>
    </section>
  );
}
