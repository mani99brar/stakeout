import { defineConfig } from 'vitest/config';

// Tests that need a network are named *.live.test.ts and run only with STAKEOUT_LIVE=1.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: process.env.STAKEOUT_LIVE === '1' ? [] : ['test/**/*.live.test.ts'],
    testTimeout: 30_000,
  },
});
