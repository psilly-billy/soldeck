import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createDatabase, LOCAL_DATABASE_URL } from '../packages/db/src/index';
import { ADMIN_APPLICATION_NAME, TEST_DATABASE_PREFIX } from './database-guard';

/**
 * Throw-away PostgreSQL databases for tests.
 *
 * Tests never read or write the dev database (`soldeck`, or whatever `DATABASE_URL` names) and never
 * migrate it. Each test creates its own `soldeck_test_<unix seconds>_<hex>` database through an admin
 * connection, uses it, and drops it. `tests/database-guard.ts` (a Vitest setup file) refuses any
 * other connection, so this is enforced rather than a convention.
 */

export { ADMIN_APPLICATION_NAME, TEST_DATABASE_PREFIX };

/** Leftover test databases older than this are dropped by the global setup sweep. */
export const STALE_TEST_DATABASE_AGE_MS = 6 * 60 * 60 * 1000;

const NAME_PATTERN = /^soldeck_test_(\d{10})_[0-9a-f]{32}$/;
const LEGACY_NAME_PATTERN = /^soldeck_test_[0-9a-f]{32}$/;

/** The server the admin connection reaches: `TEST_DATABASE_URL` when set, else the local Compose database. */
export function adminDatabaseUrl(env: Record<string, string | undefined> = process.env): URL {
  return new URL(env.TEST_DATABASE_URL?.trim() || LOCAL_DATABASE_URL);
}

/** A fresh, unique test database name with its creation time built in, so stale ones can be swept safely. */
export function testDatabaseName(now = Date.now()): string {
  return `${TEST_DATABASE_PREFIX}${Math.floor(now / 1000)}_${randomUUID().replaceAll('-', '')}`;
}

/** Creation time (ms) encoded in a test database name, or null for anything that is not one. */
export function testDatabaseCreatedAt(name: string): number | null {
  const match = NAME_PATTERN.exec(name);
  return match ? Number(match[1]) * 1000 : null;
}

/** True for names this helper (or the older harness) creates. Only these are ever dropped. */
export function isTestDatabaseName(name: string): boolean {
  return NAME_PATTERN.test(name) || LEGACY_NAME_PATTERN.test(name);
}

function quoteIdentifier(name: string): string {
  if (!isTestDatabaseName(name)) throw new Error(`Refusing to touch "${name}": not a throw-away test database.`);
  return `"${name}"`;
}

/**
 * The only connection a test may open to the server's main database. Use it for CREATE/DROP DATABASE
 * and `pg_database` lookups; the guard rejects anything else on it.
 */
export function createAdminConnection(url: URL = adminDatabaseUrl(), options: { connectionTimeoutMillis?: number } = {}): Pool {
  return createDatabase(url.href, { max: 1, application_name: ADMIN_APPLICATION_NAME, ...options });
}

export interface TestDatabase {
  name: string;
  /** Connection string for the throw-away database. */
  url: string;
  /** Drops the database (forcing out any connections still open). Safe to call twice. */
  drop(): Promise<void>;
}

/** Creates an empty throw-away database. The caller migrates it if needed and must call `drop()`. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const server = adminDatabaseUrl();
  const admin = createAdminConnection(server);
  const name = testDatabaseName();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdentifier(name)}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const url = new URL(server.href);
  url.pathname = '/' + name;
  let dropped = false;
  return {
    name,
    url: url.href,
    async drop() {
      if (dropped) return;
      dropped = true;
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    },
  };
}

/**
 * Drops leftover test databases from crashed runs: only names this helper creates, only when older
 * than `maxAgeMs`, and never while something is connected (no FORCE). Returns the names dropped.
 */
export async function sweepStaleTestDatabases(admin: Pool, now = Date.now(), maxAgeMs = STALE_TEST_DATABASE_AGE_MS): Promise<string[]> {
  const { rows } = await admin.query<{ datname: string; connections: number }>(
    `SELECT d.datname, (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS connections
       FROM pg_database d WHERE d.datname LIKE 'soldeck\\_test\\_%' ORDER BY d.datname`,
  );
  const dropped: string[] = [];
  for (const { datname, connections } of rows) {
    if (!isTestDatabaseName(datname) || connections > 0) continue;
    let createdAt = testDatabaseCreatedAt(datname);
    if (createdAt === null) {
      // Older harness names carry no timestamp: use the database directory's creation time when the
      // role may read it (superuser, as in the Compose database). Otherwise leave it alone.
      try {
        const stat = await admin.query<{ created: Date }>(
          `SELECT (pg_stat_file('base/' || oid || '/PG_VERSION')).modification AS created FROM pg_database WHERE datname = $1`,
          [datname],
        );
        createdAt = stat.rows[0]?.created?.getTime() ?? null;
      } catch {
        createdAt = null;
      }
    }
    if (createdAt === null || now - createdAt < maxAgeMs) continue;
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(datname)}`);
      dropped.push(datname);
    } catch {
      // Someone connected in the meantime, or the role may not drop it: leave it for next time.
    }
  }
  return dropped;
}
