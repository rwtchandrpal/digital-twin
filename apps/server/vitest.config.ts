import { defineConfig } from 'vitest/config';

// Server test files run one at a time: the P4 plant timing test and the P5 seed budget test
// measure wall time, and the CPU-heavy seed suites would otherwise skew them (DECISIONS 28 Nov).
export default defineConfig({
  test: { fileParallelism: false },
});
