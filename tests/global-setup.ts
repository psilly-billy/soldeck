import { createAdminConnection, sweepStaleTestDatabases } from './test-database';

/**
 * Vitest global setup: drops `soldeck_test_*` databases left behind by crashed runs (older than six
 * hours, nobody connected). Never touches any other database. Best effort: if PostgreSQL is not
 * running (for example a UI-only test run), it does nothing.
 */
export default async function setup() {
  const admin = createAdminConnection(undefined, { connectionTimeoutMillis: 2000 });
  try {
    const dropped = await sweepStaleTestDatabases(admin);
    if (dropped.length) console.info(`Dropped ${dropped.length} leftover test database(s) from earlier runs.`);
  } catch {
    // No database server reachable: nothing to sweep.
  } finally {
    await admin.end().catch(() => {});
  }
}
