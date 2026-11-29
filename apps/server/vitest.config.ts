import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// Tests read @twin/domain from src via the `@twin/source` export condition; production Node,
// which doesn't set the condition, gets dist (DECISIONS 29 Nov, P8 a).
const SOURCE = '@twin/source';

// Server test files run one at a time: the CPU-heavy seed suites skew each other otherwise
// (DECISIONS 28 Nov). The wall-time perf tests live in test/perf and run only via `test:perf`
// (DECISIONS 29 Nov, P8 f); they are excluded here so `npm test` and CI never assert wall time.
export default defineConfig({
  resolve: { conditions: [SOURCE, ...defaultClientConditions] },
  ssr: { resolve: { conditions: [SOURCE, ...defaultServerConditions] } },
  test: {
    fileParallelism: false,
    exclude: ['**/node_modules/**', '**/dist/**', 'test/perf/**'],
  },
});
