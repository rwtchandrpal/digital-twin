/**
 * REST API (architecture §6.4 [revised 28 Nov]) on a seeded server. History queries run first,
 * before any live tick changes the data.
 *
 * Expected values:
 *  - /telemetry bucket = the first of {1 s, 5 s, 1 m, 5 m, 15 m, 1 h, 4 h} ≥ range / maxPoints
 *    (maxPoints default 1,500), forced ≥ 15 m when `from` < raw horizon t0 − 24 h. Ranges are
 *    half-open [from, to) and buckets epoch-aligned (AI choice, for review):
 *      30 d → 2,592,000 s / 1,500 = 1,728 s → 1 h; ≤ 1,500 points (720 or 721), avg/min/max.
 *      1 h (t0 − 1 h … t0) → 2.4 s → 5 s; 720 points from 1-s raw rows.
 *      24 h from exactly the horizon → 57.6 s → 1 m (raw); ≥ 1,439 points.
 *      2 d → 115.2 s → 5 m, forced to 15 m; ≈ 192 points, ≥ 95 of them in the first day.
 *    Rollup channels without a column return null: load_pu min, ambient_c min/max.
 *  - /playback/state at day −21 local 19:30 (1.5 h into the 1.40 pu overload): resolution '15m',
 *    hotspot_fo_c max ≥ 120 °C (the THERM.HS alarm rung, §3.2 incident 1); THERM.HS active at ts
 *    (from alarm_events); HI snapshot ts ≤ at and > at − 15 min; DGA ts ≤ at and > at − 1 h.
 *    At t0 − 2 h: resolution 'raw', telemetry ts ≤ at and > at − 60 s.
 *  - POST ARCING (C₂H₂ +30 ppm default) at ×3600 → within 5 driven ticks (5 wall-s),
 *    GET /alarms?state=active has DGA.C2H2 whose explanation cites IEEE C57.104 (§6.4, P5).
 *  - Ack (§6.4 [revised 28 Nov], DECISIONS P3): 200 + alarm_events row actor 'operator';
 *    a retry → 409 CONFLICT with nothing changed; unknown id → 404 NOT_FOUND; a closed
 *    (seed-acked) alarm → 409.
 *  - active = state <> 'NORMAL' (DECISIONS 28 Nov P5 (i)).
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TwinServer } from '../../src/app.js';
import { seedIncidentWindows } from '../../src/seed.js';
import { MS_PER_DAY, MS_PER_HOUR, MS_PER_MIN } from '../support.js';
import { count, makeServer, tickN, type WallClock, nn } from './support.js';

let srv: TwinServer;
let wall: WallClock;
let t0: number;
beforeAll(() => {
  ({ srv, wall } = makeServer({ seed: true }));
  t0 = srv.t0Ms;
});
afterAll(() => srv.close());

interface Agg {
  avg: number | null;
  min: number | null;
  max: number | null;
}
interface TelemetryBody {
  bucketMs: number;
  points: { t: number; ch: Record<string, Agg> }[];
}
const telemetry = async (from: number, to: number, channels: string): Promise<TelemetryBody> =>
  (await request(srv.app).get('/api/v1/telemetry').query({ from, to, channels }).expect(200))
    .body as TelemetryBody;

describe('GET /telemetry bucket selection', () => {
  it('30 d → 1 h buckets, ≤ 1,500 points, avg/min/max; rollup-less min/max are null', async () => {
    const b = await telemetry(t0 - 30 * MS_PER_DAY, t0, 'hotspot_fo_c,load_pu,ambient_c');
    expect(b.bucketMs).toBe(MS_PER_HOUR);
    expect(b.points.length).toBeLessThanOrEqual(1_500);
    expect(b.points.length).toBeGreaterThanOrEqual(720);
    for (const p of b.points) {
      const hs = nn(p.ch.hotspot_fo_c);
      expect(typeof hs.avg).toBe('number');
      expect(nn(hs.min)).toBeLessThanOrEqual(nn(hs.avg));
      expect(nn(hs.max)).toBeGreaterThanOrEqual(nn(hs.avg));
      expect(nn(p.ch.load_pu).min).toBeNull();
      expect(typeof nn(p.ch.load_pu).max).toBe('number');
      expect(nn(p.ch.ambient_c).min).toBeNull();
      expect(nn(p.ch.ambient_c).max).toBeNull();
    }
  });

  it('1 h → 5 s buckets from the 1-s raw rows', async () => {
    const b = await telemetry(t0 - MS_PER_HOUR, t0, 'hotspot_fo_c');
    expect(b.bucketMs).toBe(5_000);
    expect(b.points.length).toBe(720);
    for (const p of b.points) {
      const hs = nn(p.ch.hotspot_fo_c);
      expect(nn(hs.min)).toBeLessThanOrEqual(nn(hs.avg));
      expect(nn(hs.max)).toBeGreaterThanOrEqual(nn(hs.avg));
    }
  });

  it('24 h from exactly the raw horizon → 1 m raw buckets', async () => {
    const b = await telemetry(t0 - 24 * MS_PER_HOUR, t0, 'hotspot_fo_c');
    expect(b.bucketMs).toBe(MS_PER_MIN);
    expect(b.points.length).toBeGreaterThanOrEqual(1_439);
  });

  it('2 d → forced to 15 m buckets, no empty first day', async () => {
    const from = t0 - 2 * MS_PER_DAY;
    const b = await telemetry(from, t0, 'hotspot_fo_c');
    expect(b.bucketMs).toBe(15 * MS_PER_MIN);
    expect(b.points.length).toBeGreaterThanOrEqual(192);
    expect(b.points.length).toBeLessThanOrEqual(193);
    expect(nn(b.points[0]).t).toBeLessThan(from + 15 * MS_PER_MIN);
    expect(b.points.filter((p) => p.t < from + MS_PER_DAY).length).toBeGreaterThanOrEqual(95);
  });
});

interface PlaybackBody {
  at: number;
  resolution: 'raw' | '15m';
  telemetry: { ts: number; ch: Record<string, Agg> } | null;
  hi: { ts: number; hi: number; band: string } | null;
  dga: { ts: number } | null;
  alarms: { id: number; ruleId: string; state: string; severity: string }[];
}

describe('GET /playback/state', () => {
  it('day −21 local 19:30: overload hot spot ≥ 120 °C, THERM.HS active, HI and DGA ≤ ts', async () => {
    const ov = nn(seedIncidentWindows(srv.sim.cfg, t0).find((x) => x.type === 'OVERLOAD'));
    const at = ov.startMs + 90 * MS_PER_MIN;
    const b = (await request(srv.app).get('/api/v1/playback/state').query({ at }).expect(200))
      .body as PlaybackBody;
    expect(b.resolution).toBe('15m');
    expect(nn(b.telemetry).ts).toBeLessThanOrEqual(at);
    expect(nn(nn(nn(b.telemetry).ch.hotspot_fo_c).max)).toBeGreaterThanOrEqual(120);
    expect(b.alarms.some((a) => a.ruleId === 'THERM.HS' && a.state !== 'NORMAL')).toBe(true);
    expect(nn(b.hi).ts).toBeLessThanOrEqual(at);
    expect(nn(b.hi).ts).toBeGreaterThan(at - 15 * MS_PER_MIN);
    expect(nn(b.dga).ts).toBeLessThanOrEqual(at);
    expect(nn(b.dga).ts).toBeGreaterThan(at - MS_PER_HOUR);
  });

  it('t0 − 2 h: raw resolution, nearest row ≤ ts', async () => {
    const at = t0 - 2 * MS_PER_HOUR + 30_000;
    const b = (await request(srv.app).get('/api/v1/playback/state').query({ at }).expect(200))
      .body as PlaybackBody;
    expect(b.resolution).toBe('raw');
    expect(nn(b.telemetry).ts).toBeLessThanOrEqual(at);
    expect(nn(b.telemetry).ts).toBeGreaterThan(at - MS_PER_MIN);
  });
});

interface AlarmBody {
  id: number;
  ruleId: string;
  state: string;
  ackedBy: string | null;
  explanation: { standardRef: { id: string } } | null;
}

describe('ARCING at ×3600 and ack', () => {
  let c2h2: AlarmBody;

  it('DGA.C2H2 active within 5 wall-s, explanation cites IEEE C57.104', async () => {
    await request(srv.app).post('/api/v1/sim/clock').send({ speed: 3600 }).expect(200);
    await request(srv.app)
      .post('/api/v1/sim/scenarios')
      .send({ type: 'ARCING', severity: 30 })
      .expect((r) => expect(r.status).toBeLessThan(300));
    let found: AlarmBody | undefined;
    for (let i = 0; i < 5 && found === undefined; i++) {
      tickN(srv, wall, 1);
      const list = (
        await request(srv.app).get('/api/v1/alarms').query({ state: 'active' }).expect(200)
      ).body as AlarmBody[];
      found = list.find((a) => a.ruleId === 'DGA.C2H2');
    }
    expect(found).toBeDefined();
    expect(nn(nn(found).explanation).standardRef.id).toMatch(/IEEE C57\.104/);
    c2h2 = nn(found);
  });

  it('active list = state <> NORMAL', async () => {
    const list = (
      await request(srv.app).get('/api/v1/alarms').query({ state: 'active' }).expect(200)
    ).body as AlarmBody[];
    expect(list.length).toBe(count(srv, "SELECT count(*) FROM alarms WHERE state <> 'NORMAL'"));
    for (const a of list) expect(a.state).not.toBe('NORMAL');
  });

  it('ack → 200 + operator row; retry → 409 with nothing changed; unknown → 404; closed → 409', async () => {
    const evBefore = count(srv, 'SELECT count(*) FROM alarm_events');
    const r = await request(srv.app)
      .post(`/api/v1/alarms/${c2h2.id}/ack`)
      .send({ by: 'op1' })
      .expect(200);
    expect((r.body as AlarmBody).ackedBy).toBe('op1');
    expect(count(srv, 'SELECT count(*) FROM alarm_events')).toBe(evBefore + 1);
    expect(
      count(
        srv,
        "SELECT count(*) FROM alarm_events WHERE alarm_id = ? AND actor = 'operator'",
        c2h2.id,
      ),
    ).toBe(1);

    const rowAfterAck = srv.db.prepare('SELECT * FROM alarms WHERE id = ?').get(c2h2.id);
    const retry = await request(srv.app)
      .post(`/api/v1/alarms/${c2h2.id}/ack`)
      .send({ by: 'op2' })
      .expect(409);
    expect(retry.body.error.code).toBe('CONFLICT');
    expect(srv.db.prepare('SELECT * FROM alarms WHERE id = ?').get(c2h2.id)).toEqual(rowAfterAck);
    expect(count(srv, 'SELECT count(*) FROM alarm_events')).toBe(evBefore + 1);

    const nf = await request(srv.app).post('/api/v1/alarms/999999999/ack').send({}).expect(404);
    expect(nf.body.error.code).toBe('NOT_FOUND');

    const closed = count(
      srv,
      "SELECT id FROM alarms WHERE state = 'NORMAL' AND rule_id = 'THERM.HS' LIMIT 1",
    );
    const c = await request(srv.app).post(`/api/v1/alarms/${closed}/ack`).send({}).expect(409);
    expect(c.body.error.code).toBe('CONFLICT');
  });
});
