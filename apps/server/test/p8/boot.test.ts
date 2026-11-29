/**
 * P8 boot environment (DECISIONS 29 Nov, P8 b and c).
 *
 *  - SEED / DEFAULT_SPEED override sim.clock.seed / sim.clock.defaultSpeed; unset or empty = none.
 *  - Bad values throw BootEnvError (boot fails loudly): SEED must be a decimal uint32,
 *    DEFAULT_SPEED one of sim.clock.speeds.
 *  - The loaded config is never mutated.
 *  - ensureDbDir creates a missing data directory, so a file DB opens from a clean checkout.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type TwinServer } from '../../src/app.js';
import { applyEnvOverrides, BootEnvError, ensureDbDir } from '../../src/boot.js';
import { config } from '../support.js';
import { BOOT_WALL_MS, makeServer, wallClock } from '../p5/support.js';

describe('SEED / DEFAULT_SPEED env overrides', () => {
  it('unset or empty → same config object, no overrides', () => {
    const cfg = config();
    expect(applyEnvOverrides(cfg, {})).toEqual({ config: cfg, overrides: [] });
    const r = applyEnvOverrides(cfg, { SEED: '', DEFAULT_SPEED: '' });
    expect(r.config).toBe(cfg);
    expect(r.overrides).toEqual([]);
  });

  it('valid values override sim.clock and are reported; the input config is untouched', () => {
    const cfg = config();
    const before = JSON.stringify(cfg);
    const { config: out, overrides } = applyEnvOverrides(cfg, { SEED: '7', DEFAULT_SPEED: '3600' });
    expect(out.sim.clock.seed).toBe(7);
    expect(out.sim.clock.defaultSpeed).toBe(3600);
    expect(overrides).toEqual([
      { env: 'SEED', configPath: 'sim.clock.seed', from: cfg.sim.clock.seed, to: 7 },
      {
        env: 'DEFAULT_SPEED',
        configPath: 'sim.clock.defaultSpeed',
        from: cfg.sim.clock.defaultSpeed,
        to: 3600,
      },
    ]);
    expect(JSON.stringify(cfg)).toBe(before);
  });

  it('SEED bounds: 0 and 2^32 − 1 accepted', () => {
    expect(applyEnvOverrides(config(), { SEED: '0' }).config.sim.clock.seed).toBe(0);
    expect(applyEnvOverrides(config(), { SEED: '4294967295' }).config.sim.clock.seed).toBe(
      4294967295,
    );
  });

  it.each(['abc', '-1', '1.5', '1e3', ' 42', '4294967296'])('SEED=%j fails boot', (v) => {
    expect(() => applyEnvOverrides(config(), { SEED: v })).toThrow(BootEnvError);
    expect(() => applyEnvOverrides(config(), { SEED: v })).toThrow(/^SEED=/);
  });

  it.each(['50', '0', 'fast', '60.0', '-60'])('DEFAULT_SPEED=%j fails boot', (v) => {
    expect(() => applyEnvOverrides(config(), { DEFAULT_SPEED: v })).toThrow(BootEnvError);
    expect(() => applyEnvOverrides(config(), { DEFAULT_SPEED: v })).toThrow(/^DEFAULT_SPEED=/);
  });

  it('every configured speed is accepted', () => {
    for (const s of config().sim.clock.speeds) {
      const r = applyEnvOverrides(config(), { DEFAULT_SPEED: String(s) });
      expect(r.config.sim.clock.defaultSpeed).toBe(s);
    }
  });

  it('the overridden config drives the server: speed, and the PRNG streams', () => {
    const frames = (env: Record<string, string>) => {
      const { config: cfg } = applyEnvOverrides(config(), env);
      const { srv, wall } = makeServer({ config: cfg, speed: undefined });
      try {
        expect(srv.sim.clock.speed).toBe(cfg.sim.clock.defaultSpeed);
        srv.tick();
        wall.t += 1000;
        srv.tick();
        return JSON.stringify(srv.core.lastEdge?.ch);
      } finally {
        srv.close();
      }
    };
    const fast = applyEnvOverrides(config(), { DEFAULT_SPEED: '3600' }).config;
    const { srv } = makeServer({ config: fast, speed: undefined });
    expect(srv.sim.clock.speed).toBe(3600);
    srv.close();
    expect(frames({ SEED: '7' })).not.toBe(frames({ SEED: '42' }));
    expect(frames({ SEED: '42' })).toBe(frames({}));
  });
});

describe('missing data directory', () => {
  let dir: string | null = null;
  let srv: TwinServer | null = null;
  afterEach(() => {
    srv?.close();
    srv = null;
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('ensureDbDir creates the nested parent; the file DB then opens', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'twin-p8-'));
    const dbPath = path.join(dir, 'a', 'b', 'twin.db');
    expect(existsSync(path.dirname(dbPath))).toBe(false);
    ensureDbDir(dbPath);
    expect(existsSync(path.dirname(dbPath))).toBe(true);
    srv = createServer({
      config: config(),
      t0Ms: BOOT_WALL_MS,
      dbPath,
      nowWall: wallClock().now,
      autoStart: false,
      seed: false,
    });
    expect(existsSync(dbPath)).toBe(true);
    ensureDbDir(dbPath); // idempotent on an existing directory
  });

  it('without it, better-sqlite3 refuses to open (why main.ts calls it)', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'twin-p8-'));
    const dbPath = path.join(dir, 'missing', 'twin.db');
    expect(() =>
      createServer({
        config: config(),
        t0Ms: BOOT_WALL_MS,
        dbPath,
        nowWall: wallClock().now,
        autoStart: false,
        seed: false,
      }),
    ).toThrow(/directory does not exist/);
  });

  it(':memory: is a no-op', () => {
    expect(() => ensureDbDir(':memory:')).not.toThrow();
  });
});
