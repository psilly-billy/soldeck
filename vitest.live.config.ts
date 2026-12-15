import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Dedicated Vitest configuration for opt-in Live GCP Smoke tests (`tests/smoke/**`).
 * Never invoked by default `pnpm test` / `vitest.config.ts`.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'apps/web/src'),
    },
  },
  test: {
    include: ['tests/smoke/**/*.smoke.test.ts'],
    setupFiles: ['tests/database-guard.ts', 'tests/test-database-cleanup.ts'],
    globalSetup: ['tests/global-setup.ts'],
    env: { SOLDECK_LIVE_SMOKE_CONFIG: 'true' },
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
