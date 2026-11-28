/**
 * Shared support for the P4 server tests.
 *
 * - `rawConfig()` is the parsed config/tx-01.json; `config()` the validated, tag-stripped one.
 * - `configWith(mutate)` edits a copy of the raw JSON and re-validates it through loadConfig, so
 *   test variants (e.g. noise-free) still pass the real zod schema.
 * - Times: MON_T0_MS is Monday 30 Nov 2026 00:00 IST, so a 3-day run is three weekdays.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig, type TxConfig } from '@twin/domain';

const CONFIG_PATH = new URL('../../../config/tx-01.json', import.meta.url);
const RAW = readFileSync(CONFIG_PATH, 'utf8');

export type Json = Record<string, unknown>;

export function rawConfig(): Json {
  return JSON.parse(RAW) as Json;
}

let cached: TxConfig | undefined;
export function config(): TxConfig {
  cached ??= loadConfig(rawConfig()).config;
  return cached;
}

/** Set a tagged `{value}` at a dot path in the raw JSON. */
export function setValue(raw: Json, path: string, value: number): void {
  const keys = path.split('.');
  let node: Json = raw;
  for (const k of keys) {
    const next = node[k];
    if (next === null || typeof next !== 'object') throw new Error(`bad config path ${path}`);
    node = next as Json;
  }
  if (!('value' in node)) throw new Error(`${path} is not a tagged value`);
  node.value = value;
}

export function configWith(mutate: (raw: Json) => void): TxConfig {
  const raw = rawConfig();
  mutate(raw);
  return loadConfig(raw).config;
}

/** Every stochastic term off: load/ambient AR(1), sensor noise, DGA analyser noise. */
export function noiseFreeConfig(): TxConfig {
  return configWith((raw) => {
    setValue(raw, 'sim.load.ar1SigmaPct', 0);
    setValue(raw, 'sim.ambient.ar1SigmaC', 0);
    setValue(raw, 'sim.sensorNoise.temperatureSigmaC', 0);
    setValue(raw, 'sim.sensorNoise.hotSpotFoSigmaC', 0);
    setValue(raw, 'sim.noise.dgaRelSigma', 0);
    setValue(raw, 'sim.noise.c2h2FloorSigmaPpm', 0);
  });
}

export const MS_PER_MIN = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;
/** Monday 30 Nov 2026, 00:00 IST (UTC+5:30). */
export const MON_T0_MS = Date.UTC(2026, 10, 29, 18, 30);

export function sha256(lines: readonly string[]): string {
  const h = createHash('sha256');
  for (const l of lines) h.update(l).update('\n');
  return h.digest('hex');
}

/** Test progress figures (the numbers the P4 report quotes). */
export function report(msg: string): void {
  // eslint-disable-next-line no-console
  console.info(msg);
}

/** `arr[i]` (negative counts from the end), with a named failure instead of a `!` assertion. */
export function at<T>(arr: readonly T[], i: number): T {
  const v = arr.at(i);
  if (v === undefined) throw new Error(`no element [${i}] of ${arr.length}`);
  return v;
}
