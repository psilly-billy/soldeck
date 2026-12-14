import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteDeletedDatabaseBackup } from '../apps/web/src/retained-backups-api';
import type { ActorContext } from '../packages/core/src/actor';
import { type RetainedDatabaseBackup } from '../packages/core/src/database-deletion';
import { FakeRetainedDatabaseBackupAdapter } from '../packages/core/src/fakes/database-deletion';
import { retainedDatabaseBackups } from '../packages/db/src/retained-backups';
import { createHarness } from './harness';

/*
 * Deleting a backup whose database still exists, through the project's backup list, is an
 * "Are you sure?" (`in_use`), not a refusal that sends the user to another page.
 */
describe('Deleting a backup of a database that still exists', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const projectId = 'retained-in-use';
  const port = new FakeRetainedDatabaseBackupAdapter();
  const get = async (actor: ActorContext) => retainedDatabaseBackups(harness.pool, actor, port);
  const backup = (id: string, instanceName: string, deleted: boolean): RetainedDatabaseBackup => ({
    id, name: `projects/${projectId}/backups/${id}`, instanceName, type: 'ON_DEMAND', state: 'SUCCESSFUL',
    takenAt: '2026-12-05T10:00:00Z', expiresAt: null, instanceDeletedAt: deleted ? '2026-12-05T10:05:00Z' : null,
    sizeBytes: 1024, description: null, databaseVersion: 'POSTGRES_16', location: 'us-central1',
  });
  const del = (id: string, body: unknown) => deleteDeletedDatabaseBackup(cloudTargetId, id,
    new Request(`http://localhost/api/cloud-targets/${cloudTargetId}/deleted-database-backups/${id}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), get);

  beforeAll(async () => {
    harness = await createHarness();
    cloudTargetId = (await harness.targets.register({ projectId, displayName: 'Backups', defaultRegion: 'us-central1' })).id;
    port.backups.set(projectId, [backup('b-live', 'live-db', false), backup('b-old', 'old-db', true)]);
  });
  afterAll(async () => { await harness?.close(); });

  it('asks first, then deletes it and records the accepted warning', async () => {
    // The typed name is still checked before anything else.
    expect((await del('b-live', { instanceNameConfirmation: 'wrong' })).status).toBe(400);

    const asked = await del('b-live', { instanceNameConfirmation: 'live-db' });
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [{ code: 'in_use', message: 'The database live-db still exists. This deletes one of its backups for good.' }],
    });
    expect(port.deleted).toEqual([]);
    expect((await harness.pool.query("SELECT 1 FROM audit_log WHERE action LIKE 'retained_backup_delete%'")).rowCount).toBe(0);

    const confirmed = await del('b-live', { instanceNameConfirmation: 'live-db', confirmOverrides: ['in_use'] });
    expect(confirmed.status).toBe(202);
    expect(port.deleted).toEqual([{ projectId, backupId: 'b-live' }]);
    const { rows } = await harness.pool.query<{ action: string; outcome: string; details: Record<string, unknown> }>(
      "SELECT action, outcome, details FROM audit_log WHERE action LIKE 'retained_backup_delete%' ORDER BY id");
    expect(rows.map(row => [row.action, row.outcome])).toEqual([
      ['retained_backup_delete_requested', 'requested'], ['retained_backup_delete', 'succeeded'],
    ]);
    for (const row of rows) expect(row.details).toMatchObject({ backupId: 'b-live', instanceName: 'live-db', acceptedOverrides: ['in_use'] });
  });

  it('does not ask for a backup of a deleted database', async () => {
    const response = await del('b-old', { instanceNameConfirmation: 'old-db' });
    expect(response.status).toBe(202);
    const { rows: [row] } = await harness.pool.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE action = 'retained_backup_delete' AND details->>'backupId' = 'b-old'");
    expect(row.details).not.toHaveProperty('acceptedOverrides');
  });
});
