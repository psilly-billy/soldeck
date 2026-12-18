import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { createDatabase, LOCAL_DATABASE_URL, migrate, startQueue } from '../packages/db/src/index';
import { ensureInstallIdentity } from '../packages/db/src/install-identity';
import { ADMIN_APPLICATION_NAME, TEST_DATABASE_PREFIX, undroppedTestDatabases } from './database-guard';

/**
 * Throw-away PostgreSQL databases for tests.
 *
 * Tests never read or write the dev database (`soldeck`, or whatever `DATABASE_URL` names) and never
 * migrate it. Each test creates its own `soldeck_test_<unix seconds>_<hex>` database through an admin
 * connection, uses it, and drops it. `tests/database-guard.ts` (a Vitest setup file) refuses any
 * other connection, so this is enforced rather than a convention.
 *
 * Migrating an empty database takes a second or two, and hundreds of tests need one. So the global
 * setup migrates ONE database per run of the suite (`soldeck_test_template_<hash of the schema code>`)
 * and `createTestDatabase({ template })` copies it, which takes a tenth of the time. The template is
 * rebuilt whenever anything under packages/db/src or the lockfile changes. Tests that check the
 * migrations themselves (tests/schema-upgrade.test.ts) still migrate for real.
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

const TEMPLATE_NAME_PATTERN = /^soldeck_test_template_[0-9a-f]{16}$/;

/** True for the migrated template databases the global setup keeps between runs. */
export function isTemplateDatabaseName(name: string): boolean {
  return TEMPLATE_NAME_PATTERN.test(name);
}

function quoteTemplate(name: string): string {
  if (!isTemplateDatabaseName(name)) throw new Error(`Refusing to copy "${name}": not a test template database.`);
  return `"${name}"`;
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

/**
 * A database copied from the migrated template carries the template's install id and fingerprint,
 * which Soldeck would rightly treat as a copied database. Give it the identity a freshly migrated
 * database has: a new install id and instance id, then the same last step `migrate()` ends with.
 */
export async function resetCopiedTemplateIdentity(pool: Pool): Promise<void> {
  await pool.query(`UPDATE soldeck_install SET install_id = gen_random_uuid(), db_fingerprint = NULL,
    created_at = clock_timestamp(), updated_at = clock_timestamp() WHERE singleton`);
  await pool.query(`UPDATE soldeck_install_instance SET instance_id = gen_random_uuid(), db_fingerprint = NULL,
    others_stopped_at = NULL, updated_at = clock_timestamp() WHERE singleton`);
  await ensureInstallIdentity(pool);
}

/**
 * Creates a throw-away database; the caller must call `drop()`. Without `template` it is empty and the
 * caller migrates it if needed. With `template` (the name the global setup provides) it is a copy of
 * the migrated template; `migrated` says whether the copy worked. When it did not (the template is
 * gone, or something is connected to it), the database is empty and the caller migrates it.
 */
export async function createTestDatabase(
  options: { template?: string | null; resetIdentity?: boolean } = {},
): Promise<TestDatabase & { migrated: boolean }> {
  const server = adminDatabaseUrl();
  const admin = createAdminConnection(server);
  const name = testDatabaseName();
  let migrated = false;
  try {
    if (options.template) {
      try {
        await admin.query(`CREATE DATABASE ${quoteIdentifier(name)} TEMPLATE ${quoteTemplate(options.template)}`);
        migrated = true;
      } catch {
        // Fall through to an empty database.
      }
    }
    if (!migrated) await admin.query(`CREATE DATABASE ${quoteIdentifier(name)}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const url = new URL(server.href);
  url.pathname = '/' + name;
  let dropping: Promise<void> | undefined;
  // Until it is dropped, the database is on this test file's list: the guard drops whatever is still
  // on it when the file ends and fails the file (tests/database-guard.ts), so none is ever left behind.
  const undropped = undroppedTestDatabases();
  const drop = () => dropping ??= (async () => {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`);
      undropped.delete(name);
    } finally {
      await admin.end().catch(() => {});
    }
  })();
  undropped.set(name, () => dropAgain(server, name));
  if (migrated && options.resetIdentity !== false) {
    const pool = createDatabase(url.href, { max: 1 });
    try {
      await resetCopiedTemplateIdentity(pool);
    } catch (error) {
      await pool.end().catch(() => {});
      await drop().catch(() => {});
      throw error;
    }
    await pool.end();
  }
  return { name, url: url.href, migrated, drop };
}

/** Drops a test database on a connection of its own: for the guard, when the database's own `drop()` was never called or failed. */
async function dropAgain(server: URL, name: string): Promise<void> {
  const admin = createAdminConnection(server);
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`);
  } finally {
    await admin.end().catch(() => {});
  }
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
    // Older harness names carry no timestamp: use the database directory's creation time when the role may
    // read it. Otherwise leave it alone.
    if (createdAt === null) createdAt = await databaseCreatedAt(admin, datname);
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

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : [full];
  }).sort();
}

/** Name of the template for the schema code in this checkout: it changes when a migration or the queue setup does. */
export function templateDatabaseName(root: string): string {
  const hash = createHash('sha256');
  for (const file of sourceFiles(path.join(root, 'packages', 'db', 'src'))) hash.update(fs.readFileSync(file));
  hash.update(fs.readFileSync(path.join(root, 'pnpm-lock.yaml')));
  return `soldeck_test_template_${hash.digest('hex').slice(0, 16)}`;
}

/**
 * Makes sure the migrated template database for this checkout exists and returns its name, or null
 * when another run is building it right now (the caller then migrates its own databases). The
 * template holds the migrations plus the job queues. One that a killed run left half built is
 * dropped and built again. Templates of other schema versions that nobody is connected to are
 * dropped. A failing migration fails here, loudly.
 */
export async function ensureTemplateDatabase(admin: Pool, root: string, now = Date.now()): Promise<string | null> {
  const template = templateDatabaseName(root);
  const existing = await admin.query<{ datname: string; connections: number }>(
    `SELECT d.datname, (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS connections
       FROM pg_database d WHERE d.datname LIKE 'soldeck%test%template%'`,
  );
  const others = await Promise.all(existing.rows.filter(row => row.datname !== template && isTemplateDatabaseName(row.datname))
    .map(async row => ({ ...row, createdAt: await databaseCreatedAt(admin, row.datname) })));
  for (const datname of oldTemplatesToDrop(others, now)) {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteTemplate(datname)}`).catch(() => {});
  }
  const url = new URL(adminDatabaseUrl().href);
  url.pathname = '/' + template;
  const current = existing.rows.find(row => row.datname === template);
  if (current) {
    if (current.connections > 0) return null;
    if (await templateIsComplete(url.href)) return template;
    await admin.query(`DROP DATABASE IF EXISTS ${quoteTemplate(template)}`);
  }
  try {
    await admin.query(`CREATE DATABASE ${quoteTemplate(template)}`);
  } catch (error) {
    // Another run started building the same template in the meantime.
    if ((error as { code?: string }).code === '42P04') return null;
    throw error;
  }
  const pool = createDatabase(url.href, { max: 2 });
  try {
    await migrate(pool);
    const boss = await startQueue(url.href, 2);
    await boss.stop({ close: true });
    await pool.query('CREATE TABLE soldeck_test_template_complete ()');
  } finally {
    await pool.end();
  }
  return template;
}

/**
 * The other templates the global setup may drop: built for other schema code, nobody connected, and made
 * longer ago than a run of the suite lasts (`STALE_TEST_DATABASE_AGE_MS`). Another run that is still going,
 * started before the schema code here changed, copies its own template between tests: nobody is connected to it
 * at that moment, so "nobody connected" alone would take it away under that run. A template whose age cannot be
 * read is left alone.
 */
export function oldTemplatesToDrop(templates: Array<{ datname: string; connections: number; createdAt: number | null }>, now: number,
  maxAgeMs = STALE_TEST_DATABASE_AGE_MS): string[] {
  return templates.filter(row => isTemplateDatabaseName(row.datname) && row.connections === 0 && row.createdAt !== null && now - row.createdAt >= maxAgeMs)
    .map(row => row.datname);
}

/** When a database was made: its directory's PG_VERSION file, when the role may read it (superuser, as in the Compose database). */
async function databaseCreatedAt(admin: Pool, datname: string): Promise<number | null> {
  try {
    const stat = await admin.query<{ created: Date }>(
      `SELECT (pg_stat_file('base/' || oid || '/PG_VERSION')).modification AS created FROM pg_database WHERE datname = $1`,
      [datname],
    );
    return stat.rows[0]?.created?.getTime() ?? null;
  } catch {
    return null;
  }
}

/** The last step of building a template leaves a marker table; a template without it was interrupted. */
async function templateIsComplete(url: string): Promise<boolean> {
  const pool = createDatabase(url, { max: 1 });
  try {
    const { rows } = await pool.query<{ found: string | null }>(`SELECT to_regclass('public.soldeck_test_template_complete')::text AS found`);
    return rows[0]?.found != null;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}
