/**
 * Production entry point: load + validate the config, apply the env overrides, seed, start the
 * 1 Hz loop, listen. Wall time (Date.now) is used only here, as the injected boot time and wall
 * clock. Env (architecture §10): PORT, HOST, DB_PATH, SEED, DEFAULT_SPEED, LOG_LEVEL.
 */
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { loadConfig } from '@twin/domain';
import { createServer } from './app.js';
import { applyEnvOverrides, ensureDbDir } from './boot.js';

const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const configPath = new URL('../../../config/tx-01.json', import.meta.url);
const loaded = loadConfig(JSON.parse(readFileSync(configPath, 'utf8')));
const { config, overrides } = applyEnvOverrides(loaded.config, process.env);
for (const o of overrides)
  log.info(o, `env override ${o.env}: ${o.configPath} ${o.from} -> ${o.to}`);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const dbPath = process.env.DB_PATH ?? 'data/twin.db';
ensureDbDir(dbPath);

const srv = createServer({
  config,
  t0Ms: Date.now(),
  dbPath,
  nowWall: () => Date.now(),
  logger: log,
  sources: loaded.sources,
});
const server = await srv.listen(port, host);
log.info(
  { port, dbPath, t0: new Date(srv.t0Ms).toISOString(), seed_ms: Math.round(srv.seed.seedMs) },
  'TX-01 twin listening',
);

const shutdown = (signal: string): void => {
  log.info({ signal }, 'shutting down');
  srv.close();
  server.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
