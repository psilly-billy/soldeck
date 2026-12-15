import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

/**
 * Vitest setup file: each test file gets its own OpenTofu provider cache and its own folder of lock
 * records, instead of the checkout's `.local/opentofu-providers` and `.local/tofu-lock-holders`.
 *
 * Test files run side by side in separate processes. With one shared cache, a test that runs `init`
 * through the real executor (with a stand-in for the program) waited for the cache lock that a test
 * of another file held, and timed out; and tests wrote into the developer's own cache. A test that
 * checks the default folder clears the variable itself.
 */
const folder = mkdtempSync(join(tmpdir(), 'soldeck-test-local-'));
process.env.SOLDECK_PROVIDER_CACHE_DIR = join(folder, 'opentofu-providers');
process.env.SOLDECK_LOCK_HOLDER_DIR = join(folder, 'tofu-lock-holders');

afterAll(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
