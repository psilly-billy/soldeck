// The browser smoke test (`pnpm test:browser`): Soldeck in the fake cloud mode, driven in Chromium.
// Not part of `pnpm test` (vitest.config.ts leaves tests/browser out). Settings and the port and
// database it refuses are in settings.ts; CONTRIBUTING.md ("Browser smoke test") says how to run it.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { browserSmokeSettings, ROOT_DIR } from './settings';

const settings = browserSmokeSettings();
// Names this run, so the global teardown stops only the Soldeck this run started (serve.ts, teardown.ts).
process.env.SOLDECK_BROWSER_RUN ??= randomUUID();
const ci = Boolean(process.env.CI);

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  // Kept out of git (.local/ is ignored): traces and screenshots of a failed run.
  outputDir: path.join(ROOT_DIR, '.local', 'browser-smoke'),
  forbidOnly: ci,
  retries: 0,
  workers: 1,
  // The development server compiles each page on its first visit, which takes a while.
  timeout: settings.server === 'dev' ? 6 * 60_000 : 3 * 60_000,
  expect: { timeout: settings.server === 'dev' ? 60_000 : 20_000 },
  reporter: ci ? [['list'], ['github']] : [['list']],
  globalTeardown: './teardown.ts',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: settings.baseUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium' }],
  webServer: {
    command: 'node --import tsx tests/browser/serve.ts',
    cwd: ROOT_DIR,
    // Answers 401 until a request carries the access key: that is enough to know the server is up.
    url: `${settings.baseUrl}/api/health`,
    // Never test whatever else already listens on the port: Playwright stops with an error instead.
    reuseExistingServer: false,
    timeout: 3 * 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
