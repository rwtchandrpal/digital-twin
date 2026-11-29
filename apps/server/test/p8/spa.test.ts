/**
 * P8 SPA fallback (DECISIONS 29 Nov, P8 k): the fallback regex is ^(?!\/api(\/|$)), so
 * /api, /api/ and every unknown /api/... path get the JSON 404, never the SPA's index.html.
 * Deep links outside /api fall back to index.html.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TwinServer } from '../../src/app.js';
import { makeServer } from '../p5/support.js';

const INDEX = '<!doctype html><title>TX-01 test</title>';
let dir: string;
let srv: TwinServer;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'twin-spa-'));
  writeFileSync(path.join(dir, 'index.html'), INDEX);
  ({ srv } = makeServer({ webDist: dir }));
});
afterAll(() => {
  srv.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('SPA fallback vs API 404', () => {
  it.each(['/', '/history', '/alarms/12', '/apix', '/apiary/v1'])('%s → index.html', async (p) => {
    const r = await request(srv.app).get(p);
    expect(r.status).toBe(200);
    expect(r.type).toBe('text/html');
    expect(r.text).toBe(INDEX);
  });

  it.each(['/api', '/api/', '/api/v1/xyz', '/api/v2/state', '/api/x'])(
    '%s → JSON 404 NOT_FOUND',
    async (p) => {
      const r = await request(srv.app).get(p);
      expect(r.status).toBe(404);
      expect(r.type).toBe('application/json');
      expect(r.body).toMatchObject({ error: { code: 'NOT_FOUND' } });
    },
  );

  it('real API routes are unaffected', async () => {
    const r = await request(srv.app).get('/api/v1/healthz');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });
});
