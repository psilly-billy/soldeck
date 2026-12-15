import { afterAll } from 'vitest';
import { dropUndroppedTestDatabases } from './database-guard';

/**
 * Vitest setup file (vitest.config.ts): when a test file ends, every throw-away database it made
 * must be gone. One that is still there (a test that forgot `drop()`, a set-up that failed between
 * making the database and handing it over, a `drop()` that failed) is dropped here, so nothing is
 * left behind on the server, and the file fails with the names, so the test is fixed. This runs
 * after the file's own `afterAll` hooks: Vitest runs "after" hooks in the reverse order they were
 * added, and a setup file adds its hooks first.
 *
 * A test process that is killed runs no hook at all; the global setup's sweep drops what such a run
 * left (tests/test-database.ts, `sweepStaleTestDatabases`).
 */
afterAll(async () => {
  const { names, problems } = await dropUndroppedTestDatabases();
  if (!names.length) return;
  throw new Error(`This test file left ${names.length} throw-away database(s) behind: ${names.join(', ')}. `
    + `They were dropped now${problems.length ? `, except ${problems.join('; ')}` : ''}. `
    + 'Drop every database a test makes (`drop()`, or `close()`/`stop()` of the harness that made it) in a `finally` or an `afterAll`.');
}, 60_000);
