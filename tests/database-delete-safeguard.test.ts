/**
 * Server-side enforcement of the database delete safeguard: a Cloud SQL database is only
 * removed with its typed instance name and an explicit backup choice, the choice travels with the
 * staged removal to the worker, and an environment teardown with databases needs one too.
 * Uses a throw-away database (tests/harness.ts) and fake cloud adapters only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { requestEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import { deleteDeletedDatabaseBackup, listDeletedDatabaseBackups } from '../apps/web/src/retained-backups-api';
import type { ActorContext } from '../packages/core/src/actor';
import {
  parseDatabaseDeleteRequest, RetainedBackupError, type RetainedDatabaseBackup,
} from '../packages/core/src/database-deletion';
import { FakeRetainedDatabaseBackupAdapter } from '../packages/core/src/fakes/database-deletion';
import {
  type OpenTofuEnvironment, type StructuralChange,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications } from '../packages/db/src/applications';
import { cloudAuditsAndTeardown } from '../packages/db/src/audit-teardown';
import { DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { retainedDatabaseBackups } from '../packages/db/src/retained-backups';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

function request(method: string, body?: unknown, url = 'http://localhost') {
  return new Request(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const finalBackup = { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false };
/** A 409 "Are you sure?" answer naming exactly this warning (packages/core/src/overrides.ts). */
const needs = (code: string) => expect.objectContaining({
  code: 'confirmation_required', warnings: [expect.objectContaining({ code })],
});

describe('parsing the database delete request', () => {
  it('needs the exact instance name and an explicit, valid backup choice', () => {
    expect(() => parseDatabaseDeleteRequest(undefined, 'orders')).toThrow('Enter "orders" exactly');
    expect(() => parseDatabaseDeleteRequest({ databaseNameConfirmation: 'Orders', backup: finalBackup }, 'orders')).toThrow('exactly');
    expect(() => parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders' }, 'orders'))
      .toThrow(expect.objectContaining({ code: 'backup_choice_required' }));
    expect(() => parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: {} }, 'orders'))
      .toThrow(expect.objectContaining({ code: 'backup_choice_required' }));
    for (const retentionDays of [0, 366, 2.5, '30']) {
      expect(() => parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: { mode: 'final_backup', retentionDays } }, 'orders'))
        .toThrow('1 to 365 days');
    }
    expect(() => parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: { mode: 'none', retentionDays: 3 } }, 'orders'))
      .toThrow('takes no other settings');
    expect(parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: { mode: 'final_backup', retentionDays: 365 } }, 'orders'))
      .toEqual({ databaseNameConfirmation: 'orders', backup: { mode: 'final_backup', retentionDays: 365, keepExistingBackups: false },
        turnOffDeletionProtection: false });
    expect(parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: finalBackup, turnOffDeletionProtection: true }, 'orders')
      .turnOffDeletionProtection).toBe(true);
    expect(() => parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: finalBackup, turnOffDeletionProtection: 'yes' }, 'orders'))
      .toThrow('Send turnOffDeletionProtection as true or false.');
    expect(parseDatabaseDeleteRequest({ databaseNameConfirmation: 'orders', backup: { mode: 'none' } }, 'orders').backup).toEqual({ mode: 'none' });
  });
});

describe('database delete safeguard', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const executions: OpenTofuEnvironment[] = [];
  const tofu = new (class extends FakeOpenTofuExecutionAdapter {
    override async applyEnvironment(environment: OpenTofuEnvironment, planRef: string) {
      executions.push(structuredClone(environment));
      return super.applyEnvironment(environment, planRef);
    }
  })();
  const extras = async (actor: ActorContext) => managedExtras(harness.pool, harness.boss, actor);

  async function environment(name: string) {
    const apps = applications(harness.pool, org);
    const app = await apps.createApplication({ name: 'App ' + name });
    return apps.createEnvironment(app.id, { reviewChanges: false, name, protectionTier: 'standard', cloudTargetId }, new Set(['review_changes_off']));
  }

  async function waitFor(changeId: string, status: StructuralChange['status']) {
    await expect.poll(async () => {
      const change = await managedResources(harness.pool, harness.boss, org).getChange(changeId);
      return change.status === 'failed' ? change.errorMessage : change.status;
    }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(status);
  }

  async function provisionedDatabase(envId: string, name: string) {
    const created = await managedExtras(harness.pool, harness.boss, org).upsertDatabase(envId, {
      // New databases get deletion protection by default; these tests are about the backup choice.
      name, postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, privateNetworking: true, deletionProtection: false,
    });
    await waitFor(created.change.id, 'succeeded');
    return created.resource;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    cloudTargetId = (await harness.targets.register({
      projectId: 'final-backup-test', displayName: 'Final backup', defaultRegion: 'us-central1',
    })).id;
  });
  afterAll(async () => { await harness?.close(); });

  it('refuses a database delete without the typed name or a backup choice, and asks before skipping the final backup', async () => {
    const env = await environment('refusals');
    const db = await provisionedDatabase(env.id, 'refusal-db');
    const route = managedExtrasRoute('database', extras);
    const del = (body?: unknown) => route.DELETE(
      request('DELETE', body, 'http://localhost?resourceId=' + db.id), { params: Promise.resolve({ id: env.id }) });

    const missing = await del();
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: 'database_name_confirmation_required', error: 'Enter "refusal-db" exactly to delete this database.' });
    const wrong = await del({ databaseNameConfirmation: 'refusal-DB', backup: finalBackup });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: 'database_name_confirmation_required' });
    const noChoice = await del({ databaseNameConfirmation: 'refusal-db' });
    expect(noChoice.status).toBe(400);
    expect(await noChoice.json()).toMatchObject({ code: 'backup_choice_required', error: expect.stringContaining('keep a final backup') });
    const badDays = await del({ databaseNameConfirmation: 'refusal-db', backup: { mode: 'final_backup', retentionDays: 400 } });
    expect(badDays.status).toBe(400);
    // No final backup is the user's call, asked once more as a warning.
    const noBackup = await del({ databaseNameConfirmation: 'refusal-db', backup: { mode: 'none' } });
    expect(noBackup.status).toBe(409);
    expect(await noBackup.json()).toMatchObject(needs('skip_safety_step'));

    // Nothing was staged by any refused request.
    expect(await managedResources(harness.pool, harness.boss, org).listChangesForEnvironment(env.id)).toHaveLength(1);
    const { rows: [row] } = await harness.pool.query('SELECT deletion_choice FROM managed_resources WHERE id = $1', [db.id]);
    expect(row.deletion_choice).toBeNull();
  });

  it('stages the removal with the confirmed choice, records it, and hands it to the worker', async () => {
    const env = await environment('accepted');
    const db = await provisionedDatabase(env.id, 'accepted-db');
    const response = await managedExtrasRoute('database', extras).DELETE(
      request('DELETE', { databaseNameConfirmation: 'accepted-db', backup: { mode: 'final_backup', retentionDays: 14 } },
        'http://localhost?resourceId=' + db.id),
      { params: Promise.resolve({ id: env.id }) });
    expect(response.status).toBe(202);
    const { change } = await response.json() as { change: StructuralChange };
    const { rows: [row] } = await harness.pool.query('SELECT deletion_choice FROM managed_resources WHERE id = $1', [db.id]);
    expect(row.deletion_choice).toMatchObject({
      backup: { mode: 'final_backup', retentionDays: 14, keepExistingBackups: false }, confirmedBy: 'you@example.com',
    });
    const { rows: [audit] } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_plan_requested'", [change.id]);
    expect(audit.details).toMatchObject({ action: 'destroy', databaseBackup: { mode: 'final_backup', retentionDays: 14 } });
    await waitFor(change.id, 'succeeded');
    expect(executions.find(execution => execution.changeId === change.id)?.databaseDeletions).toEqual([
      { instanceName: 'accepted-db', backup: { mode: 'final_backup', retentionDays: 14, keepExistingBackups: false } },
    ]);
  });

  it('deletes without a final backup once the warning is accepted, and records the override', async () => {
    const env = await environment('no-backup');
    const db = await provisionedDatabase(env.id, 'no-backup-db');
    const response = await managedExtrasRoute('database', extras).DELETE(
      request('DELETE', { databaseNameConfirmation: 'no-backup-db', backup: { mode: 'none' }, confirmOverrides: ['skip_safety_step'] },
        'http://localhost?resourceId=' + db.id),
      { params: Promise.resolve({ id: env.id }) });
    expect(response.status).toBe(202);
    const { change } = await response.json() as { change: StructuralChange };
    const { rows: [audit] } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_plan_requested'", [change.id]);
    expect(audit.details).toMatchObject({ action: 'destroy', databaseBackup: { mode: 'none' }, acceptedOverrides: ['skip_safety_step'] });
    await waitFor(change.id, 'succeeded');
    expect(executions.find(execution => execution.changeId === change.id)?.databaseDeletions).toEqual([
      { instanceName: 'no-backup-db', backup: { mode: 'none' } },
    ]);
  });

  it('hands the worker no choice for a database that was edited again after a refused or failed removal', async () => {
    const env = await environment('edited');
    const db = await provisionedDatabase(env.id, 'edited-db');
    await harness.pool.query(`UPDATE managed_resources SET deletion_choice = $2 WHERE id = $1`,
      [db.id, { backup: { mode: 'none' }, confirmedBy: 'someone', confirmedAt: new Date().toISOString() }]);
    const edit = await managedExtras(harness.pool, harness.boss, org).upsertDatabase(env.id, {
      name: 'edited-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20, privateNetworking: true,
    });
    const { rows: [row] } = await harness.pool.query('SELECT deletion_choice FROM managed_resources WHERE id = $1', [db.id]);
    expect(row.deletion_choice).toBeNull();
    await waitFor(edit.change.id, 'succeeded');
    expect(executions.find(execution => execution.changeId === edit.change.id)?.databaseDeletions).toEqual([]);
  });

  it('refuses a teardown of an environment with databases until the backup choice is given', async () => {
    const env = await environment('teardown');
    const db = await provisionedDatabase(env.id, 'teardown-db');
    const service = cloudAuditsAndTeardown(harness.pool, harness.boss, org);
    const teardownService = async (actor: ActorContext) => cloudAuditsAndTeardown(harness.pool, harness.boss, actor);
    await expect(service.requestTeardown(env.id, undefined, new Set(['permanent_delete']))).rejects.toThrow(/Tearing down deletes teardown-db\. Choose what happens to its data/);
    const refused = await requestEnvironmentTeardown(env.id, teardownService, request('POST', { databaseBackup: { mode: 'final_backup' } }));
    expect(refused.status).toBe(400);
    // A bare request is asked about both: the teardown itself and deleting without a backup.
    const bare = await requestEnvironmentTeardown(env.id, teardownService, request('POST', { databaseBackup: { mode: 'none' } }));
    expect(bare.status).toBe(409);
    expect((await bare.json()).warnings.map((warning: { code: string }) => warning.code)).toEqual(['permanent_delete', 'skip_safety_step']);
    const unconfirmed = await requestEnvironmentTeardown(env.id, teardownService,
      request('POST', { databaseBackup: { mode: 'final_backup', retentionDays: 60 } }));
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject(needs('permanent_delete'));
    const noBackup = await requestEnvironmentTeardown(env.id, teardownService,
      request('POST', { databaseBackup: { mode: 'none' }, confirmOverrides: ['permanent_delete'] }));
    expect(noBackup.status).toBe(409);
    expect(await noBackup.json()).toMatchObject(needs('skip_safety_step'));
    const { rows: [untouched] } = await harness.pool.query('SELECT deletion_choice FROM managed_resources WHERE id = $1', [db.id]);
    expect(untouched.deletion_choice).toBeNull();

    const accepted = await requestEnvironmentTeardown(env.id, teardownService,
      request('POST', { databaseBackup: { mode: 'final_backup', retentionDays: 60 }, confirmOverrides: ['permanent_delete'] }));
    expect(accepted.status).toBe(202);
    const { rows: [row] } = await harness.pool.query('SELECT deletion_choice FROM managed_resources WHERE id = $1', [db.id]);
    expect(row.deletion_choice).toMatchObject({ backup: { mode: 'final_backup', retentionDays: 60 } });
    const { rows: [audit] } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE action = 'environment_teardown_requested' AND details->'databases' ? 'teardown-db'");
    expect(audit.details).toMatchObject({ databaseBackup: { mode: 'final_backup', retentionDays: 60 }, databases: ['teardown-db'] });
  });

  it('tears down without a final backup once the warning is accepted, and records the override', async () => {
    const env = await environment('teardown-none');
    await provisionedDatabase(env.id, 'teardown-none-db');
    const teardownService = async (actor: ActorContext) => cloudAuditsAndTeardown(harness.pool, harness.boss, actor);
    const accepted = await requestEnvironmentTeardown(env.id, teardownService,
      request('POST', { databaseBackup: { mode: 'none' }, confirmOverrides: ['skip_safety_step', 'permanent_delete'] }));
    expect(accepted.status).toBe(202);
    const { rows: [audit] } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE action = 'environment_teardown_requested' AND details->'databases' ? 'teardown-none-db'");
    expect(audit.details).toMatchObject({ databaseBackup: { mode: 'none' }, acceptedOverrides: ['permanent_delete', 'skip_safety_step'] });
  });

  it('lets an environment without databases be torn down without a backup choice', async () => {
    const env = await environment('no-databases');
    await expect(cloudAuditsAndTeardown(harness.pool, harness.boss, org).requestTeardown(env.id, undefined, new Set(['permanent_delete']))).resolves.toMatchObject({ status: 'planning' });
  });

  describe('backups of deleted databases', () => {
    const port = new FakeRetainedDatabaseBackupAdapter();
    const backup = (id: string, instanceName: string, deleted: boolean): RetainedDatabaseBackup => ({
      id, name: `projects/final-backup-test/backups/${id}`, instanceName, type: 'FINAL', state: 'SUCCESSFUL',
      takenAt: '2026-12-05T10:00:00Z', expiresAt: '2027-01-04T10:00:00Z',
      instanceDeletedAt: deleted ? '2026-12-05T10:05:00Z' : null, sizeBytes: 1024, description: null,
      databaseVersion: 'POSTGRES_16', location: 'us-central1',
    });
    const get = async (actor: ActorContext) => retainedDatabaseBackups(harness.pool, actor, port);
    const url = () => `http://localhost/api/cloud-targets/${cloudTargetId}/deleted-database-backups`;

    beforeAll(() => {
      port.backups.set('final-backup-test', [backup('b-final', 'old-db', true), backup('b-live', 'live-db', false)]);
    });

    it('lists only backups of deleted instances, with the restore command', async () => {
      const response = await listDeletedDatabaseBackups(cloudTargetId, request('GET', undefined, url()), get);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.backups).toHaveLength(1);
      expect(body.backups[0]).toMatchObject({
        id: 'b-final', instanceName: 'old-db', expiresAt: '2027-01-04T10:00:00Z', sizeBytes: 1024,
        restoreCommand: 'gcloud sql backups restore projects/final-backup-test/backups/b-final --restore-instance=NEW_INSTANCE_NAME --project=final-backup-test',
      });
      expect((await listDeletedDatabaseBackups(randomUUID(), request('GET'), get)).status).toBe(404);
    });

    it('passes a Google refusal through as gcp_permission_denied, with the reason Google gave', async () => {
      const reason = "Google Cloud refused: you@example.com doesn't have cloudsql.backupRuns.list in project final-backup-test.";
      const refusing = new FakeRetainedDatabaseBackupAdapter();
      refusing.listDeletedInstanceBackups = async () => { throw new RetainedBackupError('permission_denied', 403, reason); };
      const response = await listDeletedDatabaseBackups(cloudTargetId, request('GET', undefined, url()),
        async actor => retainedDatabaseBackups(harness.pool, actor, refusing));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: reason, code: 'gcp_permission_denied' });
    });

    it('deletes one for any signed-in account that types the deleted instance name', async () => {
      const del = (id: string, body?: unknown) =>
        deleteDeletedDatabaseBackup(cloudTargetId, id, request('DELETE', body, url() + '/' + id), get);
      expect((await del('b-final')).status).toBe(415);
      const wrong = await del('b-final', { instanceNameConfirmation: 'OLD-DB' });
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({ code: 'instance_name_confirmation_required', error: 'Enter "old-db" exactly to delete this backup.' });
      expect((await del('b-live', { instanceNameConfirmation: 'live-db' })).status).toBe(409);
      expect((await del('missing', { instanceNameConfirmation: 'old-db' })).status).toBe(404);
      expect(port.deleted).toEqual([]);

      const ok = await del('b-final', { instanceNameConfirmation: 'old-db' });
      expect(ok.status).toBe(202);
      expect(port.deleted).toEqual([{ projectId: 'final-backup-test', backupId: 'b-final' }]);
      const { rows } = await harness.pool.query(
        `SELECT action, outcome, actor FROM audit_log WHERE cloud_target_id = $1 AND action LIKE 'retained_backup_delete%' ORDER BY id`,
        [cloudTargetId]);
      expect(rows).toEqual([
        { action: 'retained_backup_delete_requested', outcome: 'requested', actor: 'you@example.com' },
        { action: 'retained_backup_delete', outcome: 'succeeded', actor: 'you@example.com' },
      ]);
    });
  });
});
