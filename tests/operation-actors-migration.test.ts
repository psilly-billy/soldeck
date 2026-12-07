import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { DATABASE_SCHEMA_VERSION, DEFAULT_ORGANIZATION_ID, migrate } from '../packages/db/src';
import { applications } from '../packages/db/src/applications';
import { migrateOperationActors } from '../packages/db/src/migrations/046-operation-actors';
import { createHarness } from './harness';

test('migration 046 adds who started each record and fills it in only where the data says who', async () => {
  const { pool, targets, close } = await createHarness();
  try {
    expect(DATABASE_SCHEMA_VERSION).toBe(54);
    expect((await pool.query('SELECT version FROM soldeck_migrations WHERE version = 46')).rowCount).toBe(1);
    // Rewind to a version-45 database with rows written before the columns existed.
    await pool.query(`
      ALTER TABLE operations DROP COLUMN started_by_kind, DROP COLUMN started_by_details;
      ALTER TABLE deployments DROP COLUMN started_by_kind, DROP COLUMN started_by_details;
      DELETE FROM soldeck_migrations WHERE version = 46;`);
    const target = await targets.register({ projectId: 'actor-migration', displayName: 'Actors', defaultRegion: 'us-central1' });
    const apps = applications(pool, DEFAULT_ORGANIZATION_ID);
    const env = await apps.createEnvironment((await apps.createApplication({ name: 'actors' })).id,
      { name: 'dev', protectionTier: 'standard', cloudTargetId: target.id });
    const { rows: [{ id: serviceId }] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'web', '{}', '{}', 'healthy') RETURNING id`, [DEFAULT_ORGANIZATION_ID, env.id]);

    const operation = async (requestedBy: string | null, parameters: object) => (await pool.query<{ id: string }>(
      `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status,
         parameters, requested_by) VALUES ($1, 'db_start', 'managed', $2, 'db', $3, 'succeeded', $4, $5) RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, randomUUID(), target.id, parameters, requestedBy])).rows[0].id;
    const requested = await operation('local operator', {});
    const authorized = await operation(null, { authorization: { actor: 'admin@example.test' } });
    const unknownOperation = await operation(null, {});

    const source = { sourceType: 'git_cloud_build', repo: 'acme/web', branch: 'main', buildStrategy: 'buildpacks' };
    const deployment = async (actor: string, delivery: string | null, branchPoll: string | null) => (await pool.query<{ id: string }>(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status,
         webhook_delivery, branch_poll_id) VALUES ($1, $2, $3, $4, $5, $6, 'succeeded', $7, $8) RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, env.id, serviceId, source, 'a'.repeat(40), actor, delivery, branchPoll])).rows[0].id;
    const pushed = await deployment('github:octocat', randomUUID(), null);
    const anonymousPush = await deployment('github', randomUUID(), null);
    const polled = await deployment('github-branch-poller', null, randomUUID());
    const polledThenPushed = await deployment('github-branch-poller', randomUUID(), randomUUID());
    const manual = await deployment('local operator', null, null);
    const unclear = await deployment('github-webhook', null, null);

    await migrateOperationActors(pool);
    await migrate(pool);

    const read = async (table: string, id: string) => (await pool.query(
      `SELECT started_by_kind AS kind, started_by_details AS details FROM ${table} WHERE id = $1`, [id])).rows[0];
    await expect(read('operations', requested)).resolves.toEqual({ kind: 'operator', details: { name: 'local operator' } });
    await expect(read('operations', authorized)).resolves.toEqual({ kind: 'operator', details: { name: 'admin@example.test' } });
    await expect(read('operations', unknownOperation)).resolves.toEqual({ kind: null, details: null });
    await expect(read('deployments', pushed)).resolves.toEqual({
      kind: 'github_push', details: { login: 'octocat', repository: 'acme/web', branch: 'main' } });
    await expect(read('deployments', anonymousPush)).resolves.toEqual({
      kind: 'github_push', details: { repository: 'acme/web', branch: 'main' } });
    for (const id of [polled, polledThenPushed]) {
      await expect(read('deployments', id)).resolves.toEqual({
        kind: 'scheduled_sync', details: { name: 'github-branch-poller', repository: 'acme/web', branch: 'main' } });
    }
    await expect(read('deployments', manual)).resolves.toEqual({ kind: 'operator', details: { name: 'local operator' } });
    await expect(read('deployments', unclear)).resolves.toEqual({ kind: null, details: null });

    // Additive and nullable: a row written by code that predates the columns still inserts.
    await expect(operation('worker', {})).resolves.toEqual(expect.any(String));
    await expect(pool.query(`UPDATE operations SET started_by_kind = 'nobody' WHERE id = $1`, [requested]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`UPDATE deployments SET started_by_details = '"text"' WHERE id = $1`, [manual]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query('SELECT version FROM soldeck_migrations ORDER BY version')).resolves.toMatchObject({
      rows: Array.from({ length: DATABASE_SCHEMA_VERSION }, (_, index) => ({ version: index + 1 })),
    });
  } finally {
    await close();
  }
}, 30_000);
