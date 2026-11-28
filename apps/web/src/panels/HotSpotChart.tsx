/**
 * Hot-spot chart (architecture §9.5; DECISIONS 28 Nov P6 "Live chart window"). One ECharts
 * instance (useChart): measured FO solid, IEC model dashed, min/max band at aggregated
 * resolutions, load on the right axis, labelled threshold markLines from the THERM.HS rule in
 * GET /asset, the residual area only while COOL.RESIDUAL is active, scenario flags, the forecast
 * readout and 1 h / 24 h / 7 d / 30 d range tabs. Series never use status colours.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { getEvents, getTelemetry } from '../api.js';
import { chartSeries, needsRefetch, RANGES, type FetchMark, type RangeId } from '../chartWindow.js';
import { cssVar } from '../echarts.js';
import { fmtAxisTs, fmtDurationMin, fmtSimTs, fmtTemp, NBSP } from '../format.js';
import type { RingPoint } from '../reducers.js';
import { alarmList, timeZoneOf, useTwin } from '../store.js';
import { useChart } from '../useChart.js';
import type { TelemetryJson } from '../types.js';
import { PanelTitle } from '../components/common.js';

const CHANNELS = ['hotspot_fo_c', 'hotspot_model_c', 'load_pu', 'residual_k'];
const BAND_MIN_BUCKET_MS = 60_000;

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
  const alarms = useTwin((s) => s.data.alarms);
  const scenarios = useTwin((s) => s.data.scenarios);
  const [range, setRange] = useState<RangeId>('24h');
  const [history, setHistory] = useState<{ pts: RingPoint[]; bucketMs: number } | null>(null);
  const [flags, setFlags] = useState<Flag[]>([]);
  const mark = useRef<FetchMark | null>(null);
  const inflight = useRef(false);
  const tz = timeZoneOf(asset);
  const nowSim = live?.simTs ?? null;
  const haveLive = nowSim !== null;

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

  const list = alarmList(alarms);
  const residualActive = list.some(
    (a) => a.ruleId === 'COOL.RESIDUAL' && (a.state === 'ACTIVE_UNACK' || a.state === 'ACTIVE_ACK'),
  );

  const option = useMemo(() => {
    if (asset === null || history === null || nowSim === null) return null;
    const rangeMs = (RANGES.find((x) => x.id === range) ?? RANGES[0])?.ms ?? 0;
    const pts = chartSeries(range, history.pts, ring, nowSim);
    const tp = cssVar('--text-primary');
    const tm = cssVar('--text-muted');
    const grid = cssVar('--border');
    const rule = asset.rules.find((r) => r.id === 'THERM.HS');
    const ref = rule?.standardRef;
    const conf = ref?.confidence === 'check' ? ' [C]' : ref?.confidence === 'design' ? ' [D]' : '';
    const lineStyleFor = (sev: string) =>
      sev === 'info'
        ? { color: cssVar('--offline'), type: 'dotted', width: 1 }
        : sev === 'warning'
          ? { color: cssVar('--warn'), type: 'solid', width: 1 }
          : sev === 'alarm'
            ? { color: cssVar('--crit'), type: 'solid', width: 1 }
            : { color: cssVar('--crit'), type: 'solid', width: 2 };
    const thresholds = (rule?.ladder ?? []).map((l) => ({
      yAxis: l.setpoint as unknown as number,
      lineStyle: lineStyleFor(l.severity),
      label: {
        formatter: `${l.setpoint as unknown as number}${NBSP}°C · ${ref?.id ?? ''}${conf}`,
        position: 'insideEndTop',
        color: tm,
        fontSize: 10,
      },
    }));
    const from = nowSim - rangeMs;
    const allFlags = [
      ...flags,
      ...scenarios
        .filter((s) => typeof s.tsStart === 'number')
        .map((s) => ({ ts: s.tsStart as number, label: s.type })),
    ].filter(
      (f, i, arr) =>
        f.ts > from &&
        f.ts <= nowSim &&
        arr.findIndex((g) => g.ts === f.ts && g.label === f.label) === i,
    );
    const flagLines = allFlags.map((f) => ({
      xAxis: f.ts,
      lineStyle: { color: cssVar('--offline'), type: 'dashed', width: 1 },
      label: {
        formatter: `▲ ${f.label}`,
        position: 'insideEndTop',
        color: cssVar('--off-fg'),
        fontSize: 10,
      },
    }));
    const showBand = history.bucketMs >= BAND_MIN_BUCKET_MS && range !== '1h';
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
          name: 'Residual (measured − model)',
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
    series.push(
      {
        name: 'Measured (FO)',
        type: 'line',
        symbol: 'none',
        lineStyle: { color: tp, width: 1.5 },
        itemStyle: { color: tp },
        data: xy((p) => p.hsFo),
        markLine: { symbol: 'none', silent: true, data: [...thresholds, ...flagLines] },
      },
      {
        name: 'IEC 60076-7 model',
        type: 'line',
        symbol: 'none',
        lineStyle: { color: tm, width: 1.5, type: 'dashed' },
        itemStyle: { color: tm },
        data: xy((p) => p.hsModel),
      },
      {
        name: 'Load',
        type: 'line',
        yAxisIndex: 1,
        symbol: 'none',
        lineStyle: { color: tm, width: 1, opacity: 0.6 },
        itemStyle: { color: tm },
        data: xy((p) => p.load),
      },
    );
    const withDate = rangeMs > 24 * 3_600_000 || range === '24h';
    return {
      animation: false,
      grid: { left: 48, right: 48, top: 28, bottom: 28 },
      legend: {
        top: 0,
        textStyle: { color: tm, fontSize: 11 },
        data: [
          'Measured (FO)',
          'IEC 60076-7 model',
          'Load',
          ...(residualActive ? ['Residual (measured − model)'] : []),
        ],
      },
      tooltip: {
        trigger: 'axis',
        valueFormatter: (v: unknown) => (typeof v === 'number' ? v.toFixed(2) : '—'),
      },
      xAxis: {
        type: 'time',
        min: from,
        max: nowSim,
        axisLabel: {
          color: tm,
          fontSize: 10,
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
          axisLabel: { color: tm, fontSize: 10 },
          nameTextStyle: { color: tm },
          splitLine: { lineStyle: { color: grid } },
        },
        {
          type: 'value',
          name: 'pu',
          min: 0,
          max: (v: { max: number }) => Math.max(1.5, Math.ceil(v.max * 10) / 10),
          axisLabel: { color: tm, fontSize: 10 },
          nameTextStyle: { color: tm },
          splitLine: { show: false },
        },
      ],
      series,
    };
  }, [asset, history, ring, nowSim, range, flags, scenarios, residualActive, tz]);

  const el = useChart(option);
  const fc = live?.forecast ?? null;
  const fcText =
    fc === null
      ? 'Forecast: —'
      : fc.to110Min === null && fc.to120Min === null && fc.to140Min === null
        ? `Forecast at current load: no limit crossing within ${asset ? asset.config.forecast.horizonMin / 60 : 6}${NBSP}h`
        : `Forecast at current load: 110${NBSP}°C in ${fmtDurationMin(fc.to110Min)} · 120${NBSP}°C in ${fmtDurationMin(fc.to120Min)} · 140${NBSP}°C in ${fmtDurationMin(fc.to140Min)}`;

  return (
    <section className="panel" aria-labelledby="hs-title">
      <PanelTitle
        right={
          <div className="seg tabs" role="tablist" aria-label="Chart range">
            {RANGES.map((r) => (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={range === r.id}
                aria-pressed={range === r.id}
                onClick={() => setRange(r.id)}
              >
                {r.label}
              </button>
            ))}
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
        {live?.latest && (
          <span className="muted">
            {' '}
            · now {fmtTemp(live.latest.hotspot_fo_c)} at {fmtSimTs(live.simTs, tz).slice(11)}
          </span>
        )}
        {history !== null && (
          <span className="caption">
            {' '}
            · bucket{' '}
            {history.bucketMs >= 60_000
              ? `${history.bucketMs / 60_000}${NBSP}min`
              : `${history.bucketMs / 1000}${NBSP}s`}
          </span>
        )}
      </div>
    </section>
  );
}
