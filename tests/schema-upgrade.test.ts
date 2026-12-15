import { expect, test } from 'vitest';
import { createDatabase, DEFAULT_ORGANIZATION_ID, migrate, UnsupportedDatabaseError } from '../packages/db/src/index';
import { applications } from '../packages/db/src/applications';
import { installIdentitySummary } from '../packages/db/src/install-identity';
import { createHarness } from './harness';
import { createTestDatabase } from './test-database';
import { readdirSync, readFileSync } from 'node:fs';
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
  expect(DATABASE_SCHEMA_VERSION).toBe(63);
});

test('upgrades an earlier version-29 installation with missing polling metadata', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'schedule-schema-upgrade', displayName: 'Schema upgrade', defaultRegion: 'us-central1',
    });
    await harness.pool.query(`
      DROP TABLE application_deletions;
      DROP INDEX operations_active_external_resource_delete;
      ALTER TABLE operations DROP CONSTRAINT external_resource_delete_parameters_check;
      DROP TABLE account_project_access;
      DROP TABLE soldeck_session;
      ALTER TABLE managed_resources DROP COLUMN deletion_choice;
      DROP TRIGGER structural_changes_install_conflict ON structural_changes;
      DROP TRIGGER environment_teardowns_install_conflict ON environment_teardowns;
      DROP TRIGGER deployments_install_conflict ON deployments;
      DROP TRIGGER operations_install_conflict ON operations;
      DROP TRIGGER database_admin_mutations_install_conflict ON database_admin_mutations;
      DROP TRIGGER resource_ownership_changes_install_conflict ON resource_ownership_changes;
      DROP FUNCTION soldeck_refuse_install_conflict();
      DROP FUNCTION soldeck_environment_install_conflict(uuid, uuid);
      DROP TABLE environment_install_conflicts;
      ALTER TABLE environments DROP COLUMN install_id;
      DROP FUNCTION soldeck_current_install_id();
      DROP TABLE soldeck_install;
      ALTER TABLE operations DROP COLUMN started_by_kind, DROP COLUMN started_by_details;
      ALTER TABLE deployments DROP COLUMN started_by_kind, DROP COLUMN started_by_details;
      DROP INDEX operations_active_state_move;
      DROP INDEX operations_state_move_request;
      ALTER TABLE operations DROP CONSTRAINT state_bucket_move_parameters_check;
      ALTER TABLE cloud_targets
        DROP COLUMN state_bucket, DROP COLUMN state_bucket_source, DROP COLUMN state_bucket_previous,
        DROP COLUMN state_bucket_ensured_at, DROP COLUMN state_bucket_moved_at, DROP COLUMN state_bucket_error;
      ALTER TABLE environment_teardowns
        DROP COLUMN plan_ref, DROP COLUMN plan_digest, DROP COLUMN confirmed_plan_digest, DROP COLUMN recovery_reason,
        DROP CONSTRAINT environment_teardowns_status_check,
        ADD CHECK (status IN ('awaiting_confirmation', 'destroying', 'auditing', 'destroyed', 'failed'));
      DROP INDEX environment_teardown_active_environment;
      CREATE UNIQUE INDEX environment_teardown_active_environment
        ON environment_teardowns (organization_id, environment_id)
        WHERE status IN ('awaiting_confirmation', 'destroying', 'auditing');
      ALTER TABLE cloud_audits DROP COLUMN worker_lease_token, DROP COLUMN worker_lease_expires_at;
      ALTER TABLE environment_teardowns DROP COLUMN worker_lease_token, DROP COLUMN worker_lease_expires_at, DROP COLUMN audit_resources;
      DROP INDEX cloud_targets_project_org_id_idx;
      ALTER TABLE deployment_sources DROP COLUMN last_branch_poll;
      ALTER TABLE github_app_installations DROP COLUMN branch_poll_after;
      DROP TRIGGER drift_teardown_resources ON environment_teardowns;
      DROP TRIGGER drift_operation_execution ON operations;
      DROP TRIGGER drift_deployment_rollout ON deployments;
      DROP TRIGGER drift_structural_apply ON structural_changes;
      ALTER TABLE structural_changes DROP COLUMN drift_apply_started_at;
      ALTER TABLE environment_teardowns DROP COLUMN drift_resource_identities;
      ALTER TABLE operations DROP COLUMN drift_execution_started_at, DROP COLUMN drift_external_identity;
      ALTER TABLE deployments DROP COLUMN drift_rollout_started_at;
      ALTER TABLE operations DROP CONSTRAINT bucket_operation_parameters_check;
      DROP INDEX operations_active_bucket_unique;
      DROP INDEX operations_bucket_request_unique;
      DROP TABLE bucket_discovery_tombstones;
      DROP TABLE job_run_requests;
      ALTER TABLE deployments DROP COLUMN job_rollout;
      DROP TABLE blueprint_launch_resources;
      DROP TABLE blueprint_launches;
      ALTER TABLE structural_changes DROP CONSTRAINT structural_changes_organization_id_environment_id_id_key;
      ALTER TABLE managed_resources DROP CONSTRAINT managed_resources_organization_id_unique;
      DROP TABLE target_capability_checks;
      DROP TABLE iam_mutation_requests;
      DROP TABLE billing_cost_snapshots;
      DROP TABLE billing_export_configs;
      DROP TABLE worker_heartbeats;
      DROP TABLE resource_ownership_changes;
      ALTER TABLE managed_resources DROP COLUMN released_at, DROP COLUMN adoption;
      DROP TABLE drift_review_items;
      DROP TABLE discovery_comparisons;
      DROP TABLE discovery_snapshots;
      DROP TABLE target_discovery_schedules;
      DROP TABLE discovery_runs;
      DROP TABLE project_architectures;
      DELETE FROM soldeck_migrations WHERE version IN (5, 22) OR version >= 30;
    `);
    const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const app = await apps.createApplication({ name: 'legacy-teardown-app' });
    const environment = await apps.createEnvironment(app.id, {
      name: 'legacy-teardown', cloudTargetId: target.id, protectionTier: 'protected',
    });
    const { rows: [legacy] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO environment_teardowns (organization_id, environment_id, status, confirmation_token)
       VALUES ($1, $2, 'awaiting_confirmation', gen_random_uuid()) RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, environment.id],
    );
    await migrate(harness.pool);
    await migrate(harness.pool);
    await expect(harness.pool.query(
      'SELECT status, plan_ref, confirmed_plan_digest, confirmation_token, recovery_reason FROM environment_teardowns WHERE id = $1',
      [legacy.id],
    )).resolves.toMatchObject({ rows: [{
      status: 'recovery_required', plan_ref: null, confirmed_plan_digest: null, confirmation_token: null,
      recovery_reason: expect.stringMatching(/predates saved plans/),
    }] });
    await expect(harness.pool.query('SELECT version FROM soldeck_migrations ORDER BY version')).resolves.toMatchObject({
      rows: Array.from({ length: DATABASE_SCHEMA_VERSION }, (_, index) => ({ version: index + 1 })),
    });
    const { rows } = await harness.pool.query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema='public' AND (table_name='deployment_sources' AND column_name='last_branch_poll'
        OR table_name='github_app_installations' AND column_name='branch_poll_after')`);
    expect(rows).toHaveLength(2);
    await expect(harness.pool.query('SELECT request_digest, receipt FROM resource_ownership_changes')).resolves.toBeDefined();
    await expect(harness.pool.query('SELECT adoption, released_at FROM managed_resources')).resolves.toBeDefined();
    await expect(harness.pool.query('SELECT snapshot FROM project_architectures')).resolves.toBeDefined();
    await expect(harness.pool.query('SELECT requested_at, inventory, architecture FROM discovery_runs')).resolves.toBeDefined();
    await expect(harness.pool.query('SELECT normalization_version, coverage, resources, correlations FROM discovery_snapshots')).resolves.toBeDefined();
    await expect(harness.pool.query(`
      SELECT enabled, interval_minutes, next_run_at FROM target_discovery_schedules WHERE cloud_target_id = $1`, [target.id]))
      .resolves.toMatchObject({ rows: [{ enabled: false, interval_minutes: 1440, next_run_at: null }] });
  } finally { await harness.close(); }
}, 30000);

test('upgrades a real version-44 database built by an older Soldeck (commit 6fd81a9), keeping its data', async () => {
  await withEmptyDatabase(async pool => {
    await pool.query(readFileSync(new URL('./fixtures/schema-v44-6fd81a9.sql', import.meta.url), 'utf8'));
    const count = async (table: string) => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
    const before = { targets: await count('cloud_targets'), apps: await count('applications'), envs: await count('environments'),
      audit: await count('audit_log') };
    expect(before).toMatchObject({ targets: 1, apps: 1, envs: 1 });
    await expect(pool.query('SELECT max(version) AS v FROM soldeck_migrations')).resolves.toMatchObject({ rows: [{ v: 44 }] });

    await migrate(pool);
    await migrate(pool);

    await expect(pool.query('SELECT version FROM soldeck_migrations ORDER BY version')).resolves.toMatchObject({
      rows: Array.from({ length: DATABASE_SCHEMA_VERSION }, (_, index) => ({ version: index + 1 })),
    });
    expect({ targets: await count('cloud_targets'), apps: await count('applications'), envs: await count('environments'),
      audit: await count('audit_log') }).toEqual(before);
    // The environment belongs to this install (not a copied database), so nothing is locked after the upgrade.
    const summary = await installIdentitySummary(pool, DEFAULT_ORGANIZATION_ID);
    expect(summary.conflicts).toEqual([]);
    expect(summary.askTakeOver).toBe(false);
    await expect(pool.query('SELECT deletion_choice FROM managed_resources')).resolves.toBeDefined();
    const apps = await applications(pool, DEFAULT_ORGANIZATION_ID).listApplications();
    expect(apps.map(app => app.name)).toEqual(['upgrade-app']);
  });
}, 60000);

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
      'Update this copy of Soldeck (git pull, then pnpm install), or restore the backup you took before upgrading ' +
      'and run the version that made it. See docs/upgrading.md.');
    await expect(harness.pool.query('SELECT count(*)::int AS n FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ n: DATABASE_SCHEMA_VERSION + 1 }] });
  } finally { await harness.close(); }
}, 30000);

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
}, 30000);

test('an empty database is set up from scratch', async () => {
  await withEmptyDatabase(async pool => {
    await migrate(pool);
    await expect(pool.query('SELECT max(version) AS v FROM soldeck_migrations')).resolves
      .toMatchObject({ rows: [{ v: DATABASE_SCHEMA_VERSION }] });
  });
}, 60000);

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
}, 60000);
