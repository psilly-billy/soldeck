import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'apps/web/src'),
    },
  },
  // Each integration worker owns PostgreSQL and pg-boss pools. Keep the full
  // suite below the local PostgreSQL connection limit on high-core machines.
  // Opt-in live GCP smoke tests live under tests/smoke/** and run only via vitest.live.config.ts.
  // Tests use throw-away soldeck_test_* databases (tests/test-database.ts); the setup file refuses
  // any connection to the dev database, and the global setup sweeps leftovers from crashed runs.
  test: {
    maxWorkers: 2,
    setupFiles: ['tests/database-guard.ts'],
    globalSetup: ['tests/global-setup.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '.scratch/**', 'tests/smoke/**'],
    // Tests never use the developer's real Google sign-in: no ADC file, no gcloud folder, and a
    // metadata server address that refuses at once. Tests that need credentials inject them.
    env: {
      GOOGLE_APPLICATION_CREDENTIALS: '',
      CLOUDSDK_CONFIG: path.join(rootDir, '.scratch', 'no-gcloud-config-for-tests'),
      GCE_METADATA_HOST: '127.0.0.1:9',
    },
  },
});
