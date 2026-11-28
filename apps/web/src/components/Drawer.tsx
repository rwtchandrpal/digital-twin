/**
 * Simulator drawer (architecture §5, §6.4 /sim/*, /control/actions, /stats/ingest; §9.5
 * Simulator drawer; DECISIONS 28 Nov "P7 spec decisions" 7, 8, A2).
 *  - Visually separated, headed "Simulation — not part of operator view". Non-modal (no focus
 *    trap): opening focuses the heading; Esc / Close returns focus to the opener (App).
 *  - Speed duplicate; scenario cards (ranges/defaults from /asset config, 409 shown in the card,
 *    active instances with Clear); chaos toggles + rates (state from GET /sim/chaos, so a page
 *    reload shows the real settings) and the outage button (×60 note); ingest counters polled
 *    from /stats/ingest every 1 wall-s while open; control actions.
 */
import { forwardRef, useEffect, useState } from 'react';
import {
  deleteScenario,
  getChaos,
  getStats,
  postChaos,
  postClock,
  postControl,
  postScenario,
} from '../api.js';
import { fmtSimTs } from '../format.js';
import { outageWarning, scenarioBody, scenarioSpecs, type ScenarioSpec } from '../scenarioCards.js';
import { timeZoneOf, useTwin } from '../store.js';
import type { ChaosJson, IngestStatsJson, ScenarioJson } from '../types.js';

const STATS_POLL_WALL_MS = 1000;
const STAT_KEYS: readonly (keyof IngestStatsJson)[] = [
  'accepted',
  'duplicates',
  'reordered',
  'late',
  'buffered',
  'rejected',
  'gaps',
];

const errText = (e: unknown): string => (e instanceof Error ? e.message : 'request failed');

function ScenarioCard({ spec, active }: { spec: ScenarioSpec; active: ScenarioJson[] }) {
  const [sev, setSev] = useState(spec.param ? String(spec.param.default) : '');
  const [dur, setDur] = useState(spec.durationH ? String(spec.durationH.default) : '');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = `sc-${spec.type}`;

  const inject = () => {
    const r = scenarioBody(
      spec,
      spec.param === null ? null : Number(sev),
      spec.durationH === null ? undefined : Number(dur),
    );
    if (!r.ok) {
      setMsg(r.error);
      return;
    }
    setBusy(true);
    postScenario(r.body)
      .then((x) => setMsg(`Injected (#${x.id})`))
      .catch((e: unknown) => setMsg(errText(e)))
      .finally(() => setBusy(false));
  };
  const clear = (sid: number) => {
    deleteScenario(sid)
      .then(() => setMsg(`Cleared #${sid}`))
      .catch((e: unknown) => setMsg(errText(e)));
  };

  return (
    <div className="card" aria-labelledby={`${id}-t`}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong id={`${id}-t`}>{spec.title}</strong>
        <span className="caption">{spec.type}</span>
      </div>
      <p className="caption" style={{ margin: '2px 0 6px' }}>
        {spec.hint}
      </p>
      <div className="row">
        {spec.param !== null && (
          <label className="field">
            <span className="caption">
              {spec.param.label} ({spec.param.min}–{spec.param.max}
              {spec.param.unit ? ` ${spec.param.unit}` : ''})
            </span>
            <input
              type="number"
              min={spec.param.min}
              max={spec.param.max}
              step={spec.param.step}
              value={sev}
              onChange={(e) => setSev(e.target.value)}
            />
          </label>
        )}
        {spec.durationH !== null && (
          <label className="field">
            <span className="caption">
              Duration ({spec.durationH.min}–{spec.durationH.max} h)
            </span>
            <input
              type="number"
              min={spec.durationH.min}
              max={spec.durationH.max}
              step={0.5}
              value={dur}
              onChange={(e) => setDur(e.target.value)}
            />
          </label>
        )}
        <button type="button" className="btn primary" disabled={busy} onClick={inject}>
          Inject
        </button>
      </div>
      {active.map((s) => (
        <div key={s.id} className="row" style={{ marginTop: 4 }}>
          <span className="tag off">active #{s.id}</span>
          <button type="button" className="btn" onClick={() => clear(s.id)}>
            Clear
          </button>
        </div>
      ))}
      {msg !== null && (
        <p className="caption" role="status" style={{ margin: '4px 0 0' }}>
          {msg}
        </p>
      )}
    </div>
  );
}

function Chaos() {
  const asset = useTwin((s) => s.asset);
  const speed = useTwin((s) => s.data.live?.speed ?? null);
  const simNow = useTwin((s) => s.data.live?.simTs ?? null);
  const [chaos, setChaos] = useState<ChaosJson | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const tz = timeZoneOf(asset);

  useEffect(() => {
    getChaos()
      .then(setChaos)
      .catch((e: unknown) => setMsg(errText(e)));
  }, []);

  if (asset === null || chaos === null)
    return <div className="skeleton-block" style={{ minHeight: 80 }} />;
  const d = asset.config.sim.chaos;
  const st = chaos.settings;
  const knobs = [
    { key: 'dupRate', label: 'Duplicate', def: d.dupRate, v: st.dupRate },
    { key: 'reorderRate', label: 'Reorder', def: d.reorderRate, v: st.reorderRate },
    { key: 'lateRate', label: 'Late', def: d.lateRate, v: st.lateRate },
  ] as const;

  const send = (body: Parameters<typeof postChaos>[0]) =>
    postChaos(body)
      .then((c) => {
        setChaos(c);
        setMsg(null);
      })
      .catch((e: unknown) => setMsg(errText(e)));

  const outageOn = chaos.outage !== null && simNow !== null && chaos.outage.endMs > simNow;
  const warn = speed === null ? null : outageWarning(speed);
  return (
    <div>
      <label className="row">
        <input
          type="checkbox"
          checked={st.enabled}
          onChange={(e) => void send({ enabled: e.target.checked })}
        />
        Chaos transport enabled
      </label>
      {knobs.map((k) => (
        <div key={k.key} className="row" style={{ marginTop: 4 }}>
          <label className="row">
            <input
              type="checkbox"
              checked={k.v > 0}
              onChange={(e) => void send({ enabled: true, [k.key]: e.target.checked ? k.def : 0 })}
            />
            {k.label}
          </label>
          <label className="field-inline">
            <span className="sr-only">{k.label} rate</span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              value={k.v}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0 && v <= 1) void send({ [k.key]: v });
              }}
            />
          </label>
          <span className="caption">default {k.def}</span>
        </div>
      ))}
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" className="btn" onClick={() => void send({ outageMin: d.outageMin })}>
          Start {d.outageMin}-min outage
        </button>
        {outageOn && chaos.outage !== null && (
          <span className="tag off">until {fmtSimTs(chaos.outage.endMs, tz).slice(11)}</span>
        )}
      </div>
      <p className={warn ? 'caption warn-note' : 'caption'} style={{ margin: '4px 0 0' }}>
        {warn ??
          'Outage demo at ×60: COMMS.STALE raises, then the buffered flush backfills history.'}
      </p>
      {msg !== null && (
        <p className="caption" role="status">
          {msg}
        </p>
      )}
    </div>
  );
}

function Stats() {
  const [s, setS] = useState<IngestStatsJson | null>(null);
  useEffect(() => {
    let stop = false;
    const poll = () =>
      getStats()
        .then((x) => {
          if (!stop) setS(x);
        })
        .catch(() => undefined);
    void poll();
    const t = setInterval(() => void poll(), STATS_POLL_WALL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);
  return (
    <dl className="stats">
      {STAT_KEYS.map((k) => (
        <div key={k}>
          <dt className="caption">{k}</dt>
          <dd className="num">{s === null ? '‒' : s[k].toLocaleString('en-US')}</dd>
        </div>
      ))}
    </dl>
  );
}

function Controls() {
  const [target, setTarget] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const send = (body: Parameters<typeof postControl>[0], label: string) =>
    postControl(body)
      .then(() => setMsg(`Sent ${label}`))
      .catch((e: unknown) => setMsg(errText(e)));
  return (
    <div>
      <div className="row">
        <button
          type="button"
          className="btn"
          onClick={() => void send({ type: 'FANS_FORCE_ON' }, 'FANS_FORCE_ON')}
        >
          Force fans on
        </button>
        <button type="button" className="btn" onClick={() => void send({ type: 'CLEAR' }, 'CLEAR')}>
          Clear overrides
        </button>
      </div>
      <form
        className="row"
        style={{ marginTop: 6 }}
        onSubmit={(e) => {
          e.preventDefault();
          const v = Number(target);
          if (target === '' || !Number.isFinite(v)) {
            setMsg('Enter a target in pu');
            return;
          }
          // The range is validated server-side (DECISIONS 28 Nov P4: targetPu ∈ (0, 2.0]).
          void send({ type: 'DERATE', targetPu: v }, `DERATE ${v.toFixed(2)} pu`);
        }}
      >
        <label className="field-inline">
          <span className="caption">Derate to (pu)</span>
          <input
            type="number"
            step={0.01}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
        <button type="submit" className="btn">
          Derate
        </button>
      </form>
      {msg !== null && (
        <p className="caption" role="status">
          {msg}
        </p>
      )}
    </div>
  );
}

export const Drawer = forwardRef<HTMLHeadingElement, { onClose: () => void }>(function Drawer(
  { onClose },
  headingRef,
) {
  const asset = useTwin((s) => s.asset);
  const live = useTwin((s) => s.data.live);
  const scenarios = useTwin((s) => s.data.scenarios);
  const dispatch = useTwin((s) => s.dispatch);
  const specs = asset === null ? [] : scenarioSpecs(asset.config);
  const speeds = asset?.config.sim.clock.speeds ?? [];

  return (
    <aside className="drawer" aria-labelledby="drawer-title">
      <header>
        <h2 id="drawer-title" ref={headingRef} tabIndex={-1}>
          Simulation — not part of operator view
        </h2>
        <button
          type="button"
          className="btn"
          onClick={onClose}
          aria-label="Close simulator controls"
        >
          ✕
        </button>
      </header>
      <div className="body">
        <h3>Speed</h3>
        <div className="seg" role="group" aria-label="Simulation speed (drawer)">
          {speeds.map((sp) => (
            <button
              key={sp}
              type="button"
              aria-pressed={live?.speed === sp}
              onClick={() =>
                void postClock({ speed: sp })
                  .then((c) => dispatch({ type: 'clock', data: c }))
                  .catch(() => undefined)
              }
            >
              ×{sp}
            </button>
          ))}
        </div>
        <h3>Scenarios</h3>
        {specs.map((s) => (
          <ScenarioCard key={s.type} spec={s} active={scenarios.filter((x) => x.type === s.type)} />
        ))}
        <h3>Chaos transport</h3>
        <Chaos />
        <h3>Ingest counters</h3>
        <Stats />
        <h3>Control actions (return path)</h3>
        <Controls />
      </div>
    </aside>
  );
});
