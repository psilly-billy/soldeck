import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  CloudSqlTerminalOperationError,
  FakeDay2OperationsAdapter,
  type DatabaseCloneExecutionInput,
  type DatabaseCloneExecutionResult,
  type DurableDatabaseExecutionContext,
} from '../packages/core/src/operations';
import type { DatabaseAdminPort } from '../packages/core/src/database-admin';
import { cloudAuditsAndTeardown } from '../packages/db/src/audit-teardown';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { applications, DEFAULT_ORGANIZATION_ID as org, managedExtras } from '../packages/db/src/index';
import { migrateDatabaseReplicaOperations } from '../packages/db/src/migrations/014-database-replica-operations';
import { DAY2_OPERATION_QUEUE, day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
const region = 'europe-west1';

beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

async function fixture(name: string, protectionTier: 'protected' | 'standard' = 'protected', organizationId = org) {
  const projectId = `soldeck-${name}`;
  const target = await harness.forOrganization(organizationId).register({ projectId, displayName: name, defaultRegion: region });
  const apps = applications(harness.pool, organizationId);
  const app = await apps.createApplication({ name });
  const sourceEnv = await apps.createEnvironment(app.id, { name: 'source', cloudTargetId: target.id, protectionTier: 'standard' });
  const destination = await apps.createEnvironment(app.id, { name: 'destination', cloudTargetId: target.id, protectionTier });
  async function addExternal(instance: string, instanceRegion = region) {
    const { rows: [row] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
       VALUES ($1, $2, 'database', $3, $4) RETURNING id`, [organizationId, target.id, instance, instanceRegion],
    );
    return row.id;
  }
  const source = await addExternal('source-one');
  const anotherSource = await addExternal('source-two');
  const service = day2Operations(harness.pool, harness.boss, { actor: 'test-operator', organizationId: organizationId });
  return { addExternal, projectId, source, anotherSource, sourceEnv, destination, service };
}

test('only one concurrent clone reserves a destination and all active statuses retain it', async () => {
  const f = await fixture('destination-lock');
  const clone = (source: string) => f.service.requestDatabaseClone('external', source, f.destination.id, 'new-instance');
  const requests = await Promise.allSettled([clone(f.source), clone(f.anotherSource)]);
  const successful = requests.filter(result => result.status === 'fulfilled');
  expect(successful).toHaveLength(1);
  expect(requests.find(result => result.status === 'rejected')).toMatchObject({
    reason: { message: expect.stringContaining('active operation') },
  });
  const reserved = successful[0].value;
  const otherOrg = randomUUID();
  await harness.pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Other')", [otherOrg]);
  const foreign = await fixture('destination-lock', 'protected', otherOrg);
  await expect(foreign.service.requestDatabaseClone('external', foreign.source, foreign.destination.id, 'new-instance'))
    .resolves.toMatchObject({ status: 'awaiting_confirmation' });

  const discovered = await f.addExternal('new-instance');
  const port = { submitMutation: vi.fn() } as unknown as DatabaseAdminPort;
  const admin = databaseAdministration(harness.pool, { actor: 'test-operator', organizationId: org }, port);
  for (const status of ['awaiting_confirmation', 'queued', 'running'] as const) {
    await harness.pool.query('UPDATE operations SET status=$2 WHERE id=$1', [reserved.id, status]);
    await expect(admin.createDatabase(discovered, { name: 'tenant' }))
      .rejects.toMatchObject({ status: 409 });
    await expect(managedExtras(harness.pool, harness.boss, org).upsertDatabase(f.destination.id, {
      name: 'different-instance', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20,
    })).rejects.toThrow('active database operation');
    await expect(cloudAuditsAndTeardown(harness.pool, harness.boss, org).requestTeardown(f.destination.id, undefined, new Set(['permanent_delete'])))
      .rejects.toThrow('database operation is active');
    await expect(clone(f.anotherSource)).rejects.toThrow('active operation');
  }
  expect(port.submitMutation).not.toHaveBeenCalled();
  await harness.pool.query("UPDATE operations SET status='failed' WHERE id=$1", [reserved.id]);
});

test('reserves planned and applied replica names across environments and active clone destinations', async () => {
  const f = await fixture('replica-name-lock');
  const primary = {
    name: 'main', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20, pointInTimeRecovery: true,
  };
  const replica = { name: 'reader', tierPreset: 'small', storageGb: 30 };
  const spec = { ...primary, readReplicas: [replica] };
  await harness.pool.query(`
    INSERT INTO managed_resources (organization_id,environment_id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,'database','main',$3,$4,'healthy')`,
    [org, f.sourceEnv.id, JSON.stringify(spec),
      JSON.stringify({ ...primary, readReplicas: [replica, { ...replica, name: 'previous-reader' }] })],
  );
  const extras = managedExtras(harness.pool, harness.boss, org);
  for (const name of ['reader', 'previous-reader']) {
    await expect(f.service.requestDatabaseClone('external', f.source, f.destination.id, name)).rejects.toThrow('different name');
    await expect(extras.upsertDatabase(f.destination.id, { ...primary, name })).rejects.toThrow('unique within the project');
    await expect(extras.upsertDatabase(f.destination.id, { ...spec, name: 'other-main',
      readReplicas: [{ ...replica, name }] })).rejects.toThrow('unique within the project');
  }
  await expect(extras.upsertDatabase(f.sourceEnv.id, { ...spec, readReplicas: [{ ...replica, storageGb: 25 }] }))
    .rejects.toThrow('storage cannot be reduced');
  await expect(extras.upsertDatabase(f.sourceEnv.id, { ...spec, readReplicas: [{ ...replica, region: 'us-east1' }] }))
    .rejects.toThrow('cannot change region');
  const pointInTime = '2024-01-01T01:00:00.123456789Z';
  await expect(f.service.requestDatabaseClone('external', f.source, f.destination.id, 'clone-reader', null))
    .rejects.toThrow('RFC3339');
  const clone = await f.service.requestDatabaseClone('external', f.source, f.destination.id, 'clone-reader', pointInTime);
  expect(clone.parameters.pointInTime).toBe(pointInTime);
  expect(clone.previewSummary).toContain(pointInTime);
  await expect(extras.upsertDatabase(f.sourceEnv.id, { ...spec, readReplicas: [{ ...replica, name: 'clone-reader' }] }))
    .rejects.toThrow('active database operation');
});

test('blocks discovered managed replicas and confirms external promotion tied to a protected primary', async () => {
  const f = await fixture('replica-promotion');
  await migrateDatabaseReplicaOperations(harness.pool);
  await migrateDatabaseReplicaOperations(harness.pool);
  const managedReplica = await f.addExternal('managed-reader');
  const externalReplica = await f.addExternal('external-reader');
  await harness.pool.query(`
    INSERT INTO managed_resources (organization_id,environment_id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,'database','main',$3,$3,'healthy')`,
    [org, f.destination.id, JSON.stringify({ readReplicas: [{ name: 'managed-reader' }] })],
  );
  const fake = new FakeDay2OperationsAdapter();
  const inspect = vi.spyOn(fake, 'inspectExternalReplica').mockResolvedValue('main');
  const service = day2Operations(harness.pool, harness.boss, { actor: 'admin', organizationId: org }, fake);
  await expect(service.requestDatabaseOperation('db_promote_replica', 'external', managedReplica, {})).rejects.toThrow('not found');
  expect(inspect).not.toHaveBeenCalled();
  const promotion = await service.requestDatabaseOperation('db_promote_replica', 'external', externalReplica, {});
  expect(promotion).toMatchObject({ status: 'awaiting_confirmation', parameters: { masterInstanceName: 'main' } });
  expect(promotion.previewSummary).toContain('Replication lag');
  await expect(service.confirmOperation(promotion.id, 'wrong')).rejects.toThrow('exact Environment name');
  await expect(service.confirmOperation(promotion.id, f.destination.name)).resolves.toMatchObject({ status: 'queued' });
});

test('opposite-direction clones acquire locks in order and reject existing destinations', async () => {
  const f = await fixture('reverse-clone');
  const results = await Promise.allSettled([
    f.service.requestDatabaseClone('external', f.source, f.destination.id, 'source-two'),
    f.service.requestDatabaseClone('external', f.anotherSource, f.sourceEnv.id, 'source-one'),
  ]);
  for (const outcome of results) {
    expect(outcome).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/choose a different name|active operation/i) } });
  }
  const otherRegion = await f.addExternal('different-region', 'us-central1');
  await expect(f.service.requestDatabaseClone('external', otherRegion, f.destination.id, 'new-instance'))
    .rejects.toThrow('source region');
});

test.each(['teardown', 'structural change', 'structural recovery_required', 'active deployment', 'admin advisory lock'])(
  'a destination %s blocks a new clone at request, confirmation, and first execution',
  async conflict => {
    const f = await fixture(`block-${conflict.replaceAll(' ', '-').slice(0, 14)}`);
    const request = () => f.service.requestDatabaseClone('external', f.source, f.destination.id, 'new-instance');
    const resource = randomUUID();
    if (conflict === 'structural change' || conflict === 'structural recovery_required' || conflict === 'active deployment') {
      await harness.pool.query(
        `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
         VALUES ($1, $2, $3, $4, 'unrelated-resource', '{}', '{}', 'healthy')`,
        [org, f.destination.id, resource, conflict === 'active deployment' ? 'service' : 'database'],
      );
    }

    async function withDestinationConflict(run: () => Promise<void>) {
      if (conflict === 'admin advisory lock') {
        const client = await harness.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`database-admin/${f.projectId}/new-instance`]);
          await run();
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }
        return;
      }
      if (conflict === 'active deployment') {
        const { rows: [row] } = await harness.pool.query<{ id: string }>(
          `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
           VALUES ($1, $2, $3, '{"sourceType":"git_cloud_build","repo":"o/r","branch":"main","buildStrategy":"dockerfile"}'::jsonb, $4, 'alice', 'migrating')
           RETURNING id`,
          [org, f.destination.id, resource, 'a'.repeat(40)],
        );
        try {
          await run();
        } finally {
          await harness.pool.query('DELETE FROM deployments WHERE id=$1', [row.id]);
        }
        return;
      }
      const teardown = conflict === 'teardown';
      const structuralStatus = conflict === 'structural recovery_required' ? 'recovery_required' : 'planning';
      const { rows: [row] } = teardown
        ? await harness.pool.query<{ id: string }>(
            `INSERT INTO environment_teardowns (organization_id, environment_id, status)
             VALUES ($1, $2, 'awaiting_confirmation') RETURNING id`, [org, f.destination.id],
          )
        : await harness.pool.query<{ id: string }>(
            `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
             VALUES ($1, $2, $3, 'plan_apply', $4) RETURNING id`, [org, f.destination.id, resource, structuralStatus],
          );
      try {
        await run();
      } finally {
        await harness.pool.query(teardown
          ? 'DELETE FROM environment_teardowns WHERE id=$1'
          : 'DELETE FROM structural_changes WHERE id=$1', [row.id]);
      }
    }

    await withDestinationConflict(async () => { await expect(request()).rejects.toThrow('active operation'); });
    const clone = await request();
    await withDestinationConflict(async () => {
      await expect(f.service.confirmOperation(clone.id, f.destination.name)).rejects.toThrow('active operation');
    });
    await expect(f.service.confirmOperation(clone.id, f.destination.name)).resolves.toMatchObject({ status: 'queued' });

    const adapter = new FakeDay2OperationsAdapter();
    await withDestinationConflict(async () => {
      await runOperationsWorker(harness.pool, harness.boss, adapter);
      await vi.waitFor(async () => {
        expect(await f.service.getOperation(clone.id)).toMatchObject({
          status: 'failed', errorMessage: expect.stringContaining('active operation'),
        });
      }, { timeout: 10_000 });
    });
    expect(adapter.databaseClones).toEqual([]);
    await harness.boss.offWork(DAY2_OPERATION_QUEUE);
  }, 15_000,
);

test('clone cleanup failure preserves success and ambiguous cleanup keeps the destination reserved', async () => {
  const f = await fixture('cleanup-clone');
  const adapter = new FakeDay2OperationsAdapter();
  vi.spyOn(adapter, 'cloneDatabase').mockImplementation(async (input: DatabaseCloneExecutionInput,
    context: DurableDatabaseExecutionContext): Promise<DatabaseCloneExecutionResult> => {
    const primary = { projectId: input.sourceProjectId, operationName: input.operationId };
    await context.runCloudSqlStep('primary', { submit: async () => primary });
    const result = { created: true as const, clonedAt: new Date().toISOString() };
    await context.recordProgress({ ...result, ownershipLabelCleanup: 'pending', warnings: [] }, ['Clone created.']);
    try {
      await context.runCloudSqlStep('clone_label_cleanup', { submit: async () => {
        if (input.targetNativeName === 'unknown-cleanup') throw new Error('secret-cleanup-canary');
        const handle = { projectId: input.targetProjectId, operationName: `${input.operationId}-cleanup` };
        adapter.snapshots.set(handle.operationName, {
          status: 'DONE', handle, errors: [{ code: 'FAILED_PRECONDITION', message: 'secret-provider-canary' }],
        });
        return handle;
      } });
      return { ...result, ownershipLabelCleanup: 'succeeded', warnings: [], logs: [] };
    } catch (error) {
      if (!(error instanceof CloudSqlTerminalOperationError)) throw error;
      return { ...result, ownershipLabelCleanup: 'failed', logs: ['Clone created.'],
        warnings: [{ code: 'CLONE_OWNERSHIP_LABEL_CLEANUP_FAILED', message: error.errors[0].message }] };
    }
  });
  const polling = vi.spyOn(adapter, 'getCloudSqlOperation');
  async function execute(name: string) {
    const requested = await f.service.requestDatabaseClone('external', f.source, f.destination.id, name);
    await f.service.confirmOperation(requested.id, f.destination.name);
    return requested.id;
  }
  await runOperationsWorker(harness.pool, harness.boss, adapter);
  const failureId = await execute('failed-cleanup');
  await vi.waitFor(async () => {
    const operation = await f.service.getOperation(failureId);
    expect(operation).toMatchObject({ status: 'succeeded', result: {
      created: true, ownershipLabelCleanup: 'failed',
      warnings: [{ code: 'CLONE_OWNERSHIP_LABEL_CLEANUP_FAILED' }],
    } });
    expect(JSON.stringify(operation)).not.toContain('secret-provider-canary');
  }, { timeout: 9_000 });
  const unknownId = await execute('unknown-cleanup');
  await vi.waitFor(async () => {
    const operation = await f.service.getOperation(unknownId);
    expect(operation).toMatchObject({ status: 'running', result: { created: true }, reconciliation: { state: 'submission_unknown' } });
    expect(JSON.stringify(operation)).not.toContain('secret-cleanup-canary');
  }, { timeout: 9_000 });
  expect(polling).toHaveBeenCalledTimes(3);
  await expect(f.service.requestDatabaseClone('external', f.anotherSource, f.destination.id, 'unknown-cleanup'))
    .rejects.toThrow('active operation');
}, 25_000);

test('concurrent workers submit a clone once and a polling outage retains every reservation', async () => {
  await harness.boss.offWork(DAY2_OPERATION_QUEUE);
  const f = await fixture('polling-clone');
  const clone = await f.service.requestDatabaseClone('external', f.source, f.destination.id, 'polling-destination');
  const adapter = new FakeDay2OperationsAdapter();
  adapter.snapshots.set(clone.id, new Error('private-poll-outage'));
  await f.service.confirmOperation(clone.id, f.destination.name);
  for (let i = 0; i < 2; i++) {
    await harness.boss.send(DAY2_OPERATION_QUEUE, { organizationId: org, operationId: clone.id });
    await runOperationsWorker(harness.pool, harness.boss, adapter);
  }
  await vi.waitFor(async () => {
    const operation = await f.service.getOperation(clone.id);
    expect(operation).toMatchObject({
      status: 'running', reconciliation: {
        state: 'polling', nextAttemptAt: expect.any(String),
        providerOperation: { projectId: f.projectId, operationName: clone.id },
      },
    });
    expect(JSON.stringify(operation)).not.toContain('private-poll-outage');
  }, { timeout: 9_000 });
  expect(adapter.databaseClones).toHaveLength(1);
  await expect(f.service.triggerDatabaseBackup('external', f.source)).rejects.toThrow('active operation');
  const discovered = await f.addExternal('polling-destination');
  const port = { submitMutation: vi.fn() } as unknown as DatabaseAdminPort;
  await expect(databaseAdministration(harness.pool, { actor: 'test-operator', organizationId: org }, port).createDatabase(discovered, { name: 'tenant' }))
    .rejects.toMatchObject({ status: 409 });
  await expect(managedExtras(harness.pool, harness.boss, org).upsertDatabase(f.destination.id, {
    name: 'different-instance', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20,
  })).rejects.toThrow('active database operation');
  await expect(cloudAuditsAndTeardown(harness.pool, harness.boss, org).requestTeardown(f.destination.id, undefined, new Set(['permanent_delete'])))
    .rejects.toThrow('database operation is active');

  // Discovery now sees the destination. A resumed provider handle bypasses the initial-execution gate.
  adapter.snapshots.delete(clone.id);
  await vi.waitFor(async () => {
    expect(await f.service.getOperation(clone.id)).toMatchObject({ status: 'succeeded', reconciliation: null });
  }, { timeout: 10_000 });
  expect(adapter.databaseClones).toHaveLength(1);
}, 22_000);
