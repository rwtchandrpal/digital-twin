/**
 * P7 server additions (DECISIONS 28 Nov "P7 spec decisions" 4, 7, 15; architecture §6.4
 * [revised 28 Nov]).
 *
 * Expected values:
 *  - (4) /playback/state alarms carry `raisedAt` (= alarms.raised_at), `retrospective`
 *    (= alarms.retrospective = 1) and `value` (= alarm_events.value of the alarm's latest event
 *    ≤ at), and no `explanation` (alarms.explanation_json is the latest one, so it would leak
 *    values from after `at`).
 *  - (4) telemetry carries `fan_cmd`: the raw row's value at raw resolution; null before the
 *    raw horizon (telemetry_15m has no fan column).
 *  - (4) day −21 local 19:30 (90 min into the 1.40 pu seeded overload): the 15-min bucket
 *    **avg** of hotspot_fo_c ≥ 120 °C (the tile's main value, user decision on finding 4).
 *  - (15) "active at ts" = the alarm's latest alarm_events row ≤ ts by (ts, id), not max(id):
 *    two events inserted with ids out of ts order resolve by ts.
 *  - (7) GET /sim/chaos returns the same `{ settings, outage }` as the POST response.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TwinServer } from '../../src/app.js';
import { seedIncidentWindows } from '../../src/seed.js';
import { MS_PER_HOUR, MS_PER_MIN, report } from '../support.js';
import { makeServer, nn } from '../p5/support.js';

interface Agg {
  avg: number | null;
  min: number | null;
  max: number | null;
}
interface PlaybackAlarm {
  id: number;
  ruleId: string;
  state: string;
  severity: string;
  raisedAt: number;
  retrospective: boolean;
  value: number | null;
  explanation?: unknown;
}
interface PlaybackBody {
  at: number;
  resolution: 'raw' | '15m';
  telemetry: { ts: number; ch: Record<string, Agg> } | null;
  alarms: PlaybackAlarm[];
}

describe('P7 /playback/state on the seeded history', () => {
  let srv: TwinServer;
  beforeAll(() => {
    ({ srv } = makeServer({ seed: true }));
  });
  afterAll(() => srv.close());

  const playback = async (at: number): Promise<PlaybackBody> =>
    (await request(srv.app).get('/api/v1/playback/state').query({ at }).expect(200))
      .body as PlaybackBody;

  it('day −21 19:30: bucket avg ≥ 120 °C; alarms carry raisedAt, retrospective, value', async () => {
    const ov = nn(seedIncidentWindows(srv.sim.cfg, srv.t0Ms).find((x) => x.type === 'OVERLOAD'));
    const at = ov.startMs + 90 * MS_PER_MIN;
    const b = await playback(at);
    const hs = nn(nn(b.telemetry).ch.hotspot_fo_c);
    report(
      `P7 day −21 19:30: hotspot_fo_c 15-min avg ${nn(hs.avg).toFixed(2)} °C, max ${nn(hs.max).toFixed(2)} °C, bucket ${new Date(nn(b.telemetry).ts).toISOString()}`,
    );
    expect(b.resolution).toBe('15m');
    expect(nn(hs.avg)).toBeGreaterThanOrEqual(120);
    expect(nn(b.telemetry).ch.fan_cmd).toEqual({ avg: null, min: null, max: null });

    const hsAlarm = nn(b.alarms.find((a) => a.ruleId === 'THERM.HS'));
    const row = srv.db
      .prepare('SELECT raised_at, retrospective FROM alarms WHERE id = ?')
      .get(hsAlarm.id) as { raised_at: number; retrospective: number };
    const ev = srv.db
      .prepare(
        'SELECT value FROM alarm_events WHERE alarm_id = ? AND ts <= ? ORDER BY ts DESC, id DESC LIMIT 1',
      )
      .get(hsAlarm.id, at) as { value: number | null };
    expect(hsAlarm.raisedAt).toBe(row.raised_at);
    expect(hsAlarm.raisedAt).toBeLessThanOrEqual(at);
    expect(hsAlarm.retrospective).toBe(row.retrospective === 1);
    expect(hsAlarm.value).toBe(ev.value);
    for (const a of b.alarms) expect(a).not.toHaveProperty('explanation');
  });

  it('raw resolution: fan_cmd from the raw row', async () => {
    const at = srv.t0Ms - 2 * MS_PER_HOUR + 30_000;
    const b = await playback(at);
    const t = nn(b.telemetry);
    const raw = srv.db.prepare('SELECT fan_cmd FROM telemetry WHERE ts = ?').get(t.ts) as {
      fan_cmd: number;
    };
    expect(b.resolution).toBe('raw');
    expect(nn(t.ch.fan_cmd).avg).toBe(raw.fan_cmd);
  });
});

describe('P7 "active at ts" by (ts, id)', () => {
  let srv: TwinServer;
  beforeAll(() => {
    ({ srv } = makeServer({ seed: false }));
  });
  afterAll(() => srv.close());

  it('events inserted with ids out of ts order resolve by ts', async () => {
    const T = srv.t0Ms - 10 * MS_PER_HOUR;
    const id = Number(
      srv.db
        .prepare(
          `INSERT INTO alarms (asset_id, rule_id, state, severity, raised_at, retrospective, explanation_json)
           VALUES ('TX-01', 'TEST.ORDER', 'NORMAL', 'alarm', ?, 1, '{}')`,
        )
        .run(T).lastInsertRowid,
    );
    const ins = srv.db.prepare(
      `INSERT INTO alarm_events (alarm_id, ts, from_state, to_state, severity, value, actor)
       VALUES (?, ?, ?, ?, 'alarm', ?, 'engine')`,
    );
    // Lower id, later ts: the clear. Higher id, earlier ts: the raise (a retrospective write).
    ins.run(id, T + 2 * MS_PER_HOUR, 'ACTIVE_UNACK', 'NORMAL', 1);
    ins.run(id, T, null, 'ACTIVE_UNACK', 2);

    const at = async (ts: number) =>
      (
        (await request(srv.app).get('/api/v1/playback/state').query({ at: ts }).expect(200))
          .body as PlaybackBody
      ).alarms.filter((a) => a.ruleId === 'TEST.ORDER');

    const mid = await at(T + MS_PER_HOUR);
    expect(mid).toHaveLength(1);
    expect(nn(mid[0]).state).toBe('ACTIVE_UNACK');
    expect(nn(mid[0]).value).toBe(2);
    expect(nn(mid[0]).retrospective).toBe(true);
    expect(await at(T + 3 * MS_PER_HOUR)).toHaveLength(0);
    expect(await at(T - 1)).toHaveLength(0);
  });
});

describe('P7 GET /sim/chaos', () => {
  let srv: TwinServer;
  beforeAll(() => {
    ({ srv } = makeServer({ seed: false }));
  });
  afterAll(() => srv.close());

  it('returns the same { settings, outage } as the POST response', async () => {
    const before = (await request(srv.app).get('/api/v1/sim/chaos').expect(200)).body as {
      settings: { enabled: boolean };
      outage: unknown;
    };
    expect(before.outage).toBeNull();
    const post = (
      await request(srv.app)
        .post('/api/v1/sim/chaos')
        .send({ enabled: true, dupRate: 0.2, outageMin: 5 })
        .expect(200)
    ).body as unknown;
    const after = (await request(srv.app).get('/api/v1/sim/chaos').expect(200)).body as {
      settings: { enabled: boolean; dupRate: number };
    };
    expect(after).toEqual(post);
    expect(after.settings.enabled).toBe(true);
    expect(after.settings.dupRate).toBe(0.2);
  });
});
