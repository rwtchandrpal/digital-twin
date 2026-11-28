/**
 * P7 alarm table logic (architecture §6.4, §9.5 Alarm table / Playback; DECISIONS 28 Nov
 * "P7 spec decisions" 1, 2, 9, 10).
 *
 * Expected behaviour:
 *  - Sort (§9.5, same as GET /alarms §6.4): unack (ACTIVE_UNACK, RTN_UNACK) first → severity
 *    critical > alarm > warning > sensor > info → newest raisedAt first.
 *  - Recommendation action (decision 9): label and payload only from
 *    explanation.recommendation.action; DERATE 0.77 → "Derate to 0.77 pu",
 *    { type: 'DERATE', targetPu: 0.77 }; FANS_FORCE_ON → "Force fans on"; no action → null.
 *  - Optimistic ack (decision 1):
 *      ackStart: ACTIVE_UNACK → ACTIVE_ACK (by operator), RTN_UNACK → removed (closes); unack
 *        count updates; the previous instance is kept for rollback.
 *      POST 200 then SSE, and SSE then POST 200: both end in the server's instance; a POST
 *        body arriving after the SSE event (pending already cleared) is ignored, so a later SSE
 *        escalation is not overwritten.
 *      409: pending cleared, notice "Already acknowledged or closed"; the refetched active list
 *        replaces the row, or drops it when the alarm has closed (not listed).
 *      500 / network: the previous instance is restored, notice = the error message.
 *  - Banner counter (decision 2, per transition): in playback, each SSE alarm event counts
 *    when it is a new instance (raise, retrospective included) or an escalation (severity rank
 *    up, or a move to ACTIVE_UNACK from another state: re-arm / reactivate). Acks, RTN,
 *    de-escalations and clears don't count. Resets to 0 on entering playback and on returning
 *    to Live. A resync during playback sets `resynced`. In live mode nothing counts.
 */
import { describe, expect, it } from 'vitest';
import { initialState, reduce, type StoreData } from '../src/reducers.js';
import { recommendedAction, sortAlarms } from '../src/alarmTable.js';
import { countsAsNew } from '../src/banner.js';
import type { AlarmJson } from '../src/types.js';

function alarm(
  id: number,
  state: AlarmJson['state'],
  severity: AlarmJson['severity'] = 'alarm',
  raisedAt = 1,
  extra: Partial<AlarmJson> = {},
): AlarmJson {
  return {
    id,
    ruleId: 'THERM.HS',
    state,
    severity,
    raisedAt,
    ackedAt: null,
    ackedBy: null,
    clearedAt: null,
    peakValue: 121,
    lastValue: 121,
    count: 1,
    retrospective: false,
    explanation: null,
    ...extra,
  };
}

const withAlarms = (...list: AlarmJson[]): StoreData =>
  list.reduce((s, a) => reduce(s, { type: 'alarm', data: a }), initialState(10));

describe('sortAlarms: unack → severity → newest', () => {
  it('orders by the three keys in turn', () => {
    const list = [
      alarm(1, 'ACTIVE_ACK', 'critical', 50),
      alarm(2, 'ACTIVE_UNACK', 'warning', 40),
      alarm(3, 'RTN_UNACK', 'alarm', 10),
      alarm(4, 'ACTIVE_UNACK', 'alarm', 30),
      alarm(5, 'ACTIVE_UNACK', 'critical', 5),
      alarm(6, 'ACTIVE_ACK', 'critical', 60),
      alarm(7, 'ACTIVE_ACK', 'info', 70),
      alarm(8, 'ACTIVE_ACK', 'sensor', 1),
    ];
    expect(sortAlarms(list).map((a) => a.id)).toEqual([5, 4, 3, 2, 6, 1, 8, 7]);
  });
  it('does not mutate its input', () => {
    const list = [alarm(1, 'ACTIVE_ACK'), alarm(2, 'ACTIVE_UNACK')];
    sortAlarms(list);
    expect(list.map((a) => a.id)).toEqual([1, 2]);
  });
});

describe('recommendedAction', () => {
  const expl = (action?: { type: 'DERATE'; targetPu: number } | { type: 'FANS_FORCE_ON' }) =>
    alarm(1, 'ACTIVE_UNACK', 'alarm', 1, {
      explanation: {
        summary: 's',
        value: 1,
        unit: 'degC',
        setpoint: 1,
        deadbandAbs: 1,
        standardRef: { id: 'IEC 60076-7', clause: '', confidence: 'check' },
        evidence: [],
        codes: { diagnostic: 'X', cause: 'C', remedial: 'R', recoveryClass: 'A' },
        recommendation: { text: 'keep load ≤ 0.77 pu', ...(action ? { action } : {}) },
      } as unknown as AlarmJson['explanation'],
    });
  it('DERATE from the explanation', () => {
    const a = recommendedAction(expl({ type: 'DERATE', targetPu: 0.77 }).explanation);
    expect(a?.label).toBe('Derate to 0.77 pu');
    expect(a?.body).toEqual({ type: 'DERATE', targetPu: 0.77 });
    expect(a?.confirm).toContain('0.77');
  });
  it('FANS_FORCE_ON', () => {
    const a = recommendedAction(expl({ type: 'FANS_FORCE_ON' }).explanation);
    expect(a?.label).toBe('Force fans on');
    expect(a?.body).toEqual({ type: 'FANS_FORCE_ON' });
  });
  it('text-only recommendation or no explanation → null', () => {
    expect(recommendedAction(expl().explanation)).toBeNull();
    expect(recommendedAction(null)).toBeNull();
  });
});

describe('optimistic ack', () => {
  it('ackStart: ACTIVE_UNACK → ACTIVE_ACK, unack count drops, previous kept', () => {
    const s = reduce(withAlarms(alarm(1, 'ACTIVE_UNACK'), alarm(2, 'ACTIVE_UNACK')), {
      type: 'ackStart',
      id: 1,
    });
    expect(s.alarms[1]?.state).toBe('ACTIVE_ACK');
    expect(s.alarms[1]?.ackedBy).toBe('operator');
    expect(s.unack).toBe(1);
    expect(s.ackPending[1]?.state).toBe('ACTIVE_UNACK');
  });

  it('ackStart: RTN_UNACK closes (row removed)', () => {
    const s = reduce(withAlarms(alarm(1, 'RTN_UNACK')), { type: 'ackStart', id: 1 });
    expect(s.alarms[1]).toBeUndefined();
    expect(s.unack).toBe(0);
  });

  it('ackStart on an acked or unknown alarm is a no-op', () => {
    const s0 = withAlarms(alarm(1, 'ACTIVE_ACK'));
    expect(reduce(s0, { type: 'ackStart', id: 1 })).toEqual(s0);
    expect(reduce(s0, { type: 'ackStart', id: 9 })).toEqual(s0);
  });

  it('POST 200 first, then the SSE event: ends in the server instance', () => {
    const server = alarm(1, 'ACTIVE_ACK', 'alarm', 1, { ackedBy: 'operator', ackedAt: 99 });
    let s = reduce(withAlarms(alarm(1, 'ACTIVE_UNACK')), { type: 'ackStart', id: 1 });
    s = reduce(s, { type: 'ackOk', data: server });
    expect(s.alarms[1]).toEqual(server);
    expect(s.ackPending[1]).toBeUndefined();
    s = reduce(s, { type: 'alarm', data: server });
    expect(s.alarms[1]).toEqual(server);
    expect(s.unack).toBe(0);
  });

  it('SSE first, then POST 200: the late POST body does not overwrite a newer SSE escalation', () => {
    const acked = alarm(1, 'ACTIVE_ACK', 'alarm', 1, { ackedBy: 'operator', ackedAt: 99 });
    const escalated = alarm(1, 'ACTIVE_UNACK', 'critical', 1);
    let s = reduce(withAlarms(alarm(1, 'ACTIVE_UNACK')), { type: 'ackStart', id: 1 });
    s = reduce(s, { type: 'alarm', data: acked });
    expect(s.ackPending[1]).toBeUndefined();
    s = reduce(s, { type: 'alarm', data: escalated });
    s = reduce(s, { type: 'ackOk', data: acked });
    expect(s.alarms[1]).toEqual(escalated);
    expect(s.unack).toBe(1);
  });

  it('409 → notice, then the refetched list replaces the row', () => {
    let s = reduce(withAlarms(alarm(1, 'ACTIVE_UNACK')), { type: 'ackStart', id: 1 });
    s = reduce(s, { type: 'ackConflict', id: 1 });
    expect(s.ackPending[1]).toBeUndefined();
    expect(s.ackNotice[1]).toBe('Already acknowledged or closed');
    // No rollback to UNACK: a 409 means the server did not change anything we could undo.
    expect(s.alarms[1]?.state).toBe('ACTIVE_ACK');
    expect(s.unack).toBe(0);
    const server = alarm(1, 'ACTIVE_ACK', 'alarm', 1, { ackedBy: 'op2' });
    s = reduce(s, { type: 'ackRefetched', id: 1, list: [server] });
    expect(s.alarms[1]).toEqual(server);
    expect(s.unack).toBe(0);
  });

  it('409 for an alarm that has closed: not in the refetched list → row dropped', () => {
    let s = reduce(withAlarms(alarm(1, 'ACTIVE_UNACK'), alarm(2, 'ACTIVE_UNACK')), {
      type: 'ackStart',
      id: 1,
    });
    s = reduce(s, { type: 'ackConflict', id: 1 });
    s = reduce(s, { type: 'ackRefetched', id: 1, list: [alarm(2, 'ACTIVE_UNACK')] });
    expect(s.alarms[1]).toBeUndefined();
    expect(s.alarms[2]?.state).toBe('ACTIVE_UNACK');
    expect(s.unack).toBe(1);
  });

  it('500 → previous instance restored, notice = message', () => {
    const before = alarm(1, 'RTN_UNACK');
    let s = reduce(withAlarms(before), { type: 'ackStart', id: 1 });
    s = reduce(s, { type: 'ackFailed', id: 1, message: 'internal error' });
    expect(s.alarms[1]).toEqual(before);
    expect(s.unack).toBe(1);
    expect(s.ackPending[1]).toBeUndefined();
    expect(s.ackNotice[1]).toBe('internal error');
  });

  it('500 after the SSE confirmation already arrived: nothing to roll back', () => {
    const acked = alarm(1, 'ACTIVE_ACK', 'alarm', 1, { ackedBy: 'operator' });
    let s = reduce(withAlarms(alarm(1, 'ACTIVE_UNACK')), { type: 'ackStart', id: 1 });
    s = reduce(s, { type: 'alarm', data: acked });
    s = reduce(s, { type: 'ackFailed', id: 1, message: 'timeout' });
    expect(s.alarms[1]).toEqual(acked);
  });
});

describe('banner counter: countsAsNew', () => {
  it('new instance counts (any state), seen instance without escalation does not', () => {
    expect(countsAsNew(undefined, false, alarm(1, 'ACTIVE_UNACK'))).toBe(true);
    expect(
      countsAsNew(undefined, false, alarm(1, 'ACTIVE_UNACK', 'alarm', 1, { retrospective: true })),
    ).toBe(true);
    expect(countsAsNew(alarm(1, 'ACTIVE_UNACK'), true, alarm(1, 'ACTIVE_UNACK'))).toBe(false);
  });
  it('escalation: severity up, or back to ACTIVE_UNACK', () => {
    expect(
      countsAsNew(alarm(1, 'ACTIVE_UNACK', 'warning'), true, alarm(1, 'ACTIVE_UNACK', 'alarm')),
    ).toBe(true);
    expect(
      countsAsNew(alarm(1, 'ACTIVE_ACK', 'warning'), true, alarm(1, 'ACTIVE_UNACK', 'alarm')),
    ).toBe(true);
    expect(countsAsNew(alarm(1, 'RTN_UNACK'), true, alarm(1, 'ACTIVE_UNACK'))).toBe(true);
  });
  it('ack, RTN, de-escalation and clear do not count', () => {
    expect(countsAsNew(alarm(1, 'ACTIVE_UNACK'), true, alarm(1, 'ACTIVE_ACK'))).toBe(false);
    expect(countsAsNew(alarm(1, 'ACTIVE_UNACK'), true, alarm(1, 'RTN_UNACK'))).toBe(false);
    expect(countsAsNew(alarm(1, 'ACTIVE_ACK'), true, alarm(1, 'RTN_UNACK'))).toBe(false);
    expect(
      countsAsNew(alarm(1, 'ACTIVE_ACK', 'critical'), true, alarm(1, 'ACTIVE_ACK', 'alarm')),
    ).toBe(false);
    expect(countsAsNew(alarm(1, 'RTN_UNACK'), true, alarm(1, 'NORMAL'))).toBe(false);
    expect(countsAsNew(undefined, true, alarm(1, 'NORMAL'))).toBe(false);
  });
});

describe('banner counter in the store', () => {
  const enter = (s: StoreData): StoreData => reduce(s, { type: 'mode', mode: 'playback' });

  it('counts per transition in playback; live mode counts nothing', () => {
    let s = withAlarms(alarm(1, 'ACTIVE_UNACK', 'warning'));
    s = reduce(s, { type: 'alarm', data: alarm(2, 'ACTIVE_UNACK') });
    expect(s.liveNew.count).toBe(0);
    s = enter(s);
    expect(s.liveNew.count).toBe(0);
    s = reduce(s, { type: 'alarm', data: alarm(3, 'ACTIVE_UNACK', 'warning') }); // raise: 1
    s = reduce(s, { type: 'alarm', data: alarm(3, 'ACTIVE_UNACK', 'alarm') }); // escalate: 2
    s = reduce(s, { type: 'alarm', data: alarm(3, 'ACTIVE_UNACK', 'critical') }); // escalate: 3
    s = reduce(s, { type: 'alarm', data: alarm(1, 'ACTIVE_ACK', 'warning') }); // ack: no
    s = reduce(s, { type: 'alarm', data: alarm(1, 'RTN_UNACK', 'warning') }); // RTN: no
    s = reduce(s, { type: 'alarm', data: alarm(1, 'ACTIVE_UNACK', 'warning') }); // reactivate: 4
    s = reduce(s, { type: 'alarm', data: alarm(2, 'NORMAL') }); // clear: no
    expect(s.liveNew.count).toBe(4);
  });

  it('an instance already open when playback started is not a raise', () => {
    let s = enter(withAlarms(alarm(1, 'ACTIVE_UNACK')));
    s = reduce(s, { type: 'alarm', data: alarm(1, 'ACTIVE_UNACK') });
    expect(s.liveNew.count).toBe(0);
  });

  it('resets on entering playback and on returning to Live; resync flags it', () => {
    let s = enter(initialState(10));
    s = reduce(s, { type: 'alarm', data: alarm(1, 'ACTIVE_UNACK') });
    s = reduce(s, { type: 'resync' });
    expect(s.liveNew).toMatchObject({ count: 1, resynced: true });
    s = reduce(s, { type: 'mode', mode: 'live' });
    expect(s.liveNew).toMatchObject({ count: 0, resynced: false });
    s = enter(s);
    expect(s.liveNew).toMatchObject({ count: 0, resynced: false });
  });

  it('the live store keeps updating during playback', () => {
    let s = enter(initialState(10));
    s = reduce(s, { type: 'alarm', data: alarm(1, 'ACTIVE_UNACK') });
    expect(s.alarms[1]?.state).toBe('ACTIVE_UNACK');
    expect(s.unack).toBe(1);
  });
});
