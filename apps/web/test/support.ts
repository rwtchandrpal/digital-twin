// Test support: the validated, tag-stripped config (the same object GET /asset returns).
import { readFileSync } from 'node:fs';
import { loadConfig, type TxConfig } from '@twin/domain';

let cached: TxConfig | undefined;
export function config(): TxConfig {
  cached ??= loadConfig(
    JSON.parse(readFileSync(new URL('../../../config/tx-01.json', import.meta.url), 'utf8')),
  ).config;
  return cached;
}
