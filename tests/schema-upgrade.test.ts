import { expect, test } from 'vitest';
import { createDatabase, migrate, UnsupportedDatabaseError } from '../packages/db/src/index';
import { createHarness } from './harness';
import { createTestDatabase } from './test-database';
import { readdirSync } from 'node:fs';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';

/** An empty throw-away database with a pool on it; `fn` gets the pool. */
async function withEmptyDatabase(fn: (pool: ReturnType<typeof createDatabase>) => Promise<void>) {
  const database = await createTestDatabase();
  const pool = createDatabase(database.url);
  pool.options.max = 2;
  try {
    await fn(pool);
  } finally {
    await pool.end();
    await database.drop();
  }
}

test('the runtime schema version tracks the newest numbered migration', () => {
  const versions = readdirSync(new URL('../packages/db/src/migrations/', import.meta.url))
    .map(name => Number(/^(\d+)-.*\.ts$/.exec(name)?.[1] ?? 0));
  expect(DATABASE_SCHEMA_VERSION).toBe(Math.max(...versions));
  expect(DATABASE_SCHEMA_VERSION).toBe(64);
});

test('refuses a database from a newer Soldeck, plainly and without changing it', async () => {
  const harness = await createHarness();
  try {
    await harness.pool.query('INSERT INTO soldeck_migrations (version) VALUES ($1)', [DATABASE_SCHEMA_VERSION + 1]);
    const error = await migrate(harness.pool).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnsupportedDatabaseError);
    expect(error).toMatchObject({ kind: 'newer', databaseVersion: DATABASE_SCHEMA_VERSION + 1, code: 'unsupported_database' });
    expect((error as Error).message).toBe(
      `This database was last used by a newer version of Soldeck (database schema version ${DATABASE_SCHEMA_VERSION + 1}; ` +
      `this version of Soldeck knows versions up to ${DATABASE_SCHEMA_VERSION}). An older Soldeck cannot run on a newer database. ` +
      'Update this copy of Soldeck to the latest release (docs/upgrading.md), or restore the backup you took before upgrading ' +
      'and run the version that made it. See docs/upgrading.md.');
    await expect(harness.pool.query('SELECT count(*)::int AS n FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ n: DATABASE_SCHEMA_VERSION + 1 }] });
  } finally { await harness.close(); }
});

test('refuses a non-empty database that Soldeck never set up, and adds nothing to it', async () => {
  await withEmptyDatabase(async pool => {
    await pool.query('CREATE TABLE customers (id integer PRIMARY KEY, name text)');
    const error = await migrate(pool).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnsupportedDatabaseError);
    expect(error).toMatchObject({ kind: 'foreign', databaseVersion: null });
    expect((error as Error).message).toMatch(/^This database already has 1 table but was never set up by Soldeck/);
    const { rows } = await pool.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
    expect(rows.map(row => row.tablename)).toEqual(['customers']);
  });
});

test('an empty database is set up from scratch', async () => {
  await withEmptyDatabase(async pool => {
    await migrate(pool);
    await expect(pool.query('SELECT max(version) AS v FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ v: DATABASE_SCHEMA_VERSION }] });
  });
});

test('the web app and the worker may start together: two migrations of one empty database apply each step once', async () => {
  await withEmptyDatabase(async pool => {
    pool.options.max = 4;
    await Promise.all([migrate(pool), migrate(pool)]);
    const { rows: [ledger] } = await pool.query<{ newest: number; steps: number; distinct_steps: number }>(
      'SELECT max(version) AS newest, count(*)::int AS steps, count(DISTINCT version)::int AS distinct_steps FROM soldeck_migrations',
    );
    expect(ledger.newest).toBe(DATABASE_SCHEMA_VERSION);
    expect(ledger.steps).toBe(ledger.distinct_steps);
    await expect(pool.query('SELECT count(*)::int AS installs FROM soldeck_install')).resolves
      .toMatchObject({ rows: [{ installs: 1 }] });
    // And a third start changes nothing.
    await migrate(pool);
    await expect(pool.query('SELECT count(*)::int AS steps FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ steps: ledger.steps }] });
  });
});
