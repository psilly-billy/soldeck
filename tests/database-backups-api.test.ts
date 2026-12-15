import { randomUUID } from 'node:crypto';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { expect, test, vi } from 'vitest';
import {
  InvalidOperationError,
  OperationNotFound,
  type DatabaseBackupRecord,
  type LiveDatabaseBackup,
  type OperationRecord,
} from '../packages/core/src/operations';
import {
  createOperationHandler,
  listDatabaseBackupsHandler,
  type OperationsService,
} from '../apps/web/src/operations-api';

function jsonPost(body: unknown): Request {
  return new Request('http://localhost/api/operations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function sampleBackup(overrides: Partial<DatabaseBackupRecord> = {}): DatabaseBackupRecord {
  return {
    id: randomUUID(),
    organizationId: randomUUID(),
    cloudTargetId: randomUUID(),
    environmentId: randomUUID(),
    ownership: 'managed',
    databaseId: randomUUID(),
    databaseName: 'source-db',
    sourceProjectId: 'proj-a',
    operationId: randomUUID(),
    externalBackupId: '1700000001',
    status: 'succeeded',
    sizeBytes: 0,
    createdAt: '2026-11-27T10:00:00.000Z',
    completedAt: '2026-11-27T10:01:00.000Z',
    ...overrides,
  };
}

function sampleLiveBackup(overrides: Partial<LiveDatabaseBackup> = {}): LiveDatabaseBackup {
  return {
    sourceOwnership: 'managed',
    sourceDatabaseId: randomUUID(),
    externalBackupId: '1700000002',
    sourceProjectId: 'proj-a',
    sourceNativeName: 'source-db',
    status: 'SUCCESSFUL',
    type: 'AUTOMATED',
    startTime: '2026-11-27T11:00:00.000Z',
    endTime: '2026-11-27T11:02:00.000Z',
    ...overrides,
  };
}

function sampleOperation(): OperationRecord {
  return {
    id: randomUUID(),
    organizationId: randomUUID(),
    operationType: 'db_restore',
    ownership: 'managed',
    resourceId: randomUUID(),
    resourceName: 'target-db',
    cloudTargetId: randomUUID(),
    applicationId: randomUUID(),
    environmentId: randomUUID(),
    targetEnvironmentName: 'prod',
    status: 'queued',
    previewSummary: 'Restore preview',
    parameters: {},
    logs: [],
    exitCode: null,
    result: null,
    errorMessage: null,
    confirmedAt: null,
    createdAt: '2026-11-27T12:00:00.000Z',
    completedAt: null,
  };
}

test('listDatabaseBackupsHandler returns recorded and live backups together', async () => {
  const dbId = randomUUID();
  const recorded = [sampleBackup({ databaseId: dbId })];
  const live = [sampleLiveBackup({ sourceDatabaseId: dbId })];
  const service = {
    listDatabaseBackups: vi.fn().mockResolvedValue(recorded),
    listLiveDatabaseBackups: vi.fn().mockResolvedValue(live),
  } as unknown as OperationsService;

  const response = await listDatabaseBackupsHandler(
    dbId,
    new Request(`http://localhost/api/databases/${dbId}/backups?ownership=managed`),
    async () => service,
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ backups: recorded, liveBackups: live });
});

test('listDatabaseBackupsHandler retains recorded history and returns sanitized error when live listing fails', async () => {
  const dbId = randomUUID();
  const recorded = [sampleBackup({ databaseId: dbId })];

  for (const failure of [
    new Error('GCP 403 secret-token-leak-xyz'),
    new InvalidOperationError('Connect the source Cloud Target before reading live database backups.'),
    new InvalidOperationError('Cloud SQL backup listing returned a pagination cycle.'),
  ]) {
    const service = {
      listDatabaseBackups: vi.fn().mockResolvedValue(recorded),
      listLiveDatabaseBackups: vi.fn().mockRejectedValue(failure),
    } as unknown as OperationsService;

    const response = await listDatabaseBackupsHandler(
      dbId,
      new Request(`http://localhost/api/databases/${dbId}/backups?ownership=managed`),
      async () => service,
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.backups).toEqual(recorded);
    expect(body.liveBackups).toEqual([]);
    expect(body.liveBackupsError).toContain('Live Cloud SQL backups could not be loaded');
    expect(body.liveBackupsError).toContain('may be out of date');
    expect(body.liveBackupsError).not.toContain('secret-token-leak-xyz');
  }

  // Google refused the read: the notice quotes Google's reason, so the user knows what to fix.
  const reason = "Permission 'cloudsql.backupRuns.list' denied on resource 'orders-db'.";
  const refused = await listDatabaseBackupsHandler(dbId, new Request(`http://localhost/api/databases/${dbId}/backups?ownership=managed`),
    async () => ({
      listDatabaseBackups: vi.fn().mockResolvedValue(recorded),
      listLiveDatabaseBackups: vi.fn().mockRejectedValue(new GcpApiError(reason, 403, 'https://sqladmin.googleapis.com')),
    }) as unknown as OperationsService);
  expect(refused.status).toBe(200);
  expect((await refused.json()).liveBackupsError).toContain(`Google said: ${reason}`);

  // Genuine invalid ownership or missing database errors from recorded lookup still return 400 / 404.
  const invalidOwnershipService = {
    listDatabaseBackups: vi.fn().mockRejectedValue(new InvalidOperationError('Invalid ownership.')),
    listLiveDatabaseBackups: vi.fn(),
  } as unknown as OperationsService;
  const badOwnership = await listDatabaseBackupsHandler(
    dbId,
    new Request(`http://localhost/api/databases/${dbId}/backups?ownership=bogus`),
    async () => invalidOwnershipService,
  );
  expect(badOwnership.status).toBe(400);

  const missingDbService = {
    listDatabaseBackups: vi.fn().mockRejectedValue(new OperationNotFound('Database not found.')),
    listLiveDatabaseBackups: vi.fn(),
  } as unknown as OperationsService;
  const missingDb = await listDatabaseBackupsHandler(
    dbId,
    new Request(`http://localhost/api/databases/${dbId}/backups?ownership=managed`),
    async () => missingDbService,
  );
  expect(missingDb.status).toBe(404);
});

test('createOperationHandler db_restore supports recorded backupId and liveBackup selectors and rejects invalid combinations', async () => {
  const envId = randomUUID();
  const targetDbId = randomUUID();
  const sourceDbId = randomUUID();
  const backupId = randomUUID();
  const requestDatabaseRestore = vi.fn().mockResolvedValue(sampleOperation());
  const service = { requestDatabaseRestore } as unknown as OperationsService;
  const get = async () => service;

  // 1. Recorded backupId preserved (with legacy top-level resourceId/ownership ignored for provenance).
  const recordedRes = await createOperationHandler(
    jsonPost({
      operationType: 'db_restore',
      ownership: 'managed',
      resourceId: targetDbId,
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      backupId,
    }),
    get,
  );
  expect(recordedRes.status).toBe(202);
  expect(requestDatabaseRestore).toHaveBeenLastCalledWith(envId, targetDbId, backupId);

  // 2. Live selector accepted and passed through cleanly.
  const liveRes = await createOperationHandler(
    jsonPost({
      operationType: 'db_restore',
      ownership: 'managed',
      resourceId: targetDbId,
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      liveBackup: {
        sourceOwnership: 'external',
        sourceDatabaseId: sourceDbId,
        externalBackupId: '1700009999',
      },
    }),
    get,
  );
  expect(liveRes.status).toBe(202);
  expect(requestDatabaseRestore).toHaveBeenLastCalledWith(envId, targetDbId, {
    sourceOwnership: 'external',
    sourceDatabaseId: sourceDbId,
    externalBackupId: '1700009999',
  });

  // 3. Rejects both selectors, neither selector, malformed IDs, and unknown nested provenance fields.
  requestDatabaseRestore.mockClear();
  const invalidPayloads = [
    {
      operationType: 'db_restore',
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
    },
    {
      operationType: 'db_restore',
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      backupId,
      liveBackup: {
        sourceOwnership: 'managed',
        sourceDatabaseId: sourceDbId,
        externalBackupId: '1700009999',
      },
    },
    {
      operationType: 'db_restore',
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      liveBackup: {
        sourceOwnership: 'invalid',
        sourceDatabaseId: sourceDbId,
        externalBackupId: '1700009999',
      },
    },
    {
      operationType: 'db_restore',
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      liveBackup: {
        sourceOwnership: 'managed',
        sourceDatabaseId: 'not-a-uuid',
        externalBackupId: '1700009999',
      },
    },
    {
      operationType: 'db_restore',
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      liveBackup: {
        sourceOwnership: 'managed',
        sourceDatabaseId: sourceDbId,
        externalBackupId: 'backup-synthetic',
      },
    },
    {
      operationType: 'db_restore',
      targetEnvironmentId: envId,
      targetDatabaseId: targetDbId,
      liveBackup: {
        sourceOwnership: 'managed',
        sourceDatabaseId: sourceDbId,
        externalBackupId: '1700009999',
        sourceProjectId: 'spoofed-project',
      },
    },
  ];

  for (const payload of invalidPayloads) {
    const res = await createOperationHandler(jsonPost(payload), get);
    expect(res.status).toBe(400);
  }
  expect(requestDatabaseRestore).not.toHaveBeenCalled();
});

test('createOperationHandler forwards db_backup_delete with the typed confirmation to the service', async () => {
  const dbId = randomUUID();
  const envId = randomUUID();
  const op = { ...sampleOperation(), operationType: 'db_backup_delete' as const };
  const requestDatabaseBackupDelete = vi.fn().mockResolvedValue(op);
  const service = { requestDatabaseBackupDelete } as unknown as OperationsService;

  const response = await createOperationHandler(jsonPost({
    operationType: 'db_backup_delete', ownership: 'managed', resourceId: dbId, environmentId: envId,
    externalBackupId: '1700000001', confirmation: ' 1700000001 ',
  }), async () => service);

  expect(response.status).toBe(202);
  expect(requestDatabaseBackupDelete).toHaveBeenCalledWith('managed', dbId, {
    externalBackupId: '1700000001', confirmation: '1700000001', environmentId: envId,
  });
});

test('createOperationHandler rejects malformed db_backup_delete bodies before the service runs', async () => {
  const requestDatabaseBackupDelete = vi.fn();
  const service = { requestDatabaseBackupDelete } as unknown as OperationsService;
  const base = { operationType: 'db_backup_delete', ownership: 'managed', resourceId: randomUUID(), confirmation: '17' };

  for (const body of [
    { ...base, externalBackupId: '17', backupType: 'ON_DEMAND' }, // the type is never taken from the client
    { ...base, externalBackupId: 'abc' },
    { ...base, externalBackupId: '017' },
    { ...base },
    { ...base, externalBackupId: '17', confirmation: 17 },
  ]) {
    const response = await createOperationHandler(jsonPost(body), async () => service);
    expect(response.status).toBe(400);
  }
  expect(requestDatabaseBackupDelete).not.toHaveBeenCalled();
});

test('createOperationHandler maps db_backup_delete refusals to 400 and missing databases to 404', async () => {
  const body = { operationType: 'db_backup_delete', ownership: 'managed', resourceId: randomUUID(), externalBackupId: '17', confirmation: '17' };
  for (const [error, status] of [
    [new InvalidOperationError('Only on-demand backups can be deleted.'), 400],
    [new OperationNotFound('Target database not found.'), 404],
  ] as const) {
    const service = { requestDatabaseBackupDelete: vi.fn().mockRejectedValue(error) } as unknown as OperationsService;
    const response = await createOperationHandler(jsonPost(body), async () => service);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: error.message });
  }
});
