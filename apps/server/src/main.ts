/**
 * Production entry point: load + validate the config, seed, start the 1 Hz loop, listen.
 * Wall time (Date.now) is used only here, as the injected boot time and wall clock.
 */
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { loadConfig } from '@twin/domain';
import { createServer } from './app.js';

const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const configPath = new URL('../../../config/tx-01.json', import.meta.url);
const { config, sources } = loadConfig(JSON.parse(readFileSync(configPath, 'utf8')));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

const srv = createServer({
  config,
  t0Ms: Date.now(),
  dbPath: process.env.DB_PATH ?? 'data/twin.db',
  nowWall: () => Date.now(),
  logger: log,
  sources,
});
const server = await srv.listen(port, host);
log.info(
  { port, t0: new Date(srv.t0Ms).toISOString(), seed_ms: Math.round(srv.seed.seedMs) },
  'TX-01 twin listening',
);

const shutdown = (): void => {
  srv.close();
  server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
