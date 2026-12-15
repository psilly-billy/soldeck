import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { GcpDay2OperationsAdapter } from '../packages/gcp/src/gcp-day2-operations-adapter';
import {
  DATABASE_OPERATION_TYPES,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  type CloudSqlOperationHandle,
  type OperationType,
} from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { migrateOperationProviderHandles } from '../packages/db/src/migrations/011-operation-provider-handles';
import {
  createDurableDatabaseExecutionContext,
  OperationLeaseLostError,
} from '../packages/db/src/operation-provider-steps';
import { DAY2_OPERATION_QUEUE, reconcileOperations, runOperationsWorker } from '../packages/db/src/operations';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
let cloudTargetId: string;
const projectId = 'soldeck-durable-ops';

beforeAll(async () => {
  harness = await createHarness();
  const target = await harness.targets.register({ projectId, displayName: 'Durable operations', defaultRegion: 'europe-west1' });
  cloudTargetId = target.id;
});

afterAll(async () => { await harness?.close(); });

async function seedOperation(operationType: OperationType, status = 'running', parameters = {}, lease?: string) {
  const { rows: [row] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO operations (organization_id, cloud_target_id, operation_type, ownership, resource_id,
       resource_name, status, parameters, worker_lease_token, worker_lease_expires_at)
     VALUES ($1, $2, $3, 'external', gen_random_uuid(), 'durable-db', $4, $5, $6,
       CASE WHEN $6::uuid IS NOT NULL THEN clock_timestamp() + interval '120 seconds' END)
     RETURNING id`, [org, cloudTargetId, operationType, status, parameters, lease],
  );
  return row.id;
}

async function seedStep(id: string, state: string, handle?: CloudSqlOperationHandle) {
  return harness.pool.query(
    `INSERT INTO operation_provider_steps (organization_id, operation_id, step_key, attempt_id, state,
       submission_started_at, provider_operation_project, provider_operation_name, terminal_snapshot)
     VALUES ($1, $2, 'primary', gen_random_uuid(), $3, clock_timestamp(), $4, $5, $6)`,
    [org, id, state, handle?.projectId, handle?.operationName,
      state === 'succeeded' ? { status: 'DONE', handle, errors: [] } : null],
  );
}

async function operation(id: string) {
  const { rows: [row] } = await harness.pool.query('SELECT * FROM operations WHERE organization_id=$1 AND id=$2', [org, id]);
  return row;
}

test('migration 11 reports duplicate reservations, then applies once and quarantines legacy running work', async () => {
  const legacy = await seedOperation('db_start');
  const params = { targetProjectId: projectId, targetInstanceName: 'migration-clone' };
  const first = await seedOperation('db_clone', 'awaiting_confirmation', params);
  await harness.pool.query(`
    DROP TABLE operation_provider_steps;
    DROP INDEX operations_active_clone_destination;
    ALTER TABLE operations DROP COLUMN worker_lease_token, DROP COLUMN worker_lease_expires_at,
      DROP COLUMN reconcile_after, DROP COLUMN reconciliation;
    DELETE FROM soldeck_migrations WHERE version=11;
  `);
  const { rows: [second] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO operations (organization_id, cloud_target_id, operation_type, ownership, resource_id,
       resource_name, status, parameters)
     VALUES ($1, $2, 'db_clone', 'external', gen_random_uuid(), 'duplicate', 'queued', $3) RETURNING id`,
    [org, cloudTargetId, params],
  );
  await expect(migrateOperationProviderHandles(harness.pool)).rejects.toThrow(
    new RegExp(`(?=.*${first})(?=.*${second.id})`),
  );
  await harness.pool.query("UPDATE operations SET status='failed' WHERE id IN ($1, $2)", [first, second.id]);
  await Promise.all([migrateOperationProviderHandles(harness.pool), migrateOperationProviderHandles(harness.pool)]);
  await migrateOperationProviderHandles(harness.pool);
  expect((await operation(legacy)).reconciliation).toMatchObject({ state: 'submission_unknown', nextAttemptAt: null });
  const { rows } = await harness.pool.query('SELECT state FROM operation_provider_steps WHERE operation_id=$1', [legacy]);
  expect(rows).toEqual([{ state: 'submission_unknown' }]);
  await reconcileOperations(harness.pool, harness.boss);
  expect((await harness.pool.query("SELECT 1 FROM pgboss.job WHERE data->>'operationId'=$1", [legacy])).rowCount).toBe(0);
});

test('commits intent before mutation and handle before polling, then resumes and caches terminal evidence', async () => {
  const lease = randomUUID();
  const id = await seedOperation('db_restart', 'running', {}, lease);
  const handle = { projectId, operationName: id };
  const adapter = new FakeDay2OperationsAdapter();
  const poll = vi.spyOn(adapter, 'getCloudSqlOperation').mockImplementationOnce(async () => {
    const { rows } = await harness.pool.query(
      'SELECT state, provider_operation_name FROM operation_provider_steps WHERE operation_id=$1', [id],
    );
    expect(rows).toEqual([{ state: 'submitted', provider_operation_name: id }]);
    throw new Error('private-poll-canary');
  }).mockResolvedValueOnce({ status: 'RUNNING', handle });
  const context = createDurableDatabaseExecutionContext(harness.pool, adapter, org, id, lease);
  const prepare = vi.fn(async () => {});
  const submit = vi.fn(async () => {
    const { rows } = await harness.pool.query('SELECT state FROM operation_provider_steps WHERE operation_id=$1', [id]);
    expect(rows).toEqual([{ state: 'submitting' }]);
    return handle;
  });
  await expect(context.runCloudSqlStep('primary', { prepare, submit })).rejects.toBeInstanceOf(OperationDeferredError);

  const nextLease = randomUUID();
  await harness.pool.query('UPDATE operations SET worker_lease_token=$2 WHERE id=$1', [id, nextLease]);
  await expect(context.recordProgress({ obsolete: true }, [])).rejects.toBeInstanceOf(OperationLeaseLostError);
  const resumed = createDurableDatabaseExecutionContext(harness.pool, adapter, org, id, nextLease);
  await expect(resumed.runCloudSqlStep('primary', { prepare, submit })).rejects.toMatchObject({
    message: 'Cloud SQL operation is still in progress.', state: 'polling', providerOperation: handle,
  });
  await expect(resumed.runCloudSqlStep('primary', { prepare, submit })).resolves.toMatchObject({ status: 'DONE', handle });
  await expect(resumed.runCloudSqlStep('primary', { prepare, submit })).resolves.toMatchObject({ status: 'DONE', handle });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(poll).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(await operation(id))).not.toContain('private-poll-canary');
  await harness.pool.query("UPDATE operations SET status='succeeded' WHERE id=$1", [id]);
});

test('an expired submission without a handle keeps the operation running and is never replayed', async () => {
  const id = await seedOperation('db_restart', 'running', {}, randomUUID());
  await seedStep(id, 'submitting');
  await harness.pool.query("UPDATE operations SET worker_lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
  await reconcileOperations(harness.pool, harness.boss);
  expect(await operation(id)).toMatchObject({
    status: 'running', worker_lease_token: null,
    reconciliation: { state: 'submission_unknown', nextAttemptAt: null, message: expect.stringContaining('durable-db') },
  });
  const context = createDurableDatabaseExecutionContext(harness.pool, new FakeDay2OperationsAdapter(), org, id, randomUUID());
  const submit = vi.fn();
  await expect(context.runCloudSqlStep('primary', { submit })).rejects.toBeInstanceOf(OperationSubmissionUnknownError);
  expect(submit).not.toHaveBeenCalled();
});

test('a traffic change whose submission was cut off gets one job, not one more at every sweep', async () => {
  // A traffic change stays running with its submission recorded and no Cloud Run handle: the worker
  // was stopped mid-submit. The sweep queues it for the worker to resolve; a sweep that runs again
  // before the worker gets to it (signed out, or the project out of reach) must not add another.
  const id = await seedOperation('service_traffic_update', 'running', {}, randomUUID());
  await harness.pool.query(
    `INSERT INTO operation_provider_steps (organization_id, operation_id, step_key, attempt_id, state, submission_started_at)
     VALUES ($1, $2, 'service-traffic', gen_random_uuid(), 'submitting', clock_timestamp())`, [org, id]);
  await harness.pool.query("UPDATE operations SET worker_lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
  const waiting = async () => (await harness.pool.query(
    `SELECT 1 FROM pgboss.job WHERE name=$1 AND data->>'operationId'=$2 AND state IN ('created', 'retry')`,
    [DAY2_OPERATION_QUEUE, id])).rowCount;
  await reconcileOperations(harness.pool, harness.boss);
  expect(await waiting()).toBe(1);
  await reconcileOperations(harness.pool, harness.boss);
  await reconcileOperations(harness.pool, harness.boss);
  expect(await waiting()).toBe(1);
  await harness.pool.query("UPDATE operations SET status='failed' WHERE id=$1", [id]);
  await harness.pool.query(`DELETE FROM pgboss.job WHERE name=$1 AND data->>'operationId'=$2`, [DAY2_OPERATION_QUEUE, id]);
});

test('worker startup recovers all nine durable database operations and finalizes backup once', async () => {
  const adapter = new FakeDay2OperationsAdapter();
  const lookup = vi.spyOn(adapter, 'getCloudSqlOperation');
  const createBackup = adapter.createDatabaseBackup.bind(adapter);
  vi.spyOn(adapter, 'createDatabaseBackup').mockImplementationOnce(async (input, context) => {
    await createBackup(input, context);
    throw new OperationDeferredError('private-backup-marker', { state: 'postprocessing' });
  });
  const entries = await Promise.all([...DATABASE_OPERATION_TYPES, 'db_backup', 'db_restore', 'db_clone']
    .map(async operationType => {
      const id = await seedOperation(operationType as OperationType, 'running', {
        projectId, region: 'europe-west1', gsUri: 'gs://example-bucket/payload.sql',
        databaseName: 'application', fileType: 'SQL', sourceProjectId: projectId, sourceNativeName: 'backup-source',
        sourceOwnership: 'external', sourceDatabaseName: 'clone-source', targetInstanceName: 'resumed-target',
        targetProjectId: projectId, targetRegion: 'europe-west1', externalBackupId: '42',
      });
      await seedStep(id, 'submitted', { projectId, operationName: id });
      return { id, operationType };
    }));
  const backup = entries.find(entry => entry.operationType === 'db_backup')!;
  await harness.pool.query(`
    CREATE SEQUENCE backup_finalization_attempt;
    CREATE FUNCTION fail_first_backup_finalization() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('backup_finalization_attempt') = 1 THEN
        RAISE EXCEPTION 'private-finalization-canary';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER verify_backup_rollback BEFORE UPDATE ON operations FOR EACH ROW
      WHEN (NEW.id = '${backup.id}' AND NEW.status = 'succeeded')
      EXECUTE FUNCTION fail_first_backup_finalization();
  `);
  const duplicate = entries[0];
  for (let i = 0; i < 2; i++) {
    await harness.boss.send(DAY2_OPERATION_QUEUE, { organizationId: org, operationId: duplicate.id });
  }
  await runOperationsWorker(harness.pool, harness.boss, adapter);
  await runOperationsWorker(harness.pool, harness.boss, adapter);
  const schedule = await harness.pool.query(
    "SELECT cron FROM pgboss.schedule WHERE name='day2-operation-reconciliation'",
  );
  expect(schedule.rows).toEqual([{ cron: '* * * * *' }]);
  await vi.waitFor(async () => {
    const { rows } = await harness.pool.query(
      `SELECT operation_type, status, reconciliation FROM operations
       WHERE id = ANY($1::uuid[]) AND status <> 'succeeded'`,
      [entries.map(entry => entry.id)],
    );
    expect(rows).toEqual([]);
  }, { timeout: 35_000, interval: 150 });
  expect(adapter.databaseOperations).toEqual([]);
  expect(adapter.databaseBackups).toEqual([]);
  expect(adapter.databaseRestores).toEqual([]);
  expect(adapter.databaseClones).toEqual([]);
  for (const { id } of entries) {
    expect(lookup.mock.calls.filter(([handle]) => handle.operationName === id)).toHaveLength(1);
  }
  expect((await harness.pool.query('SELECT 1 FROM database_backups WHERE operation_id=$1', [backup.id])).rowCount).toBe(1);
  const backupRecord = JSON.stringify(await operation(backup.id));
  expect(backupRecord).not.toContain('private-backup-marker');
  expect(backupRecord).not.toContain('private-finalization-canary');
});

test('a late handle survives lease loss and can unblock an unknown submission', async () => {
  const lease = randomUUID();
  const id = await seedOperation('db_start', 'running', {}, lease);
  const adapter = new FakeDay2OperationsAdapter();
  const handle = { projectId, operationName: id };
  const context = createDurableDatabaseExecutionContext(harness.pool, adapter, org, id, lease);
  const oldWorker = context.runCloudSqlStep('primary', {
    submit: async () => {
      await harness.pool.query(
        "UPDATE operations SET worker_lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id],
      );
      await reconcileOperations(harness.pool, harness.boss);
      expect((await operation(id)).reconciliation).toMatchObject({ state: 'submission_unknown' });
      return handle;
    },
  });
  await expect(oldWorker).rejects.toBeInstanceOf(OperationLeaseLostError);
  const step = await harness.pool.query(
    'SELECT state, provider_operation_name FROM operation_provider_steps WHERE operation_id=$1', [id],
  );
  expect(step.rows).toEqual([{ state: 'submitted', provider_operation_name: id }]);
  await reconcileOperations(harness.pool, harness.boss);
  await vi.waitFor(async () => {
    expect(await operation(id)).toMatchObject({ status: 'succeeded', reconciliation: null });
  }, { timeout: WAIT_TIME_MS });
});

test.each(['cancelled', 'expired', 'archived', 'missing'])('reconciliation queue recovers %s deliveries without API reads', async scenario => {
  const id = await seedOperation('db_start');
  const handle = { projectId, operationName: id };
  await seedStep(id, 'submitted', handle);
  if (scenario !== 'missing') {
    const job = await harness.boss.send(DAY2_OPERATION_QUEUE, { organizationId: org, operationId: id }, {
      startAfter: new Date(Date.now() + 60_000),
    });
    if (scenario === 'cancelled') await harness.boss.cancel(DAY2_OPERATION_QUEUE, job!);
    if (scenario === 'expired') {
      await harness.pool.query(
        "UPDATE pgboss.job SET state='active', started_on=clock_timestamp()-interval '1 hour', expire_seconds=1 WHERE id=$1",
        [job],
      );
    }
    if (scenario === 'archived') {
      // pg-boss removes archived jobs from its live job table.
      await harness.pool.query("DELETE FROM pgboss.job WHERE id=$1", [job]);
    }
  }
  await harness.boss.send('day2-operation-reconciliation');
  await vi.waitFor(async () => {
    expect(await operation(id)).toMatchObject({ status: 'succeeded', reconciliation: null });
  }, { timeout: WAIT_TIME_MS });
}, 15_000);

test('clone cleanup handle-persistence failure keeps operation running, retains reservation, and prevents a second PATCH', async () => {
  const lease1 = randomUUID();
  const targetInstanceName = 'cleanup-persist-fail';
  const id = await seedOperation('db_clone', 'running', {
    targetProjectId: projectId,
    targetInstanceName,
  }, lease1);
  await seedStep(id, 'succeeded', { projectId, operationName: 'primary-clone-done' });

  let patchCount = 0;
  const adapter = new GcpDay2OperationsAdapter({
    accessToken: 'runtime',
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.endsWith(`/instances/${targetInstanceName}`)) {
        return new Response(JSON.stringify({
          settings: { userLabels: { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': 'env-1' } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PATCH' && url.endsWith(`/instances/${targetInstanceName}`)) {
        patchCount += 1;
        return new Response(JSON.stringify({ name: 'cleanup-patch-op-1', status: 'RUNNING' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  });

  const cloneInput = {
    operationId: id,
    organizationId: org,
    sourceOwnership: 'external' as const,
    sourceEnvironmentId: null,
    sourceDatabaseId: randomUUID(),
    sourceNativeName: 'source-pg',
    sourceProjectId: projectId,
    sourceRegion: 'europe-west1',
    targetEnvironmentId: randomUUID(),
    targetEnvironmentName: 'staging',
    targetNativeName: targetInstanceName,
    targetProjectId: projectId,
    targetRegion: 'europe-west1',
  };

  // Inject a PostgreSQL handle-persistence failure right after GCP accepts the cleanup PATCH.
  const originalQuery = harness.pool.query.bind(harness.pool);
  let failedOnce = false;
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pg's query has a callback overload that returns void; this stand-in replaces the promise form only.
  const querySpy = vi.spyOn(harness.pool, 'query').mockImplementation(((sql: unknown, ...rest: unknown[]) => {
    if (!failedOnce && typeof sql === 'string' && sql.includes("SET state = 'submitted'")) {
      failedOnce = true;
      return Promise.reject(new Error('simulated database outage during handle persistence'));
    }
    return (originalQuery as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof harness.pool.query);

  try {
    const context1 = createDurableDatabaseExecutionContext(harness.pool, adapter, org, id, lease1);
    await expect(adapter.cloneDatabase(cloneInput, context1)).rejects.toThrow('simulated database outage');
  } finally {
    querySpy.mockRestore();
  }

  // Exactly one PATCH was sent; operation stays running with created: true and cleanup step left submitting without a handle.
  expect(patchCount).toBe(1);
  const opAfterCrash = await operation(id);
  expect(opAfterCrash.status).toBe('running');
  expect(opAfterCrash.result).toMatchObject({ created: true, targetInstanceName, ownershipLabelCleanup: 'pending' });
  const { rows: cleanupRows } = await harness.pool.query<{ state: string; provider_operation_name: string | null }>(
    `SELECT state, provider_operation_name FROM operation_provider_steps WHERE operation_id = $1 AND step_key = 'clone_label_cleanup'`,
    [id],
  );
  expect(cleanupRows).toEqual([{ state: 'submitting', provider_operation_name: null }]);

  // Reservation is still held: a duplicate active clone targeting the same destination is blocked.
  await expect(seedOperation('db_clone', 'queued', {
    targetProjectId: projectId,
    targetInstanceName,
  })).rejects.toThrow(/operations_active_clone_destination/);

  // Subsequent worker pass sees submitting without handle -> quarantines as submission_unknown and NEVER sends a second PATCH.
  const lease2 = randomUUID();
  await harness.pool.query(
    `UPDATE operations SET worker_lease_token = $2, worker_lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE id = $1`,
    [id, lease2],
  );
  const context2 = createDurableDatabaseExecutionContext(harness.pool, adapter, org, id, lease2);
  await expect(adapter.cloneDatabase(cloneInput, context2)).rejects.toThrow(OperationSubmissionUnknownError);
  expect(patchCount).toBe(1);
  const { rows: quarantinedRows } = await harness.pool.query<{ state: string }>(
    `SELECT state FROM operation_provider_steps WHERE operation_id = $1 AND step_key = 'clone_label_cleanup'`,
    [id],
  );
  expect(quarantinedRows).toEqual([{ state: 'submission_unknown' }]);
  expect((await operation(id)).status).toBe('running');
});
