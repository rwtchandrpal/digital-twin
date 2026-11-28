/**
 * P7 playback logic (architecture §6.4 /events + /playback/state, §9.5 Playback; DECISIONS
 * 28 Nov "P7 spec decisions" 4, 5, 6, 12).
 *
 * Expected behaviour:
 *  - Markers (decision 12): alarm raises only (from_state null or NORMAL → ACTIVE_*):
 *    critical/alarm → 'crit', warning → 'warn', sensor → 'off' tick, info skipped; acks, RTN,
 *    escalations and clears skipped. Scenarios → 'scenario' flags at ts_start; control actions →
 *    'action' ticks. Only ts in [from, to]; sorted by ts. Position = (ts − from)/(to − from).
 *  - Pacer (decision 6): scrub is debounced 150 ms (trailing); latest request wins (older ones
 *    aborted, and a slow older response never overwrites a newer one); jump() is immediate;
 *    play advances 1 sim-h per wall-s and bypasses the debounce; the next step waits for both
 *    the 1 s timer and the previous response (no pile-up); play stops at the live edge (one
 *    final request at the edge); a scrub while playing stops play.
 *  - Chart window (decision 5): the range tab's window ending at `at` = (at − R, at]; the
 *    rollup note shows when the window starts before the raw horizon (t0 − 24 h).
 *  - Scrubber keys (decision 12): ←/→ ±1 min, PageDown/PageUp ±1 h, Home/End → range ends,
 *    clamped to the range. Presets 24 h / 7 d / 30 d end at live now, clamped to the history
 *    start (t0 + the seed's earliest tier fromH = t0 − 30 d).
 *    Entry at live now − 1 h.
 *  - Go-to field (decision 12): "YYYY-MM-DDTHH:mm" in the site zone → epoch ms;
 *    2026-11-09T19:30 Asia/Kolkata (UTC+5:30) = 2026-11-09T14:00Z; round-trips.
 *  - View selection (decision 4, "no live value leaks"): live mode → the live store; playback
 *    with no reconstructed state yet → loading, every value null even though live data exists;
 *    playback → the reconstructed values: tile value = bucket avg, latestMax = bucket max
 *    (15m only), alarms from playback, forecast / pd / eq24h_h null, fan from fan_cmd (null
 *    before the horizon), lolPct / dp from the domain functions of lol_h.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dpIllustrative, lolPct } from '@twin/domain';
import { markerPct, scrubberMarkers, type EventsBody } from '../src/markers.js';
import { createPacer } from '../src/pacer.js';
import { playbackWindow, windowBeforeHorizon } from '../src/chartWindow.js';
import { entryAt, fromLocalInput, presetRange, scrubKey, toLocalInput } from '../src/scrubber.js';
import { historyStartMs, rawHorizonMs, selectView } from '../src/view.js';
import { initialState, reduce, type StoreData } from '../src/reducers.js';
import type { AssetJson, PlaybackStateJson, StateJson } from '../src/types.js';
import { config } from './support.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe('scrubberMarkers', () => {
  const ev: EventsBody = {
    alarms: [
      {
        id: 1,
        alarm_id: 10,
        ts: 100,
        from_state: null,
        to_state: 'ACTIVE_UNACK',
        severity: 'alarm',
        value: 1,
        actor: 'engine',
        rule_id: 'THERM.HS',
      },
      {
        id: 2,
        alarm_id: 10,
        ts: 150,
        from_state: 'ACTIVE_UNACK',
        to_state: 'ACTIVE_UNACK',
        severity: 'critical',
        value: 1,
        actor: 'engine',
        rule_id: 'THERM.HS',
      },
      {
        id: 3,
        alarm_id: 10,
        ts: 160,
        from_state: 'ACTIVE_UNACK',
        to_state: 'ACTIVE_ACK',
        severity: 'critical',
        value: 1,
        actor: 'operator',
        rule_id: 'THERM.HS',
      },
      {
        id: 4,
        alarm_id: 11,
        ts: 200,
        from_state: 'NORMAL',
        to_state: 'ACTIVE_UNACK',
        severity: 'warning',
        value: 1,
        actor: 'engine',
        rule_id: 'THERM.TO',
      },
      {
        id: 5,
        alarm_id: 12,
        ts: 210,
        from_state: null,
        to_state: 'ACTIVE_UNACK',
        severity: 'info',
        value: 1,
        actor: 'engine',
        rule_id: 'LOAD.OVER',
      },
      {
        id: 6,
        alarm_id: 13,
        ts: 220,
        from_state: null,
        to_state: 'ACTIVE_UNACK',
        severity: 'sensor',
        value: null,
        actor: 'engine',
        rule_id: 'SENSOR.hotspot_fo_c',
      },
      {
        id: 7,
        alarm_id: 10,
        ts: 300,
        from_state: 'ACTIVE_ACK',
        to_state: 'RTN_UNACK',
        severity: 'critical',
        value: 1,
        actor: 'engine',
        rule_id: 'THERM.HS',
      },
      {
        id: 8,
        alarm_id: 14,
        ts: 5000,
        from_state: null,
        to_state: 'ACTIVE_UNACK',
        severity: 'critical',
        value: 1,
        actor: 'engine',
        rule_id: 'DGA.C2H2',
      },
    ],
    scenarios: [
      {
        id: 1,
        asset_id: 'TX-01',
        type: 'OVERLOAD',
        ts_start: 90,
        ts_end: 400,
        params_json: '{}',
        source: 'seed',
      },
      {
        id: 2,
        asset_id: 'TX-01',
        type: 'ARCING',
        ts_start: 10,
        ts_end: 2000,
        params_json: '{}',
        source: 'user',
      },
    ],
    actions: [
      {
        id: 1,
        asset_id: 'TX-01',
        ts: 250,
        type: 'DERATE',
        params_json: '{"targetPu":0.77}',
        issued_by: 'operator',
      },
    ],
  };

  it('raises by severity, info skipped, scenarios and actions, in range, sorted', () => {
    const m = scrubberMarkers(ev, 50, 1000);
    expect(m.map((x) => [x.ts, x.kind, x.tone])).toEqual([
      [90, 'scenario', 'off'],
      [100, 'alarm', 'crit'],
      [200, 'alarm', 'warn'],
      [220, 'alarm', 'off'],
      [250, 'action', 'action'],
    ]);
    expect(m.find((x) => x.kind === 'action')?.label).toContain('DERATE');
  });

  it('position fraction', () => {
    expect(markerPct(150, 100, 300)).toBeCloseTo(0.25, 12);
    expect(markerPct(100, 100, 300)).toBe(0);
    expect(markerPct(300, 100, 300)).toBe(1);
  });
});

describe('pacer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  interface Call {
    at: number;
    signal: AbortSignal;
    resolve: (v: string) => void;
  }
  function harness() {
    const calls: Call[] = [];
    const results: [number, string][] = [];
    const p = createPacer<string>({
      load: (at, signal) =>
        new Promise<string>((resolve) => {
          calls.push({ at, signal, resolve });
        }),
      onResult: (at, v) => results.push([at, v]),
    });
    return { p, calls, results };
  }

  it('scrub: 150 ms trailing debounce, one request for a burst', async () => {
    const { p, calls } = harness();
    p.scrub(1);
    await vi.advanceTimersByTimeAsync(100);
    p.scrub(2);
    await vi.advanceTimersByTimeAsync(100);
    p.scrub(3);
    await vi.advanceTimersByTimeAsync(149);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((c) => c.at)).toEqual([3]);
    p.dispose();
  });

  it('latest wins: an older request is aborted and its slow response dropped', async () => {
    const { p, calls, results } = harness();
    p.jump(1);
    p.jump(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.signal.aborted).toBe(true);
    calls[1]?.resolve('two');
    await vi.advanceTimersByTimeAsync(0);
    calls[0]?.resolve('one'); // slow, stale
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([[2, 'two']]);
    p.dispose();
  });

  it('play: 1 sim-h per wall-s, waits for timer and response, bypasses debounce', async () => {
    const { p, calls, results } = harness();
    const ats: number[] = [];
    p.play(
      0,
      () => 10 * HOUR,
      (at) => ats.push(at),
    );
    expect(calls.map((c) => c.at)).toEqual([HOUR]); // immediate, no debounce
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1); // response not back yet: no pile-up
    calls[0]?.resolve('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map((c) => c.at)).toEqual([HOUR, 2 * HOUR]); // timer already elapsed
    calls[1]?.resolve('b');
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(2); // response back, timer not elapsed
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((c) => c.at)).toEqual([HOUR, 2 * HOUR, 3 * HOUR]);
    expect(results.map((r) => r[0])).toEqual([HOUR, 2 * HOUR]);
    expect(ats).toEqual([HOUR, 2 * HOUR, 3 * HOUR]);
    p.dispose();
  });

  it('play stops at the live edge with one final request at the edge', async () => {
    const { p, calls } = harness();
    p.play(
      0,
      () => 1.5 * HOUR,
      () => undefined,
    );
    calls[0]?.resolve('a');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.map((c) => c.at)).toEqual([HOUR, 1.5 * HOUR]);
    calls[1]?.resolve('b');
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toHaveLength(2);
    expect(p.playing()).toBe(false);
    p.dispose();
  });

  it('a scrub while playing stops play', async () => {
    const { p, calls } = harness();
    p.play(
      0,
      () => 10 * HOUR,
      () => undefined,
    );
    p.scrub(5);
    expect(p.playing()).toBe(false);
    calls[0]?.resolve('a');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.map((c) => c.at)).toEqual([HOUR, 5]);
    p.dispose();
  });
});

describe('chart window at `at`', () => {
  it('ends at at; rollup note before the raw horizon', () => {
    expect(playbackWindow('24h', 100 * HOUR)).toEqual({ from: 76 * HOUR, to: 100 * HOUR });
    expect(playbackWindow('1h', 5 * HOUR)).toEqual({ from: 4 * HOUR, to: 5 * HOUR });
    expect(windowBeforeHorizon({ from: 10, to: 20 }, 11)).toBe(true);
    expect(windowBeforeHorizon({ from: 11, to: 20 }, 11)).toBe(false);
  });
});

describe('scrubber', () => {
  const r = { from: 0, to: 10 * HOUR };
  it('keys step 1 min / 1 h, Home/End, clamped', () => {
    expect(scrubKey('ArrowRight', 5 * HOUR, r)).toBe(5 * HOUR + MIN);
    expect(scrubKey('ArrowLeft', 5 * HOUR, r)).toBe(5 * HOUR - MIN);
    expect(scrubKey('PageUp', 5 * HOUR, r)).toBe(6 * HOUR);
    expect(scrubKey('PageDown', 5 * HOUR, r)).toBe(4 * HOUR);
    expect(scrubKey('Home', 5 * HOUR, r)).toBe(0);
    expect(scrubKey('End', 5 * HOUR, r)).toBe(10 * HOUR);
    expect(scrubKey('ArrowLeft', 0, r)).toBe(0);
    expect(scrubKey('PageUp', 9.5 * HOUR, r)).toBe(10 * HOUR);
    expect(scrubKey('a', 5 * HOUR, r)).toBeNull();
  });
  it('presets end at live now, clamped to the history start (t0 − 30 d); entry at now − 1 h', () => {
    const t0 = 100 * DAY;
    const start = t0 - 30 * DAY;
    const now = t0 + 2 * DAY;
    expect(presetRange('24h', now, start)).toEqual({ from: now - DAY, to: now });
    expect(presetRange('7d', now, start)).toEqual({ from: now - 7 * DAY, to: now });
    expect(presetRange('30d', now, start)).toEqual({ from: now - 30 * DAY, to: now });
    expect(presetRange('30d', t0 + 2 * DAY, t0 - 10 * DAY)).toEqual({
      from: t0 - 10 * DAY,
      to: now,
    });
    expect(entryAt(now)).toBe(now - HOUR);
  });
  it('Go-to: site-zone local time ↔ epoch ms', () => {
    const ms = Date.UTC(2026, 10, 9, 14, 0);
    expect(fromLocalInput('2026-11-09T19:30', 'Asia/Kolkata')).toBe(ms);
    expect(toLocalInput(ms, 'Asia/Kolkata')).toBe('2026-11-09T19:30');
    expect(fromLocalInput('not a date', 'Asia/Kolkata')).toBeNull();
  });
});

describe('selectView', () => {
  const cfg = config();
  const asset: AssetJson = {
    id: 'TX-01',
    config: cfg,
    rules: cfg.alarms.rules,
    t0: 100 * DAY,
    sources: {},
  };

  const liveState: StateJson = {
    simTs: 100 * DAY + 5 * MIN,
    speed: 60,
    paused: false,
    latest: { hotspot_fo_c: 77, load_pu: 0.7, fan_cmd: 1 },
    model: { hotspot_c: 76, top_oil_c: 55, residual_k: 1 },
    ageing: { v: 0.3, lol_h: 1000, lolPct: 0.6, dp: 900, eq24h_h: 3 },
    forecast: { to110Min: null, to120Min: null, to140Min: null },
    pd: { rho: 1, baselinePc: 20, mean1hPc: 20, confirmedByH2: false },
    hi: {
      ts: 1,
      hi: 90,
      band: 'Very Good',
      restricted: false,
      factors: [],
      principalFinding: null,
      findings: [],
    },
    activeAlarms: [],
    lastDga: null,
    scenarios: [],
    stats: {},
  };
  const live = (): StoreData => reduce(initialState(10), { type: 'snapshot', data: liveState });

  const pb15: PlaybackStateJson = {
    at: 79 * DAY,
    resolution: '15m',
    telemetry: {
      ts: 79 * DAY - 15 * MIN,
      ch: {
        hotspot_fo_c: { avg: 143.7, min: 140, max: 145.4 },
        load_pu: { avg: 1.4, min: null, max: 1.41 },
        hotspot_model_c: { avg: 142, min: null, max: 143 },
        lol_h: { avg: null, min: null, max: 800 },
        ageing_v: { avg: 40, min: null, max: null },
        fan_cmd: { avg: null, min: null, max: null },
      },
    },
    hi: {
      ts: 79 * DAY - 5 * MIN,
      hi: 60,
      band: 'Fair',
      restricted: false,
      factors: [],
      principalFinding: null,
      findings: [],
    },
    dga: null,
    alarms: [
      {
        id: 7,
        ruleId: 'THERM.HS',
        state: 'ACTIVE_UNACK',
        severity: 'critical',
        raisedAt: 79 * DAY - HOUR,
        retrospective: false,
        value: 145,
      },
    ],
  };

  it('live mode → live values', () => {
    const v = selectView(live(), asset);
    expect(v.source).toBe('live');
    expect(v.latest?.hotspot_fo_c).toBe(77);
    expect(v.forecast).not.toBeNull();
    expect(v.endMs).toBe(liveState.simTs);
  });

  it('playback with no reconstructed state yet → loading, no live value leaks', () => {
    const s = reduce(live(), { type: 'mode', mode: 'playback' });
    const v = selectView(s, asset);
    expect(v.source).toBe('playback');
    expect(v.loading).toBe(true);
    expect(v.latest).toBeNull();
    expect(v.model).toBeNull();
    expect(v.ageing).toBeNull();
    expect(v.hiLite).toBeNull();
    expect(v.hi).toBeNull();
    expect(v.alarms).toEqual([]);
    expect(v.lastDga).toBeNull();
    expect(v.forecast).toBeNull();
    expect(v.pd).toBeNull();
  });

  it('playback → reconstructed values (avg main, max secondary), n/a fields null', () => {
    let s = reduce(live(), { type: 'mode', mode: 'playback' });
    s = reduce(s, { type: 'playbackState', data: pb15 });
    const v = selectView(s, asset);
    expect(v.loading).toBe(false);
    expect(v.endMs).toBe(79 * DAY);
    expect(v.resolution).toBe('15m');
    expect(v.latest?.hotspot_fo_c).toBe(143.7);
    expect(v.latestMax?.hotspot_fo_c).toBe(145.4);
    expect(v.latest?.load_pu).toBe(1.4);
    expect(v.model?.hotspot_c).toBe(142);
    expect(v.fanOn).toBeNull();
    expect(v.ageing?.lol_h).toBe(800);
    expect(v.ageing?.lolPct).toBeCloseTo(lolPct(800, cfg.ageing), 12);
    expect(v.ageing?.dp).toBeCloseTo(dpIllustrative(800, cfg.ageing), 12);
    expect(v.ageing?.eq24h_h).toBeNull();
    expect(v.forecast).toBeNull();
    expect(v.pd).toBeNull();
    expect(v.hiLite).toEqual({ hi: 60, band: 'Fair', restricted: false });
    expect(v.alarms.map((a) => [a.id, a.state, a.severity, a.lastValue])).toEqual([
      [7, 'ACTIVE_UNACK', 'critical', 145],
    ]);
  });

  it('raw resolution: no latestMax, fan from fan_cmd', () => {
    const pbRaw: PlaybackStateJson = {
      ...pb15,
      resolution: 'raw',
      telemetry: {
        ts: 1,
        ch: {
          hotspot_fo_c: { avg: 80, min: 80, max: 80 },
          lol_h: { avg: 900, min: 900, max: 900 },
          fan_cmd: { avg: 1, min: 1, max: 1 },
        },
      },
    };
    let s = reduce(live(), { type: 'mode', mode: 'playback' });
    s = reduce(s, { type: 'playbackState', data: pbRaw });
    const v = selectView(s, asset);
    expect(v.latestMax).toBeNull();
    expect(v.fanOn).toBe(true);
    expect(v.ageing?.lol_h).toBe(900);
  });

  it('returning to Live drops the playback state', () => {
    let s = reduce(live(), { type: 'mode', mode: 'playback' });
    s = reduce(s, { type: 'playbackState', data: pb15 });
    s = reduce(s, { type: 'mode', mode: 'live' });
    expect(s.playback.state).toBeNull();
    expect(selectView(s, asset).latest?.hotspot_fo_c).toBe(77);
  });

  it('raw horizon = t0 + raw tier fromH (−24 h); history start = t0 + earliest tier (−720 h)', () => {
    expect(rawHorizonMs(asset)).toBe(100 * DAY - DAY);
    expect(historyStartMs(asset)).toBe(100 * DAY - 30 * DAY);
  });
});
