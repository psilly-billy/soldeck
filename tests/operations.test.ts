import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  InvalidOperationError,
  OperationConfirmationError,
  OperationNotFound,
  type CloudSqlBackupSummary,
  type DatabaseBackupRecord,
  type OperationRecord,
} from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications,
  DEFAULT_ORGANIZATION_ID,
  externalResources,
  managedExtras,
  runDiscoveryWorker,
  runStructuralWorker,
} from '../packages/db/src/index';
import { migrateDatabaseOperationTypes } from '../packages/db/src/migrations/009-database-operation-types';
import { migrateOperations } from '../packages/db/src/migrations/007-day2-operations';
import { DAY2_OPERATION_QUEUE, day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import {
  confirmOperationHandler,
  createOperationHandler,
  getOperationHandler,
  listDatabaseBackupsHandler,
  listOperationsHandler,
  triggerDatabaseBackupHandler,
} from '../apps/web/src/operations-api';
import { createHarness } from './harness';
import { cloudAuditsAndTeardown } from '../packages/db/src/audit-teardown';
import { approvalOf } from './change-approval';

let harness: Awaited<ReturnType<typeof createHarness>>;
let opsAdapter: FakeDay2OperationsAdapter;
let discoveryAdapter: FakeExternalResourceDiscoveryAdapter;
let tofuAdapter: FakeOpenTofuExecutionAdapter;

async function waitFor<T>(
  check: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  while (true) {
    last = await check();
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for condition. Last value: ${JSON.stringify(last)}`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  harness = await createHarness();
  await migrateOperations(harness.pool);
  // Verify migration is idempotent
  await migrateOperations(harness.pool);
  await migrateDatabaseOperationTypes(harness.pool);
  await migrateDatabaseOperationTypes(harness.pool);

  opsAdapter = new FakeDay2OperationsAdapter();
  discoveryAdapter = new FakeExternalResourceDiscoveryAdapter();
  tofuAdapter = new FakeOpenTofuExecutionAdapter();

  await runOperationsWorker(harness.pool, harness.boss, opsAdapter);
  await runDiscoveryWorker(harness.pool, harness.boss, discoveryAdapter);
  await runStructuralWorker(harness.pool, harness.boss, tofuAdapter);
}, 30_000);

afterAll(async () => {
  await harness?.close();
}, 20_000);

test('executes all Ticket 07 day-2 Operations across Managed and External Resources with Protected confirmation, zero plaintext secret leakage, Organization scoping, and immutable Audit Log', async () => {
  const ops = day2Operations(harness.pool, harness.boss, { actor: 'test-operator', organizationId: DEFAULT_ORGANIZATION_ID }, opsAdapter);
  const getOps = async () => ops;
  const getPort = () => opsAdapter;

  // 1. Provision Cloud Target, Application, Standard (staging) & Protected (prod) Environments
  const target = await harness.targets.register({
    projectId: 'soldeck-day2-ops',
    displayName: 'Day-2 Ops Target',
    defaultRegion: 'europe-west1',
  });

  const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const app = await apps.createApplication({ name: 'commerce-platform' });
  const stagingEnv = await apps.createEnvironment(app.id, {
    reviewChanges: false,
    name: 'staging',
    cloudTargetId: target.id,
    protectionTier: 'standard',
  }, new Set(['review_changes_off']));
  const prodEnv = await apps.createEnvironment(app.id, {
    name: 'prod',
    cloudTargetId: target.id,
    protectionTier: 'protected',
  });

  // Provision Managed Job & Databases in staging and prod
  const extras = managedExtras(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const { resource: managedJob, change: jobChange } = await extras.upsertJob(stagingEnv.id, {
    name: 'schema-migrate',
    computeDriver: 'cloud_run',
    command: ['pnpm'],
    args: ['db:migrate'],
    cpuPreset: '1',
    memoryPreset: '512Mi',
  });
  await waitFor(
    () =>
      harness.pool
        .query<{ status: string }>('SELECT status FROM structural_changes WHERE id = $1', [jobChange!.id])
        .then(r => r.rows[0]?.status),
    status => status === 'succeeded',
  );

  const { change: stagingDbChange } = await extras.upsertDatabase(stagingEnv.id, {
    name: 'orders-staging',
    postgresVersion: 'POSTGRES_16',
    tierPreset: 'micro',
    storageGb: 20,
    privateNetworking: true,
    boundWorkloads: [],
  });
  await waitFor(
    () =>
      harness.pool
        .query<{ status: string }>('SELECT status FROM structural_changes WHERE id = $1', [stagingDbChange.id])
        .then(r => r.rows[0]?.status),
    status => status === 'succeeded',
  );

  // Provision Managed Database in Protected prod Environment (confirm structural change first)
  const { resource: prodDb, change: prodDbChange } = await extras.upsertDatabase(prodEnv.id, {
    name: 'orders-prod',
    postgresVersion: 'POSTGRES_16',
    tierPreset: 'small',
    storageGb: 50,
    privateNetworking: true,
    boundWorkloads: [],
  });
  await waitFor(
    () =>
      harness.pool
        .query<{ status: string }>('SELECT status FROM structural_changes WHERE id = $1', [prodDbChange.id])
        .then(r => r.rows[0]?.status),
    status => status === 'awaiting_confirmation',
  );
  // Confirm prod DB creation via managedResources
  const { managedResources } = await import('../packages/db/src/managed-resources');
  const changeStore = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  await changeStore.confirmChange(prodDbChange.id, await approvalOf(changeStore, prodDbChange.id, 'prod'));
  await waitFor(
    () =>
      harness.pool
        .query<{ status: string }>('SELECT status FROM structural_changes WHERE id = $1', [prodDbChange.id])
        .then(r => r.rows[0]?.status),
    status => status === 'succeeded',
  );

  // Discover External Resources (Job, Database, Cloud Run Service, Secret)
  const extSvc = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  discoveryAdapter.setDiscoveredResources(target, [
    {
      resourceType: 'job',
      nativeName: 'legacy-nightly-migrate',
      region: 'europe-west1',
      status: 'ready',
      metadata: {},
    },
    {
      resourceType: 'database',
      nativeName: 'legacy-orders-sql',
      region: 'europe-west1',
      status: 'running',
      metadata: { databaseVersion: 'POSTGRES_15' },
    },
    {
      resourceType: 'service',
      nativeName: 'legacy-checkout-api',
      region: 'europe-west1',
      status: 'healthy',
      metadata: {},
    },
    {
      resourceType: 'secret',
      nativeName: 'legacy-stripe-key',
      region: 'global',
      status: 'active',
      metadata: {},
    },
  ]);
  await extSvc.requestDiscovery(target.id);
  const discovered = await waitFor(
    () => extSvc.listForCloudTarget(target.id),
    list => list.length === 4,
  );
  const extJob = discovered.find(r => r.resourceType === 'job')!;
  const extDb = discovered.find(r => r.resourceType === 'database')!;
  const extService = discovered.find(r => r.resourceType === 'service')!;
  const extSecret = discovered.find(r => r.resourceType === 'secret')!;

  const tofuAppliesBeforeDay2 = tofuAdapter.applies.length;
  const tofuPlansBeforeDay2 = tofuAdapter.plans.length;

  // ---------------------------------------------------------------------------
  // AC1: Retire new Job run operations while continuing to process already-queued runs
  // ---------------------------------------------------------------------------
  const managedJobRunResp = await createOperationHandler(
    new Request('http://localhost/api/operations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operationType: 'job_run',
        ownership: 'managed',
        resourceId: managedJob.id,
        args: ['--dry-run=false', '20260101_init'],
      }),
    }),
    getOps,
    getPort,
  );
  expect(managedJobRunResp.status).toBe(409);
  expect(await managedJobRunResp.json()).toMatchObject({ code: 'legacy_job_run_disabled' });
  await expect(ops.triggerJobRun('external', extJob.id, ['--step=billing']))
    .rejects.toMatchObject({ code: 'legacy_job_run_disabled', status: 409 });

  // Simulate a job_run queued before the new submission endpoint was introduced.
  const { rows: [{ id: legacyOperationId }] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name,
       cloud_target_id, application_id, environment_id, target_environment_name, status, parameters)
     VALUES ($1, 'job_run', 'managed', $2, $3, $4, $5, $6, $7, 'queued', $8) RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, managedJob.id, 'schema-migrate', target.id, app.id, stagingEnv.id, stagingEnv.name,
      { args: ['20260101_init'], projectId: target.projectId, region: target.defaultRegion }],
  );
  await harness.boss.send(DAY2_OPERATION_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, operationId: legacyOperationId });
  const completedManagedJobOp = await waitFor(
    () => ops.getOperation(legacyOperationId),
    op => op.status === 'succeeded',
  );
  expect(completedManagedJobOp.exitCode).toBe(0);
  expect(completedManagedJobOp.logs.some(line => line.includes('20260101_init'))).toBe(true);

  opsAdapter.setJobResult('legacy-nightly-migrate', {
    exitCode: 2,
    executionName: 'legacy-nightly-migrate-exec-fail',
    logs: ['Starting migration...', 'ERROR: lock timeout'],
  });
  const { rows: [{ id: legacyExternalId }] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name,
       cloud_target_id, status, parameters)
     VALUES ($1, 'job_run', 'external', $2, $3, $4, 'queued', $5) RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, extJob.id, extJob.nativeName, target.id,
      { args: ['--step=billing'], projectId: target.projectId, region: extJob.region }],
  );
  await harness.boss.send(DAY2_OPERATION_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, operationId: legacyExternalId });
  const failedLegacyJob = await waitFor(() => ops.getOperation(legacyExternalId), op => op.status === 'failed');
  expect(failedLegacyJob.exitCode).toBe(2);
  expect(failedLegacyJob.logs).toContain('ERROR: lock timeout');

  // ---------------------------------------------------------------------------
  // AC2: On-demand Managed & External Database backups and backup history
  // ---------------------------------------------------------------------------
  const managedBackupResp = await triggerDatabaseBackupHandler(
    prodDb.id,
    new Request(`http://localhost/api/databases/${prodDb.id}/backups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownership: 'managed' }),
    }),
    getOps,
  );
  expect(managedBackupResp.status).toBe(202);
  const managedBackupOp = (await managedBackupResp.json()) as OperationRecord;
  const completedManagedBackupOp = await waitFor(
    () => ops.getOperation(managedBackupOp.id),
    op => op.status === 'succeeded',
  );
  expect(completedManagedBackupOp.result?.externalBackupId).toBeTruthy();

  const managedHistoryResp = await listDatabaseBackupsHandler(
    prodDb.id,
    new Request(`http://localhost/api/databases/${prodDb.id}/backups?ownership=managed`),
    getOps,
  );
  expect(managedHistoryResp.status).toBe(200);
  const { backups: prodBackups } = (await managedHistoryResp.json()) as {
    backups: DatabaseBackupRecord[];
  };
  expect(prodBackups).toHaveLength(1);
  expect(prodBackups[0].status).toBe('succeeded');
  expect(prodBackups[0].ownership).toBe('managed');
  expect(prodBackups[0].sourceProjectId).toBe('soldeck-day2-ops');
  expect(prodBackups[0].sizeBytes).toBeGreaterThan(0);

  // External Database backup
  const extBackupOp = await ops.triggerDatabaseBackup('external', extDb.id);
  await waitFor(
    () => ops.getOperation(extBackupOp.id),
    op => op.status === 'succeeded',
  );
  const extBackups = await ops.listDatabaseBackups('external', extDb.id);
  expect(extBackups).toHaveLength(1);
  expect(extBackups[0].ownership).toBe('external');
  expect(extBackups[0].databaseName).toBe('legacy-orders-sql');

  // ---------------------------------------------------------------------------
  // AC3: Database restore & cross-Environment clone with Protected confirmation
  // ---------------------------------------------------------------------------
  // Cloning can restart the source, so a protected source must also be confirmed.
  const pointInTime = '2024-01-01T12:00:00.123456789Z';
  const cloneResponse = await createOperationHandler(new Request('http://localhost/api/operations', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      operationType: 'db_clone', sourceOwnership: 'managed', sourceDatabaseId: prodDb.id,
      targetEnvironmentId: stagingEnv.id, targetInstanceName: 'orders-staging-clone', pointInTime,
    }),
  }), getOps, getPort);
  expect(cloneResponse.status).toBe(202);
  const cloneToStagingOp = await cloneResponse.json() as OperationRecord;
  expect(cloneToStagingOp.parameters.pointInTime).toBe(pointInTime);
  expect(cloneToStagingOp.status).toBe('awaiting_confirmation');
  expect(cloneToStagingOp.parameters.confirmationEnvironmentName).toBe('prod');
  expect(cloneToStagingOp.previewSummary).toContain('restart the source');
  await expect(ops.confirmOperation(cloneToStagingOp.id, 'staging')).rejects.toThrow(OperationConfirmationError);
  await ops.confirmOperation(cloneToStagingOp.id, 'prod');
  expect(cloneToStagingOp.previewSummary).toContain('orders-prod');
  expect(cloneToStagingOp.previewSummary).toContain('staging');

  const completedCloneToStaging = await waitFor(
    () => ops.getOperation(cloneToStagingOp.id),
    op => op.status === 'succeeded',
  );
  expect(completedCloneToStaging.logs.some(l => l.includes('Cloning managed Database'))).toBe(true);
  expect(completedCloneToStaging.result).toMatchObject({ targetInstanceName: 'orders-staging-clone', pointInTime });

  const rejectedOperation = await createOperationHandler(
    new Request('http://localhost/api/operations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationType: 'db_stop', ownership: 'managed', resourceId: prodDb.id, secretValue: 'ignored-secret' }),
    }), getOps, getPort,
  );
  expect(rejectedOperation.status).toBe(400);
  expect(await rejectedOperation.text()).not.toContain('ignored-secret');

  for (const operationType of ['db_stop', 'db_restart', 'db_failover', 'db_import'] as const) {
    const response = await createOperationHandler(
      new Request('http://localhost/api/operations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationType: operationType.replace(/^db_/, '') + '_database', ownership: 'managed', resourceId: prodDb.id,
          ...(operationType === 'db_import' ? { gsUri: 'gs://backups/orders.sql', databaseName: 'orders', fileType: 'SQL' } : {}),
        }),
      }),
      getOps,
      getPort,
    );
    expect(response.status).toBe(202);
    const pending = (await response.json()) as OperationRecord;
    expect(pending.status).toBe('awaiting_confirmation');
    expect(pending.operationType).toBe(operationType);
    expect(pending.parameters).not.toHaveProperty('secretValue');
    expect(opsAdapter.databaseOperations.some(input => input.operationId === pending.id)).toBe(false);
    await expect(ops.confirmOperation(pending.id, 'wrong')).rejects.toThrow(OperationConfirmationError);
    await ops.confirmOperation(pending.id, 'prod');
    await waitFor(() => ops.getOperation(pending.id), op => op.status === 'succeeded');
  }

  for (const operationType of ['db_start', 'db_export'] as const) {
    const requested = await ops.requestDatabaseOperation(operationType, 'managed', prodDb.id, {
      gsUri: 'gs://backups/orders.csv', databaseName: 'orders', fileType: 'CSV', tableName: 'public.orders',
    });
    expect(requested.status).toBe('queued');
    await waitFor(() => ops.getOperation(requested.id), op => op.status === 'succeeded');
  }

  await expect(
    ops.requestDatabaseOperation('db_import', 'managed', prodDb.id, {
      gsUri: 'gs://backups/orders.sql?secret=do-not-store', databaseName: 'orders', fileType: 'SQL',
    }),
  ).rejects.toThrow(InvalidOperationError);

  for (const transfer of [
    { gsUri: 'gs://backup..bucket/orders.csv', fileType: 'CSV', tableName: 'orders' },
    { gsUri: 'gs://backups/a/../orders.csv', fileType: 'CSV', tableName: 'orders' },
    { gsUri: 'gs://backups/orders.csv', fileType: 'CSV', tableName: 'orders, other' },
    { gsUri: 'gs://backups/orders.sql', fileType: 'SQL', tableName: 'orders' },
  ]) {
    await expect(ops.requestDatabaseOperation('db_export', 'managed', prodDb.id, {
      databaseName: 'orders', ...transfer,
    })).rejects.toThrow(InvalidOperationError);
  }

  const aliased = await harness.pool.query<{ id: string }>(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, 'database', $3, 'europe-west1') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, target.id, prodDb.name],
  );
  await expect(ops.requestDatabaseOperation('db_stop', 'external', aliased.rows[0].id, {}))
    .rejects.toThrow(OperationNotFound);

  // Restore into Protected Environment (prod): MUST pause at awaiting_confirmation
  const restoreProdResp = await createOperationHandler(
    new Request('http://localhost/api/operations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operationType: 'db_restore',
        targetEnvironmentId: prodEnv.id,
        targetDatabaseId: prodDb.id,
        backupId: prodBackups[0].id,
      }),
    }),
    getOps,
    getPort,
  );
  expect(restoreProdResp.status).toBe(202);
  const restoreProdOp = (await restoreProdResp.json()) as OperationRecord;
  expect(restoreProdOp.status).toBe('awaiting_confirmation');
  expect(restoreProdOp.previewSummary).toContain('orders-prod');
  expect(restoreProdOp.previewSummary).toContain('prod');
  expect(opsAdapter.databaseRestores).toHaveLength(0);

  // Wrong confirmation text -> 400
  const wrongConfirmResp = await confirmOperationHandler(
    restoreProdOp.id,
    new Request(`http://localhost/api/operations/${restoreProdOp.id}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmationText: 'staging' }),
    }),
    getOps,
  );
  expect(wrongConfirmResp.status).toBe(400);
  expect(opsAdapter.databaseRestores).toHaveLength(0);

  // Exact Environment name confirmation -> 202 and executes
  const rightConfirmResp = await confirmOperationHandler(
    restoreProdOp.id,
    new Request(`http://localhost/api/operations/${restoreProdOp.id}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmationText: 'prod' }),
    }),
    getOps,
  );
  expect(rightConfirmResp.status).toBe(202);

  const completedRestore = await waitFor(
    () => ops.getOperation(restoreProdOp.id),
    op => op.status === 'succeeded',
  );
  expect(completedRestore.confirmedAt).toBeTruthy();
  expect(opsAdapter.databaseRestores).toHaveLength(1);
  expect(opsAdapter.databaseRestores[0].externalBackupId).toBe(prodBackups[0].externalBackupId);

  // Re-confirming an already confirmed operation -> 409 Conflict
  const repeatConfirmResp = await confirmOperationHandler(
    restoreProdOp.id,
    new Request(`http://localhost/api/operations/${restoreProdOp.id}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmationText: 'prod' }),
    }),
    getOps,
  );
  expect(repeatConfirmResp.status).toBe(409);

  // Clone into Protected Environment also requires confirmation
  const cloneToProdOp = await ops.requestDatabaseClone(
    'external',
    extDb.id,
    prodEnv.id,
    'orders-external-clone',
  );
  expect(cloneToProdOp.status).toBe('awaiting_confirmation');
  await expect(ops.confirmOperation(cloneToProdOp.id, 'wrong')).rejects.toThrow(
    OperationConfirmationError,
  );
  await ops.confirmOperation(cloneToProdOp.id, 'prod');
  await waitFor(
    () => ops.getOperation(cloneToProdOp.id),
    op => op.status === 'succeeded',
  );

  // ---------------------------------------------------------------------------
  // AC4: External Cloud Run revision rollback & External Secret rotation (zero plaintext)
  // ---------------------------------------------------------------------------
  const oldTraffic = [{ type: 'revision' as const, revision: 'legacy-checkout-api-00015-rev', percent: 100 }];
  const rollbackTraffic = [{ type: 'revision' as const, revision: 'legacy-checkout-api-00014-rev', percent: 100 }];
  opsAdapter.seedServiceTraffic(target.projectId, extService.region, extService.nativeName, {
    etag: 'before-rollback', readyRevisions: [...oldTraffic, ...rollbackTraffic].map(entry => entry.revision),
    desiredTraffic: oldTraffic, effectiveTraffic: oldTraffic,
  });
  await expect(ops.triggerExternalRevisionRollback(extService.id, 'legacy-checkout-api-00014-rev'))
    .rejects.toThrow('expectedTraffic');
  // Not refused: Soldeck asks first (409 confirmation_required). The switch below is "Change without asking".
  await expect(ops.triggerExternalRevisionRollback(extService.id, 'legacy-checkout-api-00014-rev', { expectedTraffic: oldTraffic }))
    .rejects.toThrow("Soldeck didn't create legacy-checkout-api. This changes its traffic in Google Cloud.");
  await ops.setExternalServiceWritesEnabled(extService.id, true);
  const rollbackOp = await ops.triggerExternalRevisionRollback(
    extService.id,
    'legacy-checkout-api-00014-rev',
    { expectedTraffic: oldTraffic, expectedEtag: 'before-rollback' },
  );
  const completedRollback = await waitFor(
    () => ops.getOperation(rollbackOp.id),
    op => op.status === 'succeeded',
  );
  expect(completedRollback.result).toEqual({
    previousTraffic: oldTraffic,
    desiredTraffic: rollbackTraffic,
    effectiveTraffic: rollbackTraffic,
    autoPromotePaused: true,
  });

  // Rotate External Secret directly via opsPort — verify plaintext NEVER enters Postgres, pg-boss, or Audit Log
  const secretPlaintext = 'sk_live_SUPER_SECRET_NEVER_PERSIST_987654321';
  const rotateResp = await createOperationHandler(
    new Request('http://localhost/api/operations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operationType: 'external_secret_rotate',
        externalResourceId: extSecret.id,
        secretValue: secretPlaintext,
      }),
    }),
    getOps,
    getPort,
  );
  expect(rotateResp.status).toBe(201);
  const rotateOp = (await rotateResp.json()) as OperationRecord;
  expect(rotateOp.status).toBe('succeeded');
  expect(rotateOp.result).toEqual({ version: '1' });
  expect(opsAdapter.secretRotations).toHaveLength(1);
  expect(opsAdapter.secretRotations[0]).not.toHaveProperty('secretValue');

  // Assert zero plaintext in operations, audit_log, and pgboss.job
  const [opsLeak, auditLeak, bossLeak] = await Promise.all([
    harness.pool.query(
      `SELECT id FROM operations
       WHERE parameters::text LIKE $1 OR logs::text LIKE $1 OR COALESCE(result::text, '') LIKE $1 OR COALESCE(error_message, '') LIKE $1`,
      [`%${secretPlaintext}%`],
    ),
    harness.pool.query(
      `SELECT id FROM audit_log WHERE details::text LIKE $1`,
      [`%${secretPlaintext}%`],
    ),
    harness.pool.query(
      `SELECT id FROM pgboss.job WHERE COALESCE(data::text, '') LIKE $1`,
      [`%${secretPlaintext}%`],
    ),
  ]);
  expect(opsLeak.rowCount).toBe(0);
  expect(auditLeak.rowCount).toBe(0);
  expect(bossLeak.rowCount).toBe(0);

  // Verify OpenTofu was NEVER invoked during any day-2 Operations
  expect(tofuAdapter.plans.length).toBe(tofuPlansBeforeDay2);
  expect(tofuAdapter.applies.length).toBe(tofuAppliesBeforeDay2);

  // ---------------------------------------------------------------------------
  // AC5: Organization scoping, immutable Audit Log, and HTTP error codes (400/404/409/415)
  // ---------------------------------------------------------------------------
  const otherOrgId = randomUUID();
  await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [
    otherOrgId,
    'Isolated Org',
  ]);
  const otherOps = day2Operations(harness.pool, harness.boss, { actor: 'test-operator', organizationId: otherOrgId });

  expect(await otherOps.listOperations()).toHaveLength(0);
  await expect(otherOps.getOperation(completedManagedJobOp.id)).rejects.toThrow(OperationNotFound);
  await expect(otherOps.listDatabaseBackups('managed', prodDb.id)).rejects.toThrow(OperationNotFound);
  await expect(otherOps.triggerJobRun('managed', managedJob.id)).rejects.toMatchObject({ code: 'legacy_job_run_disabled' });

  // HTTP 415 Unsupported Media Type
  const unsupportedResp = await createOperationHandler(
    new Request('http://localhost/api/operations', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not json',
    }),
    getOps,
    getPort,
  );
  expect(unsupportedResp.status).toBe(415);

  // HTTP 404 Not Found
  const notFoundResp = await getOperationHandler(randomUUID(), getOps);
  expect(notFoundResp.status).toBe(404);

  // HTTP 400 Invalid operation payload
  const invalidResp = await createOperationHandler(
    new Request('http://localhost/api/operations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationType: 'invalid_op' }),
    }),
    getOps,
    getPort,
  );
  expect(invalidResp.status).toBe(400);

  // HTTP GET /api/operations filtering
  const listResp = await listOperationsHandler(
    new Request('http://localhost/api/operations?ownership=external&operationType=external_revision_rollback'),
    getOps,
  );
  expect(listResp.status).toBe(200);
  const { operations: filteredOps } = (await listResp.json()) as { operations: OperationRecord[] };
  expect(filteredOps).toHaveLength(1);
  expect(filteredOps[0].id).toBe(rollbackOp.id);

  // Verify immutable Audit Log contains requested, confirmed, completed, and failed entries
  const auditRows = await harness.targets.auditLog();
  const actions = new Set(auditRows.map((row: { action: string }) => row.action));
  expect(actions.has('operation_requested')).toBe(true);
  expect(actions.has('operation_confirmed')).toBe(true);
  expect(actions.has('operation_completed')).toBe(true);
  expect(actions.has('operation_failed')).toBe(true);

  // Sanity check InvalidOperationError on self-clone
  await expect(
    ops.requestDatabaseClone('managed', prodDb.id, prodEnv.id, prodDb.name),
  ).rejects.toThrow(InvalidOperationError);
}, 30_000);

test('persists verified live backup selections and recovers legacy queued restores', async () => {
  const { pool, boss } = harness;
  const org = DEFAULT_ORGANIZATION_ID;
  const target = await harness.targets.register({
    projectId: 'soldeck-backup-source', displayName: 'Provenance', defaultRegion: 'europe-west1',
  });
  const otherTarget = await harness.targets.register({
    projectId: 'soldeck-other-source', displayName: 'Other Source', defaultRegion: 'europe-west1',
  });
  const apps = applications(pool, org);
  const app = await apps.createApplication({ name: 'restore-provenance' });
  const env = await apps.createEnvironment(app.id, { name: 'restore-prod', cloudTargetId: target.id, protectionTier: 'protected' });
  const destinationId = randomUUID();
  await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
    VALUES ($1, $2, $3, 'database', 'restore-target', '{}', '{}', 'healthy')`, [org, env.id, destinationId]);
  async function addExternal(orgId: string, cloudTargetId: string, name: string) {
    const { rows: [row] } = await pool.query<{ id: string }>(`INSERT INTO external_resources
      (organization_id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, 'database', $3, 'europe-west1') RETURNING id`, [orgId, cloudTargetId, name]);
    return row.id;
  }
  const sourceId = await addExternal(org, target.id, 'restore-source');
  const otherSourceId = await addExternal(org, otherTarget.id, 'other-source');
  const foreignOrg = randomUUID();
  await pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [foreignOrg, 'Foreign Restore Org']);
  const foreignTarget = await harness.forOrganization(foreignOrg).register({
    projectId: 'soldeck-backup-source', displayName: 'Foreign Target', defaultRegion: 'europe-west1',
  });
  const foreignSourceId = await addExternal(foreignOrg, foreignTarget.id, 'restore-source');

  const listDatabaseBackups = vi.fn(async (): Promise<CloudSqlBackupSummary[]> => [
    { id: '101', status: 'SUCCESSFUL', type: 'AUTOMATED', startTime: '2026-11-27T10:00:00Z', endTime: '2026-11-27T10:02:00Z' },
    { id: '102', status: 'SUCCESSFUL', type: 'ON_DEMAND' },
    { id: '103', status: 'FAILED', type: 'AUTOMATED' },
    { id: '104', status: 'EXPIRED', type: 'AUTOMATED' },
    { id: 'invalid', status: 'SUCCESSFUL', type: 'AUTOMATED' },
  ]);
  const readPort = new FakeDay2OperationsAdapter();
  readPort.listDatabaseBackups = listDatabaseBackups;
  const service = day2Operations(pool, boss, { actor: 'test-operator', organizationId: org }, readPort);
  const withoutReadPort = day2Operations(pool, boss, { actor: 'test-operator', organizationId: org });
  const select = (externalBackupId: string, sourceDatabaseId = sourceId) => ({
    sourceOwnership: 'external' as const, sourceDatabaseId, externalBackupId,
  });

  await expect(service.listLiveDatabaseBackups('external', foreignSourceId)).rejects.toThrow(OperationNotFound);
  await expect(service.requestDatabaseRestore(env.id, destinationId, select('101', foreignSourceId))).rejects.toThrow(OperationNotFound);
  await expect(service.requestDatabaseRestore(env.id, destinationId, select('101', otherSourceId))).rejects.toThrow('target Cloud Project');
  await expect(withoutReadPort.listLiveDatabaseBackups('external', sourceId)).rejects.toThrow('configured Cloud SQL read adapter');
  await expect(withoutReadPort.requestDatabaseRestore(env.id, destinationId, select('101'))).rejects.toThrow('configured Cloud SQL read adapter');
  expect(listDatabaseBackups).not.toHaveBeenCalled();
  const live = await service.listLiveDatabaseBackups('external', sourceId);
  expect(listDatabaseBackups).toHaveBeenLastCalledWith(target.projectId, 'restore-source');
  expect(live).toHaveLength(4);
  expect(live[0]).toMatchObject({
    ...select('101'), type: 'AUTOMATED', status: 'SUCCESSFUL', sourceProjectId: target.projectId, sourceNativeName: 'restore-source',
  });
  expect(live[1]).toMatchObject({ type: 'ON_DEMAND', status: 'SUCCESSFUL' });
  await expect(service.listDatabaseBackups('external', sourceId)).resolves.toEqual([]);
  for (const id of ['103', '104', '105']) {
    await expect(service.requestDatabaseRestore(env.id, destinationId, select(id))).rejects.toThrow('unavailable or unsuccessful');
  }
  await expect(service.requestDatabaseRestore(env.id, destinationId, select('invalid'))).rejects.toThrow('valid Cloud SQL backup ID');

  listDatabaseBackups.mockImplementationOnce(async () => {
    await pool.query("UPDATE external_resources SET native_name = 'renamed-source' WHERE id = $1", [sourceId]);
    return [{ id: '101', status: 'SUCCESSFUL', type: 'AUTOMATED' }];
  });
  await expect(service.requestDatabaseRestore(env.id, destinationId, select('101'))).rejects.toThrow('The source Database changed');
  await pool.query("UPDATE external_resources SET native_name = 'restore-source' WHERE id = $1", [sourceId]);

  const failedCreation = vi.spyOn(opsAdapter, 'createDatabaseBackup').mockRejectedValueOnce(
    new InvalidOperationError('Could not verify Cloud SQL backup. Inspect Cloud SQL backup history before retrying.'),
  );
  try {
    const failedBackup = await service.triggerDatabaseBackup('external', sourceId);
    const failed = await waitFor(() => service.getOperation(failedBackup.id), op => op.status === 'failed');
    expect(failed.errorMessage).toContain('Inspect Cloud SQL backup history');
    await expect(service.listDatabaseBackups('external', sourceId)).resolves.toEqual([]);
  } finally {
    failedCreation.mockRestore();
  }

  const { rows: [collision] } = await pool.query<{ id: string }>(`INSERT INTO database_backups
    (organization_id, ownership, database_id, database_name, source_project_id, cloud_target_id, external_backup_id, status)
    VALUES ($1, 'managed', $2, 'restore-target', $3, $4, '101', 'succeeded') RETURNING id`,
    [org, destinationId, target.projectId, target.id]);
  const automated = await service.requestDatabaseRestore(env.id, destinationId, select('101'));
  await expect(service.requestDatabaseRestore(env.id, destinationId, select('102'))).rejects.toThrow('active operation');
  expect(automated.status).toBe('awaiting_confirmation');
  expect(automated.previewSummary).toContain('soldeck-backup-source/restore-source → soldeck-backup-source/restore-target');
  expect(automated.parameters).toMatchObject({ sourceProjectId: target.projectId, sourceNativeName: 'restore-source' });
  expect(automated.parameters.backupId).not.toBe(collision.id);
  const recorded = await service.listDatabaseBackups('external', sourceId);
  expect(recorded).toHaveLength(1);
  expect(recorded.find(backup => backup.id === automated.parameters.backupId)).toMatchObject({
    sourceProjectId: target.projectId, externalBackupId: '101', operationId: null, sizeBytes: null,
    status: 'succeeded', createdAt: '2026-11-27T10:00:00.000Z', completedAt: '2026-11-27T10:02:00.000Z',
  });

  await pool.query("UPDATE operations SET parameters = parameters - 'sourceProjectId' - 'sourceNativeName' WHERE id = $1",
    [automated.id]);
  await service.confirmOperation(automated.id, env.name);
  await waitFor(() => service.getOperation(automated.id), op => op.status === 'succeeded');
  expect(opsAdapter.databaseRestores.at(-1)).toMatchObject({
    operationId: automated.id, sourceProjectId: target.projectId, sourceNativeName: 'restore-source', targetNativeName: 'restore-target',
  });

  const repeated = await service.requestDatabaseRestore(env.id, destinationId, select('101'));
  expect(repeated.parameters.backupId).toBe(automated.parameters.backupId);
  await service.confirmOperation(repeated.id, env.name);
  await waitFor(() => service.getOperation(repeated.id), op => op.status === 'succeeded');

  const onDemand = await service.requestDatabaseRestore(env.id, destinationId, select('102'));
  expect(onDemand.parameters.backupId).not.toBe(automated.parameters.backupId);
  await pool.query('UPDATE database_backups SET source_project_id = NULL WHERE id = $1', [onDemand.parameters.backupId]);
  await pool.query("UPDATE operations SET parameters = parameters - 'sourceProjectId' - 'sourceNativeName' WHERE id = $1",
    [onDemand.id]);
  await service.confirmOperation(onDemand.id, env.name);
  const failed = await waitFor(() => service.getOperation(onDemand.id), op => op.status === 'failed');
  expect(failed.errorMessage).toContain('select the live backup');
  expect(opsAdapter.databaseRestores.some(input => input.operationId === onDemand.id)).toBe(false);
}, 30_000);

test('recovers an exhausted queue job on worker startup without leaking job output', async () => {
  const isolated = await createHarness();
  try {
    const target = await isolated.targets.register({ projectId: 'soldeck-recovery-test', displayName: 'Recovery', defaultRegion: 'europe-west1' });
    const apps = applications(isolated.pool, DEFAULT_ORGANIZATION_ID);
    const app = await apps.createApplication({ name: 'recovery-test' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const id = randomUUID();
    await isolated.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
      VALUES ($1,$2,$3,'database','recovery-db','{}','{}','healthy')`, [DEFAULT_ORGANIZATION_ID, env.id, id]);
    await isolated.pool.query(`UPDATE managed_resources SET spec='{"storageGb":40,"postgresVersion":"POSTGRES_18"}',
      applied_spec='{"storageGb":20,"postgresVersion":"POSTGRES_16"}' WHERE id=$1`, [id]);
    const listed = await managedExtras(isolated.pool, isolated.boss, DEFAULT_ORGANIZATION_ID).listForEnvironment(env.id, 'database');
    expect(listed[0]).toMatchObject({ spec: { storageGb: 40 }, appliedSpec: { storageGb: 20, postgresVersion: 'POSTGRES_16' } });
    const service = day2Operations(isolated.pool, isolated.boss, { actor: 'test-operator', organizationId: DEFAULT_ORGANIZATION_ID });
    const op = await service.requestDatabaseOperation('db_restart', 'managed', id, {});
    const conflict = await createOperationHandler(new Request('http://localhost/api/operations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationType: 'db_restart', ownership: 'managed', resourceId: id }),
    }), async () => service);
    expect(conflict.status).toBe(409);
    await expect(service.triggerDatabaseBackup('managed', id)).rejects.toThrow('active operation');
    await expect(managedExtras(isolated.pool, isolated.boss, DEFAULT_ORGANIZATION_ID).upsertDatabase(env.id, {
      name: 'recovery-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20,
    })).rejects.toThrow('active database operation');
    await expect(cloudAuditsAndTeardown(isolated.pool, isolated.boss, DEFAULT_ORGANIZATION_ID).requestTeardown(env.id, undefined, new Set(['permanent_delete'])))
      .rejects.toThrow('database operation is active');
    await isolated.pool.query("UPDATE operations SET status='running' WHERE id=$1", [op.id]);
    await isolated.pool.query("UPDATE pgboss.job SET state='failed',output=$2::jsonb WHERE data->>'operationId'=$1", [op.id, JSON.stringify({ message: 'private-canary-error' })]);
    const historicalJob = await isolated.boss.send('day2-operation', { organizationId: DEFAULT_ORGANIZATION_ID, operationId: op.id });
    await isolated.pool.query("UPDATE pgboss.job SET state='completed' WHERE id=$1", [historicalJob]);
    await expect(day2Operations(isolated.pool, isolated.boss, { actor: 'test-operator', organizationId: randomUUID() }).getOperation(op.id)).rejects.toThrow(OperationNotFound);
    const adapter = new FakeDay2OperationsAdapter();
    await runOperationsWorker(isolated.pool, isolated.boss, adapter);
    await waitFor(async () => {
      const { rows: [row] } = await isolated.pool.query('SELECT status FROM operations WHERE id=$1', [op.id]);
      return row.status;
    }, status => status === 'succeeded');
    expect(adapter.databaseOperations).toHaveLength(1);
    const records = await service.listOperations();
    expect(JSON.stringify(records)).not.toContain('private-canary-error');
    const audit = await isolated.pool.query("SELECT * FROM audit_log WHERE action='operation_completed' AND details->>'operationId'=$1", [op.id]);
    expect(audit.rowCount).toBe(1);
  } finally { await isolated.close(); }
}, 30000);
