import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { readEnvFile } from './scripts/soldeck/env.mjs';
import { DATABASE_TEST_TIME_MS } from './tests/wait-time';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const OTHER_TEST_TIMEOUT_MS = 30_000;

// The bundled database's port and password come from the repo-root .env (`pnpm setup:local` writes a
// random password there), unless the real environment sets them. Set here, before the global setup and
// the test processes start, so both reach the same server as Soldeck itself (`localDatabaseUrl`).
const rootEnv = readEnvFile(path.join(rootDir, '.env'));
for (const key of ['SOLDECK_DB_PORT', 'SOLDECK_DB_PASSWORD'] as const) {
  if (process.env[key] === undefined && rootEnv[key] !== undefined) process.env[key] = rootEnv[key];
}

/**
 * The suite runs as three groups ("projects"), so a quick subset exists:
 *
 *   unit      plain logic, no browser page and no database        pnpm test:unit
 *   ui        React components and pages in jsdom                  pnpm test:ui
 *   database  everything that creates a throw-away PostgreSQL DB   pnpm test:db
 *
 * `pnpm test` runs all three. A test file is put in its group by what it contains, so nothing has to
 * be registered or renamed: the `// @vitest-environment jsdom` line makes it "ui", an import of
 * tests/harness.ts or tests/test-database.ts makes it "database", anything else is "unit". The group
 * only decides how many files run side by side; every file has the same safety setup in every group.
 */
type Group = 'unit' | 'ui' | 'database';

function groupOf(file: string): Group {
  const source = fs.readFileSync(file, 'utf8');
  if (source.includes('@vitest-environment jsdom')) return 'ui';
  if (/from '\.\/(harness|test-database)'/.test(source)) return 'database';
  return 'unit';
}

/** Test files under tests/, at any depth, except the live smoke tests and the browser smoke test (Playwright). */
function testFiles(dir: string): string[] {
  return fs.readdirSync(path.join(rootDir, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return relative === 'tests/smoke' || relative === 'tests/browser' ? [] : testFiles(relative);
      return /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name) ? [relative] : [];
    });
}

// A test file placed next to the code instead of under tests/ runs in the "unit" group.
const groups: Record<Group, string[]> = {
  unit: ['{apps,packages,scripts,infra}/**/*.{test,spec}.?(c|m)[jt]s?(x)'], ui: [], database: [],
};
for (const file of testFiles('tests')) groups[groupOf(path.join(rootDir, file))].push(file);

/**
 * Files that run side by side in each group, at most. The groups run one after another (quickest
 * first), so these do not add up. Locally, two processor threads are left for PostgreSQL and
 * whatever else runs on the computer (a dev server, usually). On a dedicated CI runner (4 CPUs),
 * `unit` and `ui` never touch PostgreSQL and can use all CPUs, while `database` leaves one CPU for
 * PostgreSQL (3 workers on 4-CPU CI, keeping total connections well below PostgreSQL's default
 * max_connections = 100 even when multiple getRuntime() files run together).
 */
const cpus = os.availableParallelism();
const isCi = Boolean(process.env.CI);
const spare = Math.max(2, cpus - 2);
const workers: Record<Group, number> = isCi
  ? { unit: Math.min(6, cpus), ui: Math.min(6, cpus), database: Math.min(5, Math.max(2, cpus - 1)) }
  : { unit: Math.min(6, spare), ui: Math.min(6, spare), database: Math.min(5, spare) };
const order: Group[] = ['unit', 'ui', 'database'];
/** Per test and per hook in the database group (see below and tests/wait-time.ts). */
const DATABASE_TEST_TIMEOUT_MS = DATABASE_TEST_TIME_MS;

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'apps/web/src'),
    },
  },
  // Opt-in live GCP smoke tests live under tests/smoke/** and run only via vitest.live.config.ts; the
  // browser smoke test under tests/browser/** runs only with Playwright (`pnpm test:browser`).
  // Tests use throw-away soldeck_test_* databases (tests/test-database.ts); the setup file refuses
  // any connection to the dev database, and the global setup sweeps leftovers from crashed runs and
  // prepares the migrated template database the tests copy.
  test: {
    projects: order.map((name, index) => ({
      extends: true,
      test: {
        name,
        // A group with no files must match nothing rather than fall back to the default pattern.
        include: groups[name].length ? groups[name] : ['tests/no-such-file'],
        maxWorkers: workers[name],
        sequence: { groupOrder: index },
        // A database test copies the template database and runs pg-boss, and waits for background work
        // (up to WAIT_TIME_MS each): on a slow runner (Windows CI) that takes far longer than the 5-second
        // default, so the whole group gets more time than one full wait.
        ...(name === 'database' ? { testTimeout: DATABASE_TEST_TIMEOUT_MS, hookTimeout: DATABASE_TEST_TIMEOUT_MS } : {}),
        // Page tests render whole forms in jsdom and guard tests read many files: on the Windows runner
        // either can pass 5 seconds while the other groups run, so they get room too (a fast test is
        // not slowed by this; only a hung one waits longer before it fails).
        ...(name !== 'database' ? { testTimeout: OTHER_TEST_TIMEOUT_MS } : {}),
      },
    })),
    // `pnpm test:coverage`: which product code the tests run, as a report in coverage/ (not in git).
    coverage: {
      provider: 'v8',
      include: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts', 'scripts/**/*.ts'],
      reporter: ['text-summary', 'html', 'json-summary'],
      reportsDirectory: 'coverage',
    },
    setupFiles: ['tests/database-guard.ts', 'tests/test-database-cleanup.ts', 'tests/process-guard.ts', 'tests/local-folders.ts'],
    globalSetup: ['tests/global-setup.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '.scratch/**', 'tests/smoke/**', 'tests/browser/**'],
    // Tests never use the developer's real Google sign-in: no ADC file, no gcloud folder, and a
    // metadata server address that refuses at once. Tests that need credentials inject them.
    env: {
      GOOGLE_APPLICATION_CREDENTIALS: '',
      CLOUDSDK_CONFIG: path.join(rootDir, '.scratch', 'no-gcloud-config-for-tests'),
      GCE_METADATA_HOST: '127.0.0.1:9',
      // Tests never read or write the developer's real access key (packages/core/src/local-access-key.ts).
      SOLDECK_ACCESS_DIR: path.join(rootDir, '.scratch', 'access-key-for-tests'),
    },
  },
});
