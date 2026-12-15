import { afterEach, describe, expect, test } from 'vitest';
import { createDatabase, databaseUrlFromEnv, migrate } from '../packages/db/src/index';
import { adminQueryProblem, dropUndroppedTestDatabases, testConnectionProblem, undroppedTestDatabases } from './database-guard';
import {
  ADMIN_APPLICATION_NAME, adminDatabaseUrl, createAdminConnection, createTestDatabase, isTestDatabaseName,
  oldTemplatesToDrop, sweepStaleTestDatabases, testDatabaseCreatedAt, testDatabaseName,
} from './test-database';

const REFUSED = /Refusing to connect to database "[^"]*" from a test\. Tests must use a throw-away database: call createHarness\(\)/;

describe('test database guard rules', () => {
  test('refuses the dev database names and allows throw-away test databases', () => {
    expect(testConnectionProblem({ database: 'soldeck' })).toMatch(REFUSED);
    expect(testConnectionProblem({ database: new URL(databaseUrlFromEnv()).pathname.slice(1) })).toMatch(REFUSED);
    expect(testConnectionProblem({ database: 'postgres', applicationName: 'soldeck-web' })).toMatch(REFUSED);
    expect(testConnectionProblem({ database: testDatabaseName() })).toBeNull();
    expect(testConnectionProblem({ database: 'soldeck', applicationName: ADMIN_APPLICATION_NAME })).toBeNull();
  });

  test('the admin connection may only create, drop or list databases', () => {
    expect(adminQueryProblem('CREATE DATABASE "soldeck_test_1"')).toBeNull();
    expect(adminQueryProblem('DROP DATABASE IF EXISTS "soldeck_test_1" WITH (FORCE)')).toBeNull();
    expect(adminQueryProblem('SELECT 1 FROM pg_database WHERE datname = $1')).toBeNull();
    for (const statement of ['SELECT count(*) FROM cloud_targets', "INSERT INTO organizations VALUES ('x', 'y')",
      'CREATE TABLE soldeck_migrations (version integer)', 'SELECT pg_advisory_xact_lock(1)', 'BEGIN']) {
      expect(adminQueryProblem(statement)).toMatch(/may only create, drop or list databases/);
    }
  });

  test('names carry their creation time and only test names count as test databases', () => {
    const name = testDatabaseName(Date.UTC(2026, 0, 1));
    expect(name).toMatch(/^soldeck_test_\d{10}_[0-9a-f]{32}$/);
    expect(name.length).toBeLessThanOrEqual(63);
    expect(testDatabaseCreatedAt(name)).toBe(Date.UTC(2026, 0, 1));
    expect(isTestDatabaseName('soldeck_test_' + 'a'.repeat(32))).toBe(true);
    expect(isTestDatabaseName('soldeck')).toBe(false);
    expect(isTestDatabaseName('soldeck_test_x; DROP DATABASE soldeck')).toBe(false);
  });
});

describe('test database guard against a real server (PostgreSQL)', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  test('a pool on the dev database is refused before it connects, so migrate() cannot run there', async () => {
    const pool = createDatabase(databaseUrlFromEnv());
    cleanups.push(() => pool.end());
    await expect(pool.query('SELECT 1')).rejects.toThrow(REFUSED);
    await expect(migrate(pool)).rejects.toThrow(REFUSED);

    const server = createDatabase(adminDatabaseUrl().href);
    cleanups.push(() => server.end());
    await expect(server.query('SELECT 1')).rejects.toThrow(REFUSED);
  });

  test('the admin connection cannot read or change rows in the main database', async () => {
    const admin = createAdminConnection();
    cleanups.push(() => admin.end());
    await expect(admin.query('SELECT count(*) FROM cloud_targets')).rejects.toThrow(/may only create, drop or list databases/);
    await expect(admin.query("SELECT 1 FROM pg_database WHERE datname = 'postgres'")).resolves.toMatchObject({ rowCount: 1 });
  });

  test('a throw-away soldeck_test_* database is allowed and gone after drop()', async () => {
    const database = await createTestDatabase();
    const pool = createDatabase(database.url);
    try {
      await expect(pool.query('SELECT current_database() AS name')).resolves.toMatchObject({ rows: [{ name: database.name }] });
    } finally {
      await pool.end();
      await database.drop();
    }
    const admin = createAdminConnection();
    cleanups.push(() => admin.end());
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database.name])).rowCount).toBe(0);
  });

  test('a database a test file did not drop is dropped when the file ends, and named', async () => {
    const forgotten = await createTestDatabase();
    const dropped = await createTestDatabase();
    await dropped.drop();
    expect([...undroppedTestDatabases().keys()]).toEqual([forgotten.name]);
    const admin = createAdminConnection();
    cleanups.push(() => admin.end());
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [forgotten.name])).rowCount).toBe(1);
    // What tests/test-database-cleanup.ts does after the file's own afterAll hooks, before it fails the file.
    await expect(dropUndroppedTestDatabases()).resolves.toEqual({ names: [forgotten.name], problems: [] });
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [forgotten.name])).rowCount).toBe(0);
    expect(undroppedTestDatabases().size).toBe(0);
    await forgotten.drop();
  });

  test('the sweep drops stale test databases and keeps fresh ones', async () => {
    const admin = createAdminConnection();
    cleanups.push(() => admin.end());
    const now = Date.now();
    const stale = testDatabaseName(now - 7 * 60 * 60 * 1000);
    const fresh = testDatabaseName(now - 60 * 1000);
    await admin.query(`CREATE DATABASE "${stale}"`);
    await admin.query(`CREATE DATABASE "${fresh}"`);
    cleanups.push(() => admin.query(`DROP DATABASE IF EXISTS "${stale}"`));
    cleanups.push(() => admin.query(`DROP DATABASE IF EXISTS "${fresh}"`));

    const dropped = await sweepStaleTestDatabases(admin, now);
    expect(dropped).toContain(stale);
    expect(dropped).not.toContain(fresh);
    const { rows } = await admin.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE datname = ANY($1::text[])', [[stale, fresh]],
    );
    expect(rows.map(row => row.datname)).toEqual([fresh]);
  });
});

describe('the global setup never takes away what another run that is still going uses', () => {
  const HOUR = 60 * 60 * 1000;
  const name = (hex: string) => `soldeck_test_template_${hex.padEnd(16, '0')}`;

  test('another template is dropped only when nobody is connected and it was made longer ago than a run lasts', () => {
    const now = Date.now();
    expect(oldTemplatesToDrop([
      // Made a minute ago by a run that started before the schema code here changed: it copies it between tests.
      { datname: name('a1'), connections: 0, createdAt: now - 60 * 1000 },
      { datname: name('b2'), connections: 0, createdAt: now - 7 * HOUR },
      { datname: name('c3'), connections: 1, createdAt: now - 7 * HOUR },
      { datname: name('d4'), connections: 0, createdAt: null },
      { datname: 'soldeck', connections: 0, createdAt: now - 7 * HOUR },
    ], now)).toEqual([name('b2')]);
  });
});
