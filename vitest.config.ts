import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // One real Postgres shared by all files: run files serially, reset tables between tests.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 90_000,
    env: {
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://calltrack:calltrack@127.0.0.1:5434/calltrack_test',
    },
  },
});
