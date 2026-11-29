/**
 * Boot-time environment (architecture §10, DECISIONS 29 Nov P8 b/c).
 *
 *  - `SEED` and `DEFAULT_SPEED` override `sim.clock.seed` / `sim.clock.defaultSpeed`. Each is
 *    zod-validated (SEED: a decimal uint32, the PRNG seed range; DEFAULT_SPEED: one of
 *    `sim.clock.speeds`). A bad value throws, so boot fails loudly instead of running on a default.
 *  - `ensureDbDir` creates the database's parent directory (better-sqlite3 refuses to open a file
 *    in a missing directory).
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { TxConfig } from '@twin/domain';

const UINT32_MAX = 0xffff_ffff;

export interface EnvOverride {
  readonly env: 'SEED' | 'DEFAULT_SPEED';
  readonly configPath: string;
  readonly from: number;
  readonly to: number;
}

export class BootEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootEnvError';
  }
}

const decimalInt = z
  .string()
  .regex(/^\d+$/, 'must be a non-negative decimal integer')
  .transform(Number);

function parse<T>(name: string, schema: z.ZodType<T>, raw: string): T {
  const r = schema.safeParse(raw);
  if (!r.success) {
    const why = r.error.issues.map((i) => i.message).join('; ');
    throw new BootEnvError(`${name}=${JSON.stringify(raw)} is invalid: ${why}`);
  }
  return r.data;
}

/** Apply SEED / DEFAULT_SPEED from `env` to a copy of `cfg`. Unset (or empty) = no override. */
export function applyEnvOverrides(
  cfg: TxConfig,
  env: Readonly<Record<string, string | undefined>>,
): { config: TxConfig; overrides: EnvOverride[] } {
  const clock = cfg.sim.clock;
  let seed = clock.seed;
  let defaultSpeed = clock.defaultSpeed;
  const overrides: EnvOverride[] = [];

  const rawSeed = env.SEED;
  if (rawSeed !== undefined && rawSeed !== '') {
    seed = parse('SEED', decimalInt.pipe(z.number().int().max(UINT32_MAX)), rawSeed);
    overrides.push({ env: 'SEED', configPath: 'sim.clock.seed', from: clock.seed, to: seed });
  }
  const rawSpeed = env.DEFAULT_SPEED;
  if (rawSpeed !== undefined && rawSpeed !== '') {
    const speeds = clock.speeds;
    defaultSpeed = parse(
      'DEFAULT_SPEED',
      decimalInt.pipe(
        z
          .number()
          .refine(
            (v) => speeds.includes(v),
            `must be one of sim.clock.speeds (${speeds.join(', ')})`,
          ),
      ),
      rawSpeed,
    );
    overrides.push({
      env: 'DEFAULT_SPEED',
      configPath: 'sim.clock.defaultSpeed',
      from: clock.defaultSpeed,
      to: defaultSpeed,
    });
  }
  if (overrides.length === 0) return { config: cfg, overrides };
  return {
    config: { ...cfg, sim: { ...cfg.sim, clock: { ...clock, seed, defaultSpeed } } },
    overrides,
  };
}

/** Create the parent directory of a file database (no-op for ':memory:'). */
export function ensureDbDir(dbPath: string): void {
  if (dbPath === ':memory:') return;
  mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
}
