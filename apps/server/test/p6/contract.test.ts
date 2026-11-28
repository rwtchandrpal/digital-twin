/**
 * P6 server contract changes (DECISIONS 28 Nov "P6 spec decisions"; architecture §6.4/§6.5
 * [revised 28 Nov]). One seeded server; the snapshot / state / asset checks run before any tick.
 *
 * Expected values:
 *  - (6) SSE `snapshot` data deep-equals GET /state taken with no tick in between (one builder),
 *    and both carry `forecast`, `pd` and `ageing.eq24h_h`.
 *  - (1) eq24h_h = lol_h(now) − reference, reference = lol_h of the last raw row ≤ (15-min grid
 *    point of now) − 24 h, else lol_h_end of the last complete rollup bucket ending ≤ that time.
 *    The subtraction is live: two states inside one grid interval share the reference.
 *  - (2) pd: baselinePc learned in the seed (§4.5), rho a number, mean1hPc = rho · baselinePc,
 *    confirmedByH2 false in the healthy state.
 *  - (3) One DGA shape: /state lastDga, SSE `dga` and GET /dga rows have the same keys; a live
 *    `dga` event equals its persisted GET /dga row on every field except `episode` (not stored).
 *  - (4) GET /asset sources = loadConfig().sources as an object; {} when none were passed.
 *  - (5) GET /asset config.assumptions.site.timeZone = 'Asia/Kolkata'.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@twin/domain';
import type { TwinServer } from '../../src/app.js';
import { MS_PER_HOUR, MS_PER_MIN, rawConfig } from '../support.js';
import { listen, makeServer, sseConnect, tickN, type WallClock, nn } from '../p5/support.js';

const loaded = loadConfig(rawConfig());
let srv: TwinServer;
let wall: WallClock;
let port: number;

beforeAll(async () => {
  ({ srv, wall } = makeServer({ seed: true, sources: loaded.sources }));
  ({ port } = await listen(srv));
});
afterAll(() => srv.close());

type Body = Record<string, unknown>;
const getState = async (): Promise<Body> =>
  (await request(srv.app).get('/api/v1/state').expect(200)).body as Body;

function lolReference(nowMs: number): number {
  const bucketMs = srv.sim.cfg.seed.rollupBucketMin * MS_PER_MIN;
  const target = Math.floor(nowMs / bucketMs) * bucketMs - 24 * MS_PER_HOUR;
  const raw = srv.db
    .prepare(
      'SELECT lol_h FROM telemetry WHERE ts <= ? AND lol_h IS NOT NULL ORDER BY ts DESC LIMIT 1',
    )
    .get(target) as { lol_h: number } | undefined;
  if (raw !== undefined) return raw.lol_h;
  const roll = srv.db
    .prepare(
      'SELECT lol_h_end FROM telemetry_15m WHERE bucket_ts + ? <= ? ORDER BY bucket_ts DESC LIMIT 1',
    )
    .get(bucketMs, target) as { lol_h_end: number } | undefined;
  return nn(roll).lol_h_end;
}

describe('P6 (6): snapshot and GET /state share one builder', () => {
  it('snapshot data deep-equals GET /state, with forecast, pd and eq24h_h', async () => {
    const c = await sseConnect(port);
    const [snap] = await c.waitFor(1);
    await c.close();
    expect(nn(snap).event).toBe('snapshot');
    const fromSse = JSON.parse(nn(snap).data) as Body;
    const fromRest = await getState();
    expect(fromSse).toEqual(fromRest);
    expect(fromRest).toHaveProperty('forecast');
    expect(fromRest).toHaveProperty('pd');
    expect(fromRest).toHaveProperty('ageing.eq24h_h');
  });
});

describe('P6 (1): ageing.eq24h_h', () => {
  it('= lol_h now − reference at (grid point − 24 h), reference cached within the grid interval', async () => {
    const s = await getState();
    const ageing = s.ageing as { lol_h: number; eq24h_h: number | null };
    const ref = lolReference(s.simTs as number);
    expect(ageing.eq24h_h).not.toBeNull();
    expect(nn(ageing.eq24h_h)).toBeCloseTo(ageing.lol_h - ref, 9);
    expect(nn(ageing.eq24h_h)).toBeGreaterThan(0);
    expect(nn(ageing.eq24h_h)).toBeLessThan(24 * 16); // V ≤ 16 over 24 h in seeded normal days
  });
});

describe('P6 (2): pd block', () => {
  it('baseline learned, mean1hPc = rho · baselinePc, no H2 corroboration when healthy', async () => {
    const { pd } = (await getState()) as {
      pd: { rho: number; baselinePc: number; mean1hPc: number; confirmedByH2: boolean };
    };
    expect(pd.baselinePc).toBeGreaterThan(0);
    expect(typeof pd.rho).toBe('number');
    expect(pd.mean1hPc).toBeCloseTo(pd.rho * pd.baselinePc, 9);
    expect(pd.confirmedByH2).toBe(false);
    expect(pd.rho).toBeCloseTo(nn(srv.core.lastRho), 12);
  });
});

describe('P6 (4)/(5): GET /asset', () => {
  it('returns the src tags and the site time zone', async () => {
    const a = (await request(srv.app).get('/api/v1/asset').expect(200)).body as {
      sources: Record<string, string>;
      config: { assumptions: { site: { timeZone: string } } };
    };
    expect(a.sources).toEqual(Object.fromEntries(loaded.sources));
    expect(a.sources['assumptions.site.utcOffsetMin']).toBe('design');
    expect(a.config.assumptions.site.timeZone).toBe('Asia/Kolkata');
  });

  it('sources = {} when the server was created without them', async () => {
    const { srv: bare } = makeServer();
    const a = (await request(bare.app).get('/api/v1/asset').expect(200)).body as Body;
    bare.close();
    expect(a.sources).toEqual({});
  });
});

describe('P6 (3): one DGA shape everywhere', () => {
  it('/state lastDga, SSE dga and GET /dga agree', async () => {
    const s = await getState();
    const lastDga = nn(s.lastDga as Body | null);

    // Live dga events: run at ×3600 (1 tick = 1 sim-hour, one DGA sample per sim-hour).
    const published: { event: string; payload: unknown }[] = [];
    const orig = srv.sse.publish.bind(srv.sse);
    srv.sse.publish = (event: string, payload: unknown) => {
      published.push({ event, payload });
      return orig(event, payload);
    };
    srv.sim.clock.setSpeed(3600);
    srv.core.setSpeed(3600);
    tickN(srv, wall, 3);
    srv.sse.publish = orig;
    const dgaEvents = published.filter((p) => p.event === 'dga').map((p) => p.payload as Body);
    expect(dgaEvents.length).toBeGreaterThan(0);
    const ev = nn(dgaEvents.at(-1));

    const ts = ev.ts as number;
    const rows = (
      await request(srv.app)
        .get('/api/v1/dga')
        .query({ from: ts, to: ts + 1 })
        .expect(200)
    ).body as Body[];
    expect(rows).toHaveLength(1);
    const row = nn(rows[0]);

    const keys = Object.keys(row).sort();
    expect(Object.keys(ev).sort()).toEqual(keys);
    expect(Object.keys(lastDga).sort()).toEqual(keys);
    expect({ ...ev, episode: null }).toEqual({ ...row, episode: null });
    expect(row.episode).toBeNull();
    expect(ev.episode).not.toBeNull();
  });
});
