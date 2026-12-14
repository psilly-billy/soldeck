import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { FakeJobsAdapter } from '../packages/gcp/src/fakes/gcp-jobs';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, DEFAULT_ORGANIZATION_ID, jobs, managedResources } from '../packages/db/src';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { day2Operations } from '../packages/db/src/operations';
import { createHarness } from './harness';

test('physical owners in other organizations block external writes and ordinary provisioning', async () => {
  const { pool, boss, forOrganization, close } = await createHarness();
  try {
    const org = DEFAULT_ORGANIZATION_ID;
    const ownerOrg = randomUUID();
    await pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [ownerOrg, 'Resource owner']);
    const project = { projectId: 'physical-ownership-test', displayName: 'Shared project', defaultRegion: 'us-central1' };
    const externalTarget = await forOrganization(org).register(project);
    const ownerTarget = await forOrganization(ownerOrg).register(project);
    const makeEnvironment = async (organizationId: string, cloudTargetId: string) => {
      const store = applications(pool, organizationId);
      const app = await store.createApplication({ name: 'Shared app' });
      return store.createEnvironment(app.id, { name: 'test', cloudTargetId, protectionTier: 'standard' });
    };
    const owner = await makeEnvironment(ownerOrg, ownerTarget.id);
    const destination = await makeEnvironment(org, externalTarget.id);
    const actor = { organizationId: org, actor: 'external administrator' };
    const structural = managedResources(pool, boss, actor);
    const ids = new Map<string, string>();

    for (const type of ['service', 'job', 'secret', 'bucket', 'database'] as const) {
      const name = `owned-${type}`;
      await pool.query(`
        INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, $3, $4, '{}', '{}', 'healthy')`, [ownerOrg, owner.id, type, name]);
      if (type !== 'database') {
        await expect(structural.upsertResource(destination.id, type, name,
          type === 'service' || type === 'job' ? 'cloud_run' : null, () => ({ name })))
          .rejects.toThrow('already in use');
      }
      const { rows: [{ id }] } = await pool.query<{ id: string }>(`
        INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
        VALUES ($1, $2, $3, $4, $5) RETURNING id`, [org, externalTarget.id, type, name, project.defaultRegion]);
      ids.set(type, id);
    }

    const cloud = new FakeDay2OperationsAdapter();
    const operations = day2Operations(pool, boss, actor, cloud);
    await expect(operations.setExternalServiceWritesEnabled(ids.get('service')!, true))
      .rejects.toThrow('Another organization manages this Service');
    await expect(operations.requestDatabaseOperation('db_restart', 'external', ids.get('database')!, {}))
      .rejects.toThrow('not found');
    const sql = databaseAdministration(pool, actor, new FakeDatabaseAdminAdapter());
    await expect(sql.createDatabase(ids.get('database')!, { name: 'analytics' })).rejects.toMatchObject({ status: 404 });
    await expect(operations.rotateExternalSecret(ids.get('secret')!, 'new-value', cloud))
      .rejects.toThrow('This Secret is managed by Soldeck');
    await expect(jobs(pool, actor, new FakeJobsAdapter()).run('external', ids.get('job')!, { externalWriteConfirmed: true }))
      .rejects.toMatchObject({ status: 403, message: 'Another organization manages this Job.' });

    // Retrying a pre-existing failed local Job row must still reject when another org owns that physical Job.
    await pool.query(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, applied_spec, status)
      VALUES ($1, $2, 'job', 'owned-job', 'cloud_run', '{}', NULL, 'failed')`, [org, destination.id]);
    await expect(structural.upsertResource(destination.id, 'job', 'owned-job', 'cloud_run', () => ({ name: 'owned-job' })))
      .rejects.toThrow('already in use');
  } finally {
    await close();
  }
}, 30_000);
