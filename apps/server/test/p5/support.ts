/**
 * P5 test support: the server factory contract the tests are written against, frame builders,
 * a controllable wall clock and a minimal SSE client.
 *
 * Server contract (apps/server/src/app.ts, written after these tests are approved):
 *
 *   createServer({ config, t0Ms, dbPath, nowWall, autoStart, seed, captureSeedFrames, speed })
 *     t0Ms       boot wall time (epoch ms); sim t0 = t0Ms floored to the whole minute (§3.1)
 *     dbPath     ':memory:' in tests; a file path is deleted (+ -wal/-shm) and rebuilt (§6.3)
 *     nowWall    injected wall clock (epoch ms): reorder timeout, ingested_wall, SSE id base
 *     autoStart  false in tests: no timers; tests drive srv.tick() deterministically
 *     seed       false skips the 30-day seed (fast ingest/SSE tests); default true
 *   → TwinServer {
 *       app, db (better-sqlite3), sim (Simulator), core (TwinCore), ingest, sse, t0Ms,
 *       seed: { seedMs, edgeFrames, dgaFrames, watermark, budgetNote, frames? },
 *       tick()    one wall tick (§2.3): substeps → ingest → flushReorderBuffers → checkStale
 *                 → HI/forecast → commit (one transaction) → SSE publish
 *       commit()  commit the queued writes in one transaction (what tick() does at its end)
 *       stats()   GET /stats/ingest counters
 *       listen(port) → http.Server, close()
 *     }
 *   ingest.receive(raw: unknown)   validate → dedupe/reorder → classify → queue write → apply
 *   ingest.flushReorderBuffers()   release gaps whose oldest held frame waited > 2 s wall
 *   Ingest applies frames through core.apply(frame, { retrospective }), so a spy sees the order.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EdgeChannels, EdgeFrame, TxConfig } from '@twin/domain';
import { createServer, type TwinServer, type ServerOptions } from '../../src/app.js';
import { config, MON_T0_MS } from '../support.js';

export { MON_T0_MS };

/** Boot wall time used by the tests (Monday 30 Nov 2026 00:00 IST, a 15-min boundary). */
export const BOOT_WALL_MS = MON_T0_MS;

export interface WallClock {
  t: number;
  readonly now: () => number;
}

export function wallClock(start = BOOT_WALL_MS): WallClock {
  const w: WallClock = { t: start, now: () => w.t };
  return w;
}

export function makeServer(opts: Partial<ServerOptions> & { wall?: WallClock } = {}): {
  srv: TwinServer;
  wall: WallClock;
} {
  const wall = opts.wall ?? wallClock(opts.t0Ms ?? BOOT_WALL_MS);
  const srv = createServer({
    config: opts.config ?? config(),
    t0Ms: opts.t0Ms ?? BOOT_WALL_MS,
    dbPath: ':memory:',
    nowWall: wall.now,
    autoStart: false,
    seed: false,
    ...opts,
  });
  return { srv, wall };
}

/** One wall tick: advance the injected wall clock by 1 s, then run the server tick. */
export function tickN(srv: TwinServer, wall: WallClock, n: number): void {
  for (let i = 0; i < n; i++) {
    wall.t += 1000;
    srv.tick();
  }
}

export const NORMAL_CH: EdgeChannels = {
  ambient_c: 18,
  load_pu: 0.6,
  top_oil_c: 55,
  hotspot_fo_c: 70,
  fan_cmd: 1,
  pd_max_pc: 20,
  pd_rate_pps: 5,
};

/** Edge frame for seq, stamped `stepMs` apart and ending at `endTsMs` for seq = `lastSeq`. */
export function edgeFrame(
  seq: number,
  tsMs: number,
  ch: Partial<EdgeChannels> = {},
  extra: Partial<EdgeFrame> = {},
): EdgeFrame {
  return {
    v: 1,
    kind: 'edge',
    assetId: 'TX-01',
    deviceId: 'edge-1',
    seq,
    eventTs: tsMs,
    ch: { ...NORMAL_CH, ...ch },
    ...extra,
  };
}

/** Frames seq 1..n, 60 s apart, the last stamped at `lastTsMs` (≤ sim now). */
export function edgeRun(
  fromSeq: number,
  toSeq: number,
  lastSeq: number,
  lastTsMs: number,
  ch: Partial<EdgeChannels> = {},
): EdgeFrame[] {
  const out: EdgeFrame[] = [];
  for (let s = fromSeq; s <= toSeq; s++)
    out.push(edgeFrame(s, lastTsMs - (lastSeq - s) * 60_000, ch));
  return out;
}

export function count(srv: TwinServer, sql: string, ...params: unknown[]): number {
  const row = srv.db.prepare(sql).get(...params) as Record<string, number> | undefined;
  if (row === undefined) throw new Error(`no row for ${sql}`);
  return Number(Object.values(row)[0]);
}

export function cfgOf(srv: TwinServer): TxConfig {
  return srv.sim.cfg;
}

// ---------------------------------------------------------------- SSE client

export interface SseMessage {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
}

export interface SseClient {
  readonly res: http.IncomingMessage;
  readonly messages: SseMessage[];
  readonly comments: string[];
  /** Resolves once `n` messages have arrived in total (or rejects after `timeoutMs`). */
  waitFor(n: number, timeoutMs?: number): Promise<SseMessage[]>;
  waitForComment(text: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export async function listen(srv: TwinServer): Promise<{ server: http.Server; port: number }> {
  const server = await srv.listen(0);
  return { server, port: (server.address() as AddressInfo).port };
}

export function sseConnect(
  port: number,
  opts: { lastEventId?: string; since?: string; headers?: Record<string, string> } = {},
): Promise<SseClient> {
  const path = `/api/v1/stream${opts.since !== undefined ? `?since=${opts.since}` : ''}`;
  const headers: Record<string, string> = { Accept: 'text/event-stream', ...opts.headers };
  if (opts.lastEventId !== undefined) headers['Last-Event-ID'] = opts.lastEventId;
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const messages: SseMessage[] = [];
      const comments: string[] = [];
      const waiters: (() => void)[] = [];
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let id: string | null = null;
          let event = 'message';
          const data: string[] = [];
          let isMsg = false;
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) {
              comments.push(line.slice(1).trim());
            } else if (line.startsWith('id:')) {
              id = line.slice(3).trim();
              isMsg = true;
            } else if (line.startsWith('event:')) {
              event = line.slice(6).trim();
              isMsg = true;
            } else if (line.startsWith('data:')) {
              data.push(line.slice(5).trimStart());
              isMsg = true;
            }
          }
          if (isMsg) messages.push({ id, event, data: data.join('\n') });
        }
        for (const w of waiters.splice(0)) w();
      });
      const waitUntil = (ok: () => boolean, timeoutMs: number, what: string): Promise<void> =>
        new Promise((res2, rej2) => {
          const timer = setTimeout(() => rej2(new Error(`timeout waiting for ${what}`)), timeoutMs);
          const check = (): void => {
            if (ok()) {
              clearTimeout(timer);
              res2();
            } else waiters.push(check);
          };
          check();
        });
      resolve({
        res,
        messages,
        comments,
        waitFor: async (n, timeoutMs = 2000) => {
          await waitUntil(() => messages.length >= n, timeoutMs, `${n} SSE messages`);
          return messages;
        },
        waitForComment: (text, timeoutMs = 2000) =>
          waitUntil(() => comments.includes(text), timeoutMs, `comment ${text}`),
        close: () =>
          new Promise((done) => {
            res.once('close', () => done());
            req.destroy();
          }),
      });
    });
    req.on('error', reject);
  });
}

/** Let the event loop deliver pending socket writes. */
export const settle = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Non-null with a named failure instead of a `!` assertion. */
export function nn<T>(v: T | null | undefined, what = 'value'): T {
  if (v === null || v === undefined) throw new Error(`expected a ${what}`);
  return v;
}
