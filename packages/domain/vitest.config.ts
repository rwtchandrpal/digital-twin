import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// Tests read @twin/domain from src via the `@twin/source` export condition; production Node,
// which doesn't set the condition, gets dist (DECISIONS 29 Nov, P8 a).
const SOURCE = '@twin/source';

export default defineConfig({
  resolve: { conditions: [SOURCE, ...defaultClientConditions] },
  ssr: { resolve: { conditions: [SOURCE, ...defaultServerConditions] } },
});
