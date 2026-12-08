import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import { createAdminConnection, ensureTemplateDatabase, sweepStaleTestDatabases } from './test-database';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Name of the migrated template database tests copy, or null when no PostgreSQL was reachable. */
    soldeckTemplateDatabase: string | null;
  }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Vitest global setup. Drops `soldeck_test_*` databases left behind by crashed runs (older than six
 * hours, nobody connected), and makes sure the migrated template database exists that
 * `createHarness()` copies (see tests/test-database.ts). Never touches any other database. If
 * PostgreSQL is not running (for example a UI-only test run), it does nothing; a migration that
 * fails stops the run here.
 */
export default async function setup(project: TestProject) {
  const admin = createAdminConnection(undefined, { connectionTimeoutMillis: 2000 });
  let template: string | null = null;
  try {
    let reachable = true;
    try {
      const dropped = await sweepStaleTestDatabases(admin);
      if (dropped.length) console.info(`Dropped ${dropped.length} leftover test database(s) from earlier runs.`);
    } catch {
      // No database server reachable: nothing to sweep, nothing to copy.
      reachable = false;
    }
    if (reachable) template = await ensureTemplateDatabase(admin, root);
  } finally {
    await admin.end().catch(() => {});
  }
  project.provide('soldeckTemplateDatabase', template);
}
