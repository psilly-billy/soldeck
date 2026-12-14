import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  OperationConfirmationError,
  OperationNotFound,
  type CloudSqlBackupSummary,
  type OperationRecord,
} from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
let worker: FakeDay2OperationsAdapter;
const org = DEFAULT_ORGANIZATION_ID;
const operator = { actor: 'test-operator', organizationId: org };
const admin = { actor: 'test-admin', organizationId: org };

beforeAll(async () => {
  harness = await createHarness();
  worker = new FakeDay2OperationsAdapter();
  await runOperationsWorker(harness.pool, harness.boss, worker);
}, 30_000);

afterAll(async () => {
  await harness?.close();
}, 20_000);

async function waitForTerminal(service: ReturnType<typeof day2Operations>, id: string): Promise<OperationRecord> {
  const deadline = Date.now() + 15_000;
  while (true) {
    const operation = await service.getOperation(id);
    if (operation.status === 'succeeded' || operation.status === 'failed') return operation;
    if (Date.now() > deadline) throw new Error(`Operation ${id} stayed ${operation.status}.`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function managedDatabase(name: string, protectionTier: 'standard' | 'protected') {
  const projectId = `bkdel-${randomUUID().slice(0, 8)}`;
  const target = await harness.targets.register({ projectId, displayName: name, defaultRegion: 'europe-west1' });
  const app = await applications(harness.pool, org).createApplication({ name: `${name}-${projectId}` });
  const env = await applications(harness.pool, org).createEnvironment(app.id, {
    name: protectionTier === 'protected' ? 'prod' : 'dev', cloudTargetId: target.id, protectionTier,
  });
  const databaseId = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
    VALUES ($1, $2, $3, 'database', $4, '{}', '{}', 'healthy')`, [org, env.id, databaseId, name]);
  return { projectId, target, env, databaseId, name };
}

async function recordBackup(db: Awaited<ReturnType<typeof managedDatabase>>, externalBackupId: string) {
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO database_backups
    (organization_id, ownership, database_id, database_name, source_project_id, cloud_target_id, environment_id, external_backup_id, status)
    VALUES ($1, 'managed', $2, $3, $4, $5, $6, $7, 'succeeded') RETURNING id`,
  [org, db.databaseId, db.name, db.projectId, db.target.id, db.env.id, externalBackupId]);
  return row.id;
}

function deleteRequest(externalBackupId: string, extra: Record<string, unknown> = {}) {
  return { externalBackupId, confirmation: externalBackupId, ...extra };
}

test('deletes an on-demand backup with a typed confirmation and tenant scoping', async () => {
  const db = await managedDatabase('orders-db', 'standard');
  worker.addDatabaseBackup(db.projectId, db.name, '301', 'ON_DEMAND');
  worker.addDatabaseBackup(db.projectId, db.name, '302', 'AUTOMATED');
  await recordBackup(db, '301');
  const service = day2Operations(harness.pool, harness.boss, operator, worker);

  // On-demand only, judged from Cloud SQL's own list.
  await expect(service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('302')))
    .rejects.toThrow('Only on-demand backups can be deleted');
  await expect(service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('399')))
    .rejects.toThrow('no longer exists in Cloud SQL');
  await expect(service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('not-a-number')))
    .rejects.toThrow('valid Cloud SQL backup ID');

  // Typed confirmation must be the exact backup ID.
  await expect(service.requestDatabaseBackupDelete('managed', db.databaseId, { externalBackupId: '301', confirmation: '30' }))
    .rejects.toThrow('Type the backup ID "301"');
  await expect(service.requestDatabaseBackupDelete('managed', db.databaseId, { externalBackupId: '301', confirmation: undefined }))
    .rejects.toThrow('Type the backup ID "301"');

  // Ownership: wrong environment, wrong ownership kind, and another organization all look like a missing database.
  await expect(service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('301', { environmentId: randomUUID() })))
    .rejects.toThrow(OperationNotFound);
  await expect(service.requestDatabaseBackupDelete('external', db.databaseId, deleteRequest('301')))
    .rejects.toThrow(OperationNotFound);
  const foreignOrg = randomUUID();
  await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [foreignOrg, `Foreign ${foreignOrg}`]);
  await expect(day2Operations(harness.pool, harness.boss, { ...admin, organizationId: foreignOrg }, worker)
    .requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('301')))
    .rejects.toThrow(OperationNotFound);
  const { rows: [{ count: refused }] } = await harness.pool.query<{ count: string }>(
    "SELECT count(*) FROM operations WHERE operation_type = 'db_backup_delete' AND resource_id = $1", [db.databaseId]);
  expect(refused).toBe('0');

  const requested = await service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('301', { environmentId: db.env.id }));
  expect(requested).toMatchObject({
    operationType: 'db_backup_delete', status: 'queued', resourceName: db.name,
    parameters: { projectId: db.projectId, externalBackupId: '301', backupType: 'ON_DEMAND' },
  });
  expect(requested.previewSummary).toContain('permanently deleted');
  const done = await waitForTerminal(service, requested.id);
  expect(done.status).toBe('succeeded');
  expect(done.result).toEqual({ externalBackupId: '301', alreadyDeleted: false, removedRecordedBackups: 1 });
  expect(worker.databaseBackupDeletes.filter(input => input.operationId === requested.id)).toEqual([
    expect.objectContaining({ projectId: db.projectId, nativeName: db.name, externalBackupId: '301' }),
  ]);

  // The backup list reconciles: it is gone from Cloud SQL and from recorded history,
  // and the delete Operation itself never becomes a backup row.
  const live = await service.listLiveDatabaseBackups('managed', db.databaseId);
  expect(live.map(backup => backup.externalBackupId)).toEqual(['302']);
  await expect(service.listDatabaseBackups('managed', db.databaseId)).resolves.toEqual([]);
  const { rows: [{ count: fromDelete }] } = await harness.pool.query<{ count: string }>(
    'SELECT count(*) FROM database_backups WHERE operation_id = $1', [requested.id]);
  expect(fromDelete).toBe('0');
}, 30_000);

test('a Protected Environment waits for someone to type the Environment name', async () => {
  const db = await managedDatabase('billing-db', 'protected');
  worker.addDatabaseBackup(db.projectId, db.name, '401', 'ON_DEMAND');
  const service = day2Operations(harness.pool, harness.boss, operator, worker);

  const pending = await service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('401'));
  expect(pending.status).toBe('awaiting_confirmation');
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(worker.databaseBackupDeletes.some(input => input.operationId === pending.id)).toBe(false);

  await expect(service.confirmOperation(pending.id, 'dev')).rejects.toThrow(OperationConfirmationError);
  // Any signed-in account confirms by typing the Environment name.
  await service.confirmOperation(pending.id, db.env.name);
  const done = await waitForTerminal(service, pending.id);
  expect(done.status).toBe('succeeded');
  expect((await service.listLiveDatabaseBackups('managed', db.databaseId))).toEqual([]);
}, 30_000);

test('the worker re-reads the backup run and refuses one that Cloud SQL reports as automated', async () => {
  const db = await managedDatabase('audit-db', 'standard');
  worker.addDatabaseBackup(db.projectId, db.name, '501', 'AUTOMATED');
  // The request-time read is stale and still reports an on-demand backup.
  const staleRead = new FakeDay2OperationsAdapter();
  staleRead.listDatabaseBackups = vi.fn(async (): Promise<CloudSqlBackupSummary[]> => [
    { id: '501', status: 'SUCCESSFUL', type: 'ON_DEMAND' },
  ]);
  const service = day2Operations(harness.pool, harness.boss, operator, staleRead);

  const requested = await service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('501'));
  const done = await waitForTerminal(service, requested.id);
  expect(done.status).toBe('failed');
  expect(done.errorMessage).toContain('Only on-demand backups can be deleted');
  expect(worker.databaseBackupDeletes.some(input => input.operationId === requested.id)).toBe(false);
  expect((await worker.listDatabaseBackups(db.projectId, db.name)).map(backup => backup.id)).toEqual(['501']);
}, 30_000);

test('a backup that is already gone finishes as success and leaves the list', async () => {
  const db = await managedDatabase('events-db', 'standard');
  await recordBackup(db, '601');
  const staleRead = new FakeDay2OperationsAdapter();
  staleRead.listDatabaseBackups = vi.fn(async (): Promise<CloudSqlBackupSummary[]> => [
    { id: '601', status: 'SUCCESSFUL', type: 'ON_DEMAND' },
  ]);
  const service = day2Operations(harness.pool, harness.boss, operator, staleRead);

  const requested = await service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('601'));
  const done = await waitForTerminal(service, requested.id);
  expect(done.status).toBe('succeeded');
  expect(done.result).toEqual({ externalBackupId: '601', alreadyDeleted: true, removedRecordedBackups: 1 });
  expect(done.logs.join('\n')).toContain('no longer exists');
  await expect(service.listDatabaseBackups('managed', db.databaseId)).resolves.toEqual([]);
}, 30_000);

test('a rejected Cloud SQL delete fails the Operation and keeps the backup', async () => {
  const db = await managedDatabase('ledger-db', 'standard');
  worker.addDatabaseBackup(db.projectId, db.name, '701', 'ON_DEMAND');
  await recordBackup(db, '701');
  worker.setFailure(`db_backup_delete:${db.name}`, 'Cloud SQL backup delete was denied (HTTP 403).');
  try {
    const service = day2Operations(harness.pool, harness.boss, operator, worker);
    const requested = await service.requestDatabaseBackupDelete('managed', db.databaseId, deleteRequest('701'));
    const done = await waitForTerminal(service, requested.id);
    expect(done.status).toBe('failed');
    expect(done.errorMessage).toContain('Cloud SQL Operation failed');
    expect((await service.listLiveDatabaseBackups('managed', db.databaseId)).map(backup => backup.externalBackupId)).toEqual(['701']);
    await expect(service.listDatabaseBackups('managed', db.databaseId)).resolves.toHaveLength(1);
  } finally {
    worker.clearFailure(`db_backup_delete:${db.name}`);
  }
}, 30_000);

test('migration 044 only widens the operation type check, keeps every earlier type and is idempotent', async () => {
  const { migrateDatabaseBackupDelete } = await import('../packages/db/src/migrations/044-database-backup-delete');
  const { pool } = harness;
  const definition = async () => (await pool.query<{ def: string }>(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'operations_operation_type_check'")).rows[0].def;
  const before = await definition();
  await pool.query('DELETE FROM soldeck_migrations WHERE version = 44');
  await Promise.all([migrateDatabaseBackupDelete(pool), migrateDatabaseBackupDelete(pool)]);
  // Migrations 045 and 052 later add state_bucket_move and external_resource_delete; re-running 044 alone yields exactly its own list.
  expect(await definition()).toBe(before.replace(", 'state_bucket_move'::text", '').replace(", 'external_resource_delete'::text", ''));
  await pool.query(`ALTER TABLE operations DROP CONSTRAINT operations_operation_type_check,
    ADD CONSTRAINT operations_operation_type_check ${before}`);
  for (const type of ['job_run', 'db_backup', 'db_restore', 'db_clone', 'db_start', 'db_stop', 'db_restart', 'db_failover',
    'db_export', 'db_import', 'db_promote_replica', 'service_traffic_update', 'service_rollback',
    'external_revision_rollback', 'external_secret_rotate', 'bucket_delete', 'bucket_empty_and_delete', 'db_backup_delete']) {
    expect(before).toContain(`'${type}'::text`);
  }
  expect((await pool.query('SELECT 1 FROM soldeck_migrations WHERE version = 44')).rowCount).toBe(1);
  const target = await harness.targets.register({ projectId: `bkdel-mig-${randomUUID().slice(0, 6)}`, displayName: 'Mig', defaultRegion: 'europe-west1' });
  await expect(pool.query(`INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership, cloud_target_id, status, parameters)
    VALUES ($1, $2, 'x', 'db_backup_nope', 'managed', $3, 'failed', '{}')`, [org, randomUUID(), target.id]))
    .rejects.toMatchObject({ constraint: 'operations_operation_type_check' });
}, 30_000);
