import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { type CloudSqlBackupSummary } from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { day2Operations } from '../packages/db/src/operations';
import { migrateDatabaseBackupProvenance } from '../packages/db/src/migrations/010-database-backup-provenance';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

test('migration 10 backfills operation and Cloud Target provenance once, leaving unknown sources null', async () => {
  const { pool, targets, close } = await createHarness();
  try {
    const org = DEFAULT_ORGANIZATION_ID;
    const target = await targets.register({ projectId: 'fallback-project', displayName: 'Legacy', defaultRegion: 'europe-west1' });
    const unknown = await targets.register({ projectId: 'unknown-project', displayName: 'Unknown', defaultRegion: 'europe-west1' });
    await pool.query("UPDATE cloud_targets SET project_id = '' WHERE organization_id = $1 AND id = $2", [org, unknown.id]);
    await pool.query('DELETE FROM soldeck_migrations WHERE version = 10');
    await pool.query('ALTER TABLE database_backups DROP COLUMN source_project_id');
    const sourceId = randomUUID();
    const { rows: [op] } = await pool.query<{ id: string }>(`INSERT INTO operations (
      organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters
    ) VALUES ($1, 'db_backup', 'external', $2, 'legacy-pg', $3, 'succeeded', '{"projectId":"original-project"}') RETURNING id`,
    [org, sourceId, target.id]);

    await pool.query(`INSERT INTO database_backups (
      organization_id, ownership, database_id, database_name, cloud_target_id, operation_id, external_backup_id, status
    ) VALUES
      ($1, 'external', $2, 'legacy-pg', $3, $4, '101', 'succeeded'),
      ($1, 'external', $2, 'legacy-pg', $3, NULL, '102', 'succeeded'),
      ($1, 'external', $2, 'legacy-pg', $5, NULL, '103', 'succeeded')`,
    [org, sourceId, target.id, op.id, unknown.id]);

    await Promise.all([migrateDatabaseBackupProvenance(pool), migrateDatabaseBackupProvenance(pool)]);
    await pool.query("UPDATE cloud_targets SET project_id = 'renamed-project' WHERE organization_id = $1 AND id = $2", [org, target.id]);
    await migrateDatabaseBackupProvenance(pool);
    const { rows } = await pool.query(`SELECT external_backup_id, source_project_id
      FROM database_backups WHERE organization_id = $1 ORDER BY external_backup_id`, [org]);
    expect(rows).toEqual([
      { external_backup_id: '101', source_project_id: 'original-project' },
      { external_backup_id: '102', source_project_id: 'fallback-project' },
      { external_backup_id: '103', source_project_id: null },
    ]);
    expect((await pool.query('SELECT version FROM soldeck_migrations WHERE version = 10')).rowCount).toBe(1);
  } finally {
    await close();
  }
}, 30_000);

test('restoring a recorded backup re-checks Cloud SQL and refuses one deleted outside Soldeck', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const org = DEFAULT_ORGANIZATION_ID;
    const target = await targets.register({ projectId: 'recorded-restore', displayName: 'Recorded', defaultRegion: 'europe-west1' });
    // The grouping named after the project is the one this test creates.
    await withoutDefaultEnvironment(pool, target.id);
    const app = await applications(pool, org).createApplication({ name: 'recorded-restore' });
    const env = await applications(pool, org).createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
    const databaseId = randomUUID();
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, 'database', 'orders-db', '{}', '{}', 'healthy')`, [org, env.id, databaseId]);
    const { rows: [backup] } = await pool.query<{ id: string }>(`INSERT INTO database_backups
      (organization_id, ownership, database_id, database_name, source_project_id, cloud_target_id, environment_id, external_backup_id, status)
      VALUES ($1, 'managed', $2, 'orders-db', $3, $4, $5, '201', 'succeeded') RETURNING id`,
    [org, databaseId, target.projectId, target.id, env.id]);

    const listDatabaseBackups = vi.fn(async (): Promise<CloudSqlBackupSummary[]> => []);
    const readPort = new FakeDay2OperationsAdapter();
    readPort.listDatabaseBackups = listDatabaseBackups;
    const actor = { actor: 'test-operator', organizationId: org };
    const service = day2Operations(pool, boss, actor, readPort);

    await expect(service.requestDatabaseRestore(env.id, databaseId, backup.id))
      .rejects.toThrow('Backup 201 no longer exists in Cloud SQL on recorded-restore/orders-db');
    expect(listDatabaseBackups).toHaveBeenLastCalledWith('recorded-restore', 'orders-db');

    listDatabaseBackups.mockRejectedValueOnce(new Error('HTTP 503 token=secret-xyz'));
    const unreadable = service.requestDatabaseRestore(env.id, databaseId, backup.id);
    await expect(unreadable).rejects.toThrow('could not be read to confirm backup 201 still exists');
    await expect(unreadable).rejects.not.toThrow('secret-xyz');
    // Google refused the read: its reason (the permission, an API that is off, a quota) reaches the user.
    const refusal = new GcpApiError("Permission 'cloudsql.backupRuns.list' denied on resource 'recorded-restore'.", 403,
      'https://sqladmin.googleapis.com/v1/projects/recorded-restore/instances/orders-db/backupRuns');
    listDatabaseBackups.mockRejectedValueOnce(refusal);
    await expect(service.requestDatabaseRestore(env.id, databaseId, backup.id)).rejects.toBe(refusal);
    // A missing instance is not a refusal: the explanation stays.
    listDatabaseBackups.mockRejectedValueOnce(new GcpApiError('The Cloud SQL instance does not exist.', 404, 'https://sqladmin.googleapis.com'));
    await expect(service.requestDatabaseRestore(env.id, databaseId, backup.id)).rejects.toThrow('could not be read to confirm backup 201');

    listDatabaseBackups.mockResolvedValueOnce([{ id: '201', status: 'DELETION_PENDING', type: 'ON_DEMAND' }]);
    await expect(service.requestDatabaseRestore(env.id, databaseId, backup.id)).rejects.toThrow('unavailable or unsuccessful');

    await expect(day2Operations(pool, boss, actor).requestDatabaseRestore(env.id, databaseId, backup.id))
      .rejects.toThrow('configured Cloud SQL read adapter');
    const { rows: [{ count }] } = await pool.query<{ count: string }>(
      "SELECT count(*) FROM operations WHERE organization_id = $1 AND operation_type = 'db_restore'", [org]);
    expect(count).toBe('0');

    listDatabaseBackups.mockResolvedValueOnce([{ id: '201', status: 'SUCCESSFUL', type: 'ON_DEMAND' }]);
    await expect(service.requestDatabaseRestore(env.id, databaseId, backup.id)).resolves.toMatchObject({
      operationType: 'db_restore', status: 'queued', parameters: { backupId: backup.id, externalBackupId: '201' },
    });
  } finally {
    await close();
  }
}, 30_000);
