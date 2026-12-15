/**
 * How long a database test waits, in one place.
 *
 * A database test often waits for something it started in the background: a worker job picked up by
 * pg-boss, a row a listener writes, a status that settles. On a fast computer that takes a few hundred
 * milliseconds; on a slow runner (the Windows CI machine) it has taken more than 5 seconds. A wait
 * (`vi.waitFor`, `expect.poll`) returns as soon as its check passes, so a generous limit costs nothing
 * when things go well and only stops a slow runner from failing a test that would pass.
 *
 * Rules for database test files, kept by tests/wait-time.test.ts:
 * - every `vi.waitFor` / `expect.poll` / `vi.waitUntil` passes `timeout: WAIT_TIME_MS` (or a longer
 *   literal), never a short literal and never the 1-second default;
 * - a test or hook that waits has a time limit longer than its waits: the database group's default
 *   (`DATABASE_TEST_TIME_MS`, set in vitest.config.ts), or an explicit limit above `WAIT_TIME_MS`.
 */

/** The longest a database test waits for one thing to happen. */
export const WAIT_TIME_MS = 30_000;

/** Each database test and hook: a full wait, plus copying the template database and starting pg-boss. */
export const DATABASE_TEST_TIME_MS = 90_000;
