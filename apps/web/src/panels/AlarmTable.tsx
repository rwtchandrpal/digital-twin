/**
 * Band 3 alarm table (architecture §9.5 Alarm table, §9.6; DECISIONS 28 Nov "P7 spec
 * decisions" 1, 9, 10, 11, 13).
 *  - Active | History tabs. Sort unack → severity → newest (alarmTable.ts).
 *  - Severity badge = icon + text on the tint pair; UNACK in bold + dot, no blinking; row left
 *    border by severity; `backfilled` tag for retrospective instances.
 *  - Expand → evidence, codes, recommendation; the one-click action comes from the explanation
 *    and opens a confirm popover (Esc closes it first, focus returns to the button).
 *  - Ack is optimistic (reducers.ts); 409 → refetch the active list for that row; 500 → rollback.
 *  - Playback: "Active at <ts>" from GET /playback/state only; Ack and actions are live-only;
 *    History is disabled (its states and acks are current, they would leak into the view).
 *  - aria-live="polite" sits on the active-alarm count only.
 */
import { Fragment, useEffect, useRef, useState } from 'react';
import { ApiError, getAlarms, postAck, postControl } from '../api.js';
import {
  alarmDurationMs,
  isUnackState,
  recommendedAction,
  sortAlarms,
  type ActionSpec,
} from '../alarmTable.js';
import { fmtDurationMin, fmtSimTs, NBSP } from '../format.js';
import { tintOf } from '../schematic.js';
import { c2h2Clause, cleanCopy, hasValue } from '../alarmText.js';
import { RULE } from '../ruleIds.js';
import { timeZoneOf, useTwin, useView } from '../store.js';
import { historyStartMs } from '../view.js';
import type { AlarmJson, AssetJson, ViewAlarm } from '../types.js';
import { SEV_ICON, Tag } from '../components/common.js';

const MIN_MS = 60_000;
const HISTORY_REFETCH_WALL_MS = 2000;
const UNIT: Readonly<Record<string, string>> = { degC: '°C' };

export async function ackAlarm(id: number): Promise<void> {
  const { dispatch } = useTwin.getState();
  dispatch({ type: 'ackStart', id });
  try {
    dispatch({ type: 'ackOk', data: await postAck(id) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      dispatch({ type: 'ackConflict', id });
      try {
        dispatch({ type: 'ackRefetched', id, list: await getAlarms({ state: 'active' }) });
      } catch {
        /* the next SSE event or resync corrects the row */
      }
      return;
    }
    dispatch({ type: 'ackFailed', id, message: e instanceof Error ? e.message : 'ack failed' });
  }
}

function SevBadge({ severity }: { severity: string }) {
  const t = tintOf(severity === 'info' ? null : (severity as Parameters<typeof tintOf>[0]));
  return (
    <span className={`tag ${severity === 'info' ? '' : t}`}>
      <span aria-hidden="true">{SEV_ICON[severity] ?? '●'}</span> {severity}
    </span>
  );
}

function StateCell({ state }: { state: string }) {
  const unack = isUnackState(state);
  const label = state.replace('_', ' ');
  return unack ? (
    <strong className="state-unack">
      <span className="dot-static" aria-hidden="true" /> {label}
    </strong>
  ) : (
    <span>{label}</span>
  );
}

function ruleOf(asset: AssetJson | null, id: string) {
  return asset?.rules.find((r) => r.id === id);
}

function Explanation({ a, asset }: { a: ViewAlarm; asset: AssetJson | null }) {
  const rule = ruleOf(asset, a.ruleId);
  if (a.explanation !== null) {
    const ref = a.explanation.standardRef;
    const summary = cleanCopy(a.explanation.summary);
    // A summary with no value (DGA.C2H2) gets the value against the rule limit (HMI Pass 2).
    const extra =
      hasValue(summary) || a.lastValue === null
        ? null
        : a.ruleId === RULE.dgaC2h2 && asset !== null
          ? c2h2Clause(a.lastValue, asset.config.dga.c2h2Rule)
          : `${a.lastValue.toFixed(1)}${rule ? `${NBSP}${UNIT[rule.unit] ?? rule.unit}` : ''}`;
    return (
      <>
        {summary}
        {extra !== null && <> · {extra}</>}
        <span className="caption"> (at raise)</span>
        <span className="caption">
          {' '}
          · {ref.id} [{ref.confidence === 'check' ? 'C' : ref.confidence === 'design' ? 'D' : 'V'}]
        </span>
      </>
    );
  }
  // Playback: no stored explanation (it would carry values from after `at`).
  const unit = rule === undefined ? '' : (UNIT[rule.unit] ?? rule.unit);
  return (
    <>
      {cleanCopy(rule?.signal ?? a.ruleId)}
      {a.lastValue !== null && (
        <>
          {' '}
          · value {a.lastValue.toFixed(1)}
          {unit && `${NBSP}${unit}`} at that time
        </>
      )}
      {rule !== undefined && <span className="caption"> · {rule.standardRef.id}</span>}
    </>
  );
}

function ActionButton({
  a,
  spec,
  disabled,
}: {
  a: ViewAlarm;
  spec: ActionSpec;
  disabled: boolean;
}) {
  const open = useTwin((s) => s.popover === a.id);
  const setPopover = useTwin((s) => s.setPopover);
  const btn = useRef<HTMLButtonElement | null>(null);
  const confirm = useRef<HTMLButtonElement | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open) confirm.current?.focus();
    else if (wasOpen.current) btn.current?.focus();
    wasOpen.current = open;
  }, [open]);

  const send = () => {
    setPopover(null);
    postControl(spec.body)
      .then(() => setResult(`Sent: ${spec.label}`))
      .catch((e: unknown) => setResult(e instanceof Error ? e.message : 'failed'));
  };

  return (
    <span className="popover-anchor">
      <button
        ref={btn}
        type="button"
        className="btn"
        disabled={disabled}
        title={disabled ? 'Live only' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setPopover(open ? null : a.id)}
      >
        {spec.label}
      </button>
      {disabled && <span className="caption"> live only</span>}
      {open && (
        <div className="popover" role="dialog" aria-label={`Confirm ${spec.label}`}>
          <p>{spec.confirm}</p>
          <div className="row">
            <button ref={confirm} type="button" className="btn primary" onClick={send}>
              Confirm
            </button>
            <button type="button" className="btn" onClick={() => setPopover(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {result !== null && (
        <span className="caption" role="status">
          {' '}
          {result}
        </span>
      )}
    </span>
  );
}

function Row({
  a,
  asset,
  nowMs,
  live,
  tz,
}: {
  a: ViewAlarm;
  asset: AssetJson | null;
  nowMs: number;
  live: boolean;
  tz: string;
}) {
  const [open, setOpen] = useState(false);
  const pending = useTwin((s) => s.data.ackPending[a.id] !== undefined);
  const notice = useTwin((s) => s.data.ackNotice[a.id]);
  const unack = isUnackState(a.state);
  const ex = a.explanation;
  const action = recommendedAction(ex);
  const sev = a.severity === 'info' ? 'info' : tintOf(a.severity as Parameters<typeof tintOf>[0]);
  const detailId = `alarm-detail-${a.id}`;
  return (
    <Fragment>
      <tr
        className={`alarm-row sev-${sev}${a.severity === 'critical' ? ' sev-critical' : ''}${unack ? ' unack' : ''}`}
      >
        <td>
          <SevBadge severity={a.severity} />
        </td>
        <td>
          <StateCell state={a.state} />
        </td>
        <td>
          <button
            type="button"
            className="btn link"
            aria-expanded={open}
            aria-controls={detailId}
            onClick={() => setOpen(!open)}
          >
            {open ? '▾' : '▸'} {a.ruleId}
          </button>
          {a.retrospective && (
            <Tag kind="off" title="Raised from buffered data after an outage">
              backfilled
            </Tag>
          )}
        </td>
        <td className="expl">
          <Explanation a={a} asset={asset} />
        </td>
        <td className="num">{fmtSimTs(a.raisedAt, tz).slice(5, 16)}</td>
        <td className="num">{fmtDurationMin(alarmDurationMs(a, nowMs) / MIN_MS)}</td>
        <td className="num">{a.count ?? '—'}</td>
        <td>
          {live && unack ? (
            <button
              type="button"
              className="btn primary"
              disabled={pending}
              onClick={() => void ackAlarm(a.id)}
              aria-label={`Acknowledge ${a.ruleId}`}
            >
              Ack
            </button>
          ) : live ? (
            <span className="caption">{a.ackedBy ? `by ${a.ackedBy}` : ''}</span>
          ) : (
            <span className="caption" title="Ack is live only">
              —
            </span>
          )}
          {notice !== undefined && (
            <div className="caption" role="status">
              {notice}
            </div>
          )}
        </td>
      </tr>
      {open && (
        <tr id={detailId} className="alarm-detail">
          <td colSpan={8}>
            {ex === null ? (
              <p className="muted">
                Evidence, codes and recommendation are not available in playback (the stored
                explanation is the latest one).
              </p>
            ) : (
              <div className="detail-grid">
                <div>
                  <div className="caption">Evidence</div>
                  {ex.evidence.length === 0 ? (
                    <p className="muted">—</p>
                  ) : (
                    <ul>
                      {ex.evidence.map((e) => (
                        <li key={e.label}>
                          {cleanCopy(e.label)}: <span className="num">{cleanCopy(e.value)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div>
                  <div className="caption">Codes</div>
                  <p>
                    <span className="tag chip">{ex.codes.diagnostic}</span> cause {ex.codes.cause} ·
                    remedial {ex.codes.remedial} · recovery {ex.codes.recoveryClass}
                  </p>
                  <div className="caption">
                    {ex.standardRef.id}
                    {ex.standardRef.clause ? ` · ${cleanCopy(ex.standardRef.clause)}` : ''}
                  </div>
                </div>
                <div>
                  <div className="caption">Recommendation</div>
                  <p>{ex.recommendation ? cleanCopy(ex.recommendation.text) : '—'}</p>
                  {action !== null && <ActionButton a={a} spec={action} disabled={!live} />}
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  );
}

type Tab = 'active' | 'history';

export function AlarmTable() {
  const asset = useTwin((s) => s.asset);
  const mode = useTwin((s) => s.data.mode);
  const storeAlarms = useTwin((s) => s.data.alarms);
  const view = useView();
  const [tab, setTab] = useState<Tab>('active');
  const [history, setHistory] = useState<AlarmJson[] | null>(null);
  const lastFetch = useRef(0);
  const tz = timeZoneOf(asset);
  const live = mode === 'live';
  const effTab: Tab = live ? tab : 'active';

  useEffect(() => {
    if (effTab !== 'history' || asset === null) return;
    const wall = Date.now();
    if (history !== null && wall - lastFetch.current < HISTORY_REFETCH_WALL_MS) return;
    lastFetch.current = wall;
    getAlarms({ state: 'all', from: historyStartMs(asset) })
      .then(setHistory)
      .catch(() => undefined);
    // Refetch when the live alarm set changes (throttled).
  }, [effTab, asset, storeAlarms]);

  const rows: ViewAlarm[] =
    effTab === 'active' ? sortAlarms(view.alarms) : sortAlarms(history ?? []);
  const nowMs = view.endMs ?? 0;
  const activeCount = view.alarms.length;
  const loading = effTab === 'active' ? view.loading : history === null;

  return (
    <section id="band3" className="panel" aria-labelledby="alarms-title" tabIndex={-1}>
      <h2 className="panel-title">
        <span id="alarms-title">
          {live ? 'Alarms' : `Alarms active at ${fmtSimTs(view.endMs, tz)} SIM`}
        </span>
        <span className="row">
          <span className="caption" aria-live="polite">
            {view.loading ? '' : `${activeCount} active`}
          </span>
          <span className="seg tabs" role="tablist" aria-label="Alarm list">
            <button
              type="button"
              role="tab"
              aria-selected={effTab === 'active'}
              aria-pressed={effTab === 'active'}
              onClick={() => setTab('active')}
            >
              Active
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effTab === 'history'}
              aria-pressed={effTab === 'history'}
              disabled={!live}
              title={live ? undefined : 'History is live-only'}
              onClick={() => setTab('history')}
            >
              History
            </button>
          </span>
        </span>
      </h2>
      {loading ? (
        <div className="skeleton-block" style={{ minHeight: 96 }} />
      ) : rows.length === 0 ? (
        <p className="empty">
          {effTab === 'active'
            ? live
              ? 'No active alarms'
              : 'No alarms active at this time'
            : 'No alarms in range'}
        </p>
      ) : (
        <table className="alarms">
          <thead>
            <tr>
              <th scope="col">Sev</th>
              <th scope="col">State</th>
              <th scope="col">Rule</th>
              <th scope="col">Explanation (value vs limit · standard)</th>
              <th scope="col">Raised (SIM)</th>
              <th scope="col">Duration</th>
              <th scope="col">Count</th>
              <th scope="col">Ack</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <Row key={a.id} a={a} asset={asset} nowMs={nowMs} live={live} tz={tz} />
            ))}
          </tbody>
        </table>
      )}
      {!live && <p className="caption">Ack and actions are live only. History is live-only.</p>}
    </section>
  );
}
