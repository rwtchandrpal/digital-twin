import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// `npm run test:perf`: the wall-time assertions only (seed budget, 30-day plant run). Never part
// of `npm test` or CI, where shared runners make wall time meaningless (DECISIONS 29 Nov, P8 f).
const SOURCE = '@twin/source';

export default defineConfig({
  resolve: { conditions: [SOURCE, ...defaultClientConditions] },
  ssr: { resolve: { conditions: [SOURCE, ...defaultServerConditions] } },
  // silent: false, so the measured numbers are always printed (that is what this suite is for).
  test: { include: ['test/perf/**/*.test.ts'], fileParallelism: false, silent: false },
});
