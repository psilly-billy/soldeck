import { expect, test } from 'vitest';
import type { Pool } from 'pg';
import {
  createAgentProposal, createDatabase, DEFAULT_ORGANIZATION_ID, ensureInstallIdentity,
  listWaitingAgentProposals, markAgentProposalUsed, migrate, UnsupportedDatabaseError,
} from '../packages/db/src/index';
import { foundationMigration } from '../packages/db/src/migration';
import { createHarness } from './harness';
import { createTestDatabase } from './test-database';
import { readdirSync } from 'node:fs';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';

const migrationModules = import.meta.glob<Record<string, unknown>>('../packages/db/src/migrations/*.ts');

/** Brings an empty database up to a given numbered schema version (e.g. 64, the first public release). */
async function migrateUpToVersion(pool: Pool, maxVersion: number): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532001)');
    await client.query('CREATE TABLE IF NOT EXISTS soldeck_migrations (version integer PRIMARY KEY)');
    await client.query(foundationMigration);
    await client.query('INSERT INTO soldeck_migrations (version) VALUES (1)');
    await client.query('INSERT INTO organizations (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [DEFAULT_ORGANIZATION_ID, 'Default Organization']);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const steps = Object.entries(migrationModules)
    .map(([file, load]) => ({ version: Number(/\/(\d+)-[^/]+\.ts$/.exec(file)?.[1] ?? 0), file, load }))
    .filter(step => step.version > 1 && step.version <= maxVersion)
    .sort((a, b) => a.version - b.version);

  for (const step of steps) {
    const mod = await step.load();
    const migrators = Object.entries(mod).filter(([name, value]) => name.startsWith('migrate') && typeof value === 'function');
    expect(migrators, step.file).toHaveLength(1);
    const run = migrators[0]![1] as (p: Pool) => Promise<void>;
    await run(pool);
  }
  await ensureInstallIdentity(pool);
}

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
  expect(DATABASE_SCHEMA_VERSION).toBe(67);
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

test('upgrades a version-64 database cleanly, preserving existing rows and enabling agent proposals', async () => {
  await withEmptyDatabase(async pool => {
    await migrateUpToVersion(pool, 64);

    await expect(pool.query('SELECT max(version)::int AS v FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ v: 64 }] });
    await expect(pool.query(`SELECT to_regclass('public.agent_proposals')::text AS tbl`)).resolves
      .toMatchObject({ rows: [{ tbl: null }] });

    // Seed representative version-64 rows before upgrading.
    const { rows: [installBefore] } = await pool.query<{ install_id: string }>('SELECT install_id::text FROM soldeck_install WHERE singleton');
    await pool.query('INSERT INTO soldeck_install_settings (singleton, cost_confirmation_usd) VALUES (true, 250)');
    const { rows: [target] } = await pool.query<{ id: string }>(
      `INSERT INTO cloud_targets (organization_id, project_id, display_name, default_region, status)
       VALUES ($1, 'v64-upgrade-demo', 'Upgrade Demo', 'europe-west1', 'healthy') RETURNING id::text`,
      [DEFAULT_ORGANIZATION_ID],
    );
    const { rows: [app] } = await pool.query<{ id: string }>(
      `INSERT INTO applications (organization_id, name) VALUES ($1, 'v64-app') RETURNING id::text`,
      [DEFAULT_ORGANIZATION_ID],
    );
    const { rows: [env] } = await pool.query<{ id: string }>(
      `INSERT INTO environments (organization_id, application_id, cloud_target_id, name, protection_tier)
       VALUES ($1, $2, $3, 'default', 'standard') RETURNING id::text`,
      [DEFAULT_ORGANIZATION_ID, app!.id, target!.id],
    );
    const { rows: [service] } = await pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
       VALUES ($1, $2, 'service', 'api', 'cloud_run', '{"name":"api","port":8080}'::jsonb, 'healthy') RETURNING id::text`,
      [DEFAULT_ORGANIZATION_ID, env!.id],
    );
    const { rows: [change] } = await pool.query<{ id: string }>(
      `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
       VALUES ($1, $2, $3, 'plan_apply', 'succeeded') RETURNING id::text`,
      [DEFAULT_ORGANIZATION_ID, env!.id, service!.id],
    );

    // Upgrade from version 64 to the current schema version.
    await migrate(pool);

    await expect(pool.query('SELECT max(version)::int AS v FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ v: DATABASE_SCHEMA_VERSION }] });
    await expect(pool.query(`SELECT to_regclass('public.agent_proposals')::text AS tbl`)).resolves
      .toMatchObject({ rows: [{ tbl: 'agent_proposals' }] });

    // Pre-existing version-64 rows stay intact.
    await expect(pool.query('SELECT install_id::text FROM soldeck_install WHERE singleton')).resolves
      .toMatchObject({ rows: [{ install_id: installBefore!.install_id }] });
    await expect(pool.query('SELECT cost_confirmation_usd FROM soldeck_install_settings WHERE singleton')).resolves
      .toMatchObject({ rows: [{ cost_confirmation_usd: 250 }] });
    await expect(pool.query('SELECT project_id, display_name FROM cloud_targets WHERE organization_id = $1 AND id = $2',
      [DEFAULT_ORGANIZATION_ID, target!.id])).resolves
      .toMatchObject({ rows: [{ project_id: 'v64-upgrade-demo', display_name: 'Upgrade Demo' }] });
    await expect(pool.query('SELECT name, spec FROM managed_resources WHERE organization_id = $1 AND id = $2',
      [DEFAULT_ORGANIZATION_ID, service!.id])).resolves
      .toMatchObject({ rows: [{ name: 'api', spec: { name: 'api', port: 8080 } }] });

    // The new agent_proposals table works against the upgraded version-64 environment and change.
    const proposal = await createAgentProposal(pool, {
      agentKeyId: 'key-v64',
      agentName: 'Claude Code',
      cloudTargetId: target!.id,
      environmentId: env!.id,
      serviceName: 'api',
      settings: { name: 'api', port: 8080, cpuPreset: '2' },
      note: 'Raise CPU for peak traffic',
    });
    expect(proposal.status).toBe('waiting');
    expect(await listWaitingAgentProposals(pool, { environmentId: env!.id })).toEqual([proposal]);

    const used = await markAgentProposalUsed(pool, { id: proposal.id, changeId: change!.id });
    expect(used).toMatchObject({ id: proposal.id, kind: 'service', status: 'used', changeId: change!.id, deploymentId: null, apiCorrelationId: null });

    // The other kinds of proposal: one about the project alone has no environment, and only that one.
    const api = await createAgentProposal(pool, {
      agentKeyId: 'key-v64', agentName: 'Claude Code', cloudTargetId: target!.id, kind: 'api', serviceName: 'sqladmin.googleapis.com', settings: { version: 1 },
    });
    expect(api).toMatchObject({ kind: 'api', environmentId: null, status: 'waiting' });
    await expect(pool.query(`UPDATE agent_proposals SET environment_id = $2 WHERE id = $1`, [api.id, env!.id])).rejects
      .toMatchObject({ constraint: 'agent_proposals_environment_kind_check' });
    await expect(pool.query(`UPDATE agent_proposals SET kind = 'rollback' WHERE id = $1`, [proposal.id])).rejects
      .toMatchObject({ constraint: 'agent_proposals_kind_check' });
    await expect(pool.query(`UPDATE agent_proposals SET api_correlation_id = gen_random_uuid() WHERE id = $1`, [api.id])).rejects
      .toMatchObject({ constraint: 'agent_proposals_became_check' });

    // Running migrate again on the upgraded database is a no-op.
    const { rows: [beforeRepeat] } = await pool.query<{ steps: number }>('SELECT count(*)::int AS steps FROM soldeck_migrations');
    await migrate(pool);
    await expect(pool.query('SELECT count(*)::int AS steps FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ steps: beforeRepeat!.steps }] });
  });
});
