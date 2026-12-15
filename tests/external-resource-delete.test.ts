/**
 * A resource Soldeck did not create can be deleted from Soldeck. The server asks first
 * (one 409 with every warning), wants the typed name and, for a database, the backup choice, then
 * deletes it through the Google API as the signed-in account, as a tracked operation. No real GCP:
 * the Google side is `FakeGoogleResourceDeletionAdapter` / `FakeBucketsAdapter`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { deleteExternalResource, previewExternalResourceDelete } from '../apps/web/src/external-resources-api';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import {
  GoogleResourceDeletionError, NOT_CREATED_BY_SOLDECK_MESSAGE,
  type ExternalResourceType,
} from '../packages/core/src/external-resources';
import { FakeGoogleResourceDeletionAdapter } from '../packages/core/src/fakes/external-resources';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { OVERRIDE_CODES } from '../packages/core/src/overrides';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { getExternalResourceDeletion, runOperationsWorker } from '../packages/db/src/operations';
import { bucketMetadata, objectVersion } from './bucket-fixtures';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
const google = new FakeGoogleResourceDeletionAdapter();
const storage = new FakeBucketsAdapter();
const org = DEFAULT_ORGANIZATION_ID;

beforeAll(async () => {
  harness = await createHarness();
  await runOperationsWorker(harness.pool, harness.boss, new FakeDay2OperationsAdapter(), storage, undefined, google);
});
afterAll(async () => { await harness?.close(); });

const get = async (actor: Parameters<typeof getExternalResourceDeletion>[2]) =>
  getExternalResourceDeletion(harness.pool, harness.boss, actor, storage);

async function project(suffix: string) {
  return harness.targets.register({ projectId: `ext-delete-${suffix}`, displayName: `Project ${suffix}`, defaultRegion: 'us-central1' });
}

async function resource(target: { id: string }, type: ExternalResourceType, name: string, metadata: object = {},
  region = type === 'database' || type === 'service' || type === 'job' ? 'us-central1' : 'global') {
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata)
    VALUES ($1, $2, $3, $4, $5, 'active', $6) RETURNING id`, [org, target.id, type, name, region, metadata]);
  return id;
}

const send = (id: string, body?: unknown) => deleteExternalResource(id, new Request(`http://localhost/api/external-resources/${id}/delete`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}), get);
const preview = (id: string) => previewExternalResourceDelete(id, new Request(`http://localhost/api/external-resources/${id}/delete`), get);

const codes = (body: { warnings?: { code: string }[] }) => (body.warnings ?? []).map(warning => warning.code);
const operation = (id: string) => harness.pool.query(
  'SELECT status, result, error_message AS "errorMessage", operation_type AS "operationType", parameters, logs FROM operations WHERE id = $1', [id])
  .then(({ rows }) => rows[0]);
const finished = (id: string, status: 'succeeded' | 'failed') =>
  expect.poll(() => operation(id), { timeout: WAIT_TIME_MS }).toMatchObject({ status });
const stored = (id: string) => harness.pool.query('SELECT 1 FROM external_resources WHERE id = $1', [id]).then(result => result.rowCount);
const auditOf = (operationId: string) => harness.pool.query<{ actor: string; action: string; outcome: string; details: Record<string, unknown> }>(
  `SELECT actor, action, outcome, details FROM audit_log WHERE details->>'operationId' = $1 ORDER BY id`, [operationId])
  .then(({ rows }) => rows);
const callsFor = (name: string) => google.calls.filter(call => call.nativeName === name);

test('the new warning code is registered', () => {
  expect(OVERRIDE_CODES).toContain('not_created_by_soldeck');
});

describe.each([
  ['service', 'legacy-api', 'us-central1'],
  ['job', 'nightly-export', 'us-central1'],
  ['secret', 'stripe-key', 'global'],
] as const)('deleting an external %s', (type, name, region) => {
  test('bare request is asked, a wrong name is refused, a confirmed request deletes exactly that resource', async () => {
    const target = await project(type);
    const id = await resource(target, type, name);
    const other = await resource(target, type, `${name}-other`);

    const bare = await send(id);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({
      code: 'confirmation_required', warnings: [{ code: 'not_created_by_soldeck', message: NOT_CREATED_BY_SOLDECK_MESSAGE }],
    });
    // Confirming the warning is not enough: the typed name is still required.
    const unnamed = await send(id, { confirmOverrides: ['not_created_by_soldeck'] });
    expect(unnamed.status).toBe(400);
    expect(await unnamed.json()).toMatchObject({ code: 'name_confirmation_required' });
    const wrong = await send(id, { nameConfirmation: `${name}-other`, confirmOverrides: ['not_created_by_soldeck'] });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: 'name_confirmation_required', error: `Enter "${name}" exactly to delete this ${type}.` });
    // The right name without the confirmation is asked again.
    expect((await send(id, { nameConfirmation: name })).status).toBe(409);
    expect((await harness.pool.query('SELECT 1 FROM operations WHERE resource_id = $1', [id])).rowCount).toBe(0);
    expect(callsFor(name)).toEqual([]);

    const accepted = await send(id, { nameConfirmation: name, confirmOverrides: ['not_created_by_soldeck'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    expect(started).toMatchObject({
      operationType: 'external_resource_delete', ownership: 'external', resourceId: id, resourceName: name,
      startedBy: { kind: 'operator', name: 'you@example.com' },
    });
    await finished(started.id, 'succeeded');

    // Exactly one delete, for exactly this resource, with no service account in between.
    expect(callsFor(name)).toEqual([{ projectId: target.projectId, resourceType: type, nativeName: name, region }]);
    expect(callsFor(`${name}-other`)).toEqual([]);
    expect(await operation(started.id)).toMatchObject({
      result: { deleted: { resourceType: type, name, region, projectId: target.projectId }, alreadyGone: false, finalBackup: null },
      logs: [`Deleted ${name}.`],
    });
    // Gone from Soldeck's lists without waiting for the next sync; the neighbour is untouched.
    expect(await stored(id)).toBe(0);
    expect(await stored(other)).toBe(1);

    expect(await auditOf(started.id)).toMatchObject([
      { actor: 'you@example.com', action: 'external_resource_delete', outcome: 'requested', details: {
        resourceType: type, resourceName: name, projectId: target.projectId, acceptedOverrides: ['not_created_by_soldeck'],
        confirmedWarnings: [{ code: 'not_created_by_soldeck' }],
      } },
      { actor: 'operations worker', action: 'external_resource_delete', outcome: 'succeeded', details: {
        deleted: { resourceType: type, name }, alreadyGone: false, acceptedOverrides: ['not_created_by_soldeck'],
      } },
    ]);
  });
});

describe('deleting an external database', () => {
  test('needs the backup choice; keeping a final backup is passed to Google and recorded', async () => {
    const target = await project('db-keep');
    const id = await resource(target, 'database', 'orders-db', { databaseVersion: 'POSTGRES_16' });
    expect(codes(await (await send(id)).json())).toEqual(['not_created_by_soldeck']);
    const noChoice = await send(id, { nameConfirmation: 'orders-db', confirmOverrides: ['not_created_by_soldeck'] });
    expect(noChoice.status).toBe(400);
    expect(await noChoice.json()).toMatchObject({ code: 'backup_choice_required' });
    const badDays = await send(id, { nameConfirmation: 'orders-db', backup: { mode: 'final_backup', retentionDays: 0 }, confirmOverrides: ['not_created_by_soldeck'] });
    expect(badDays.status).toBe(400);
    expect(await badDays.json()).toMatchObject({ code: 'invalid_backup_choice' });
    expect(callsFor('orders-db')).toEqual([]);

    const accepted = await send(id, {
      nameConfirmation: 'orders-db', backup: { mode: 'final_backup', retentionDays: 30 }, confirmOverrides: ['not_created_by_soldeck'],
    });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    expect(started.previewSummary).toContain('A final backup of orders-db is kept for 30 days');
    await finished(started.id, 'succeeded');
    expect(callsFor('orders-db')).toEqual([{
      projectId: target.projectId, resourceType: 'database', nativeName: 'orders-db', region: 'us-central1',
      backup: { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false },
    }]);
    expect((await operation(started.id)).result).toMatchObject({ finalBackup: { retentionDays: 30, keepExistingBackups: false } });
    expect(await stored(id)).toBe(0);
    const audit = await auditOf(started.id);
    expect(audit.at(-1)).toMatchObject({ outcome: 'succeeded', details: {
      databaseBackup: { mode: 'final_backup', retentionDays: 30 }, finalBackup: { retentionDays: 30 },
    } });
  });

  test('skipping the final backup is one more warning, then Google is told to take none', async () => {
    const target = await project('db-skip');
    const id = await resource(target, 'database', 'scratch-db');
    const asked = await send(id, { nameConfirmation: 'scratch-db', backup: { mode: 'none' }, confirmOverrides: ['not_created_by_soldeck'] });
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ warnings: [{
      code: 'skip_safety_step', message: 'scratch-db is deleted without a final backup. Its data and all of its backups are gone for good.',
    }] });
    // Both together in one answer when neither was confirmed.
    expect(codes(await (await send(id, { nameConfirmation: 'scratch-db', backup: { mode: 'none' } })).json()))
      .toEqual(['not_created_by_soldeck', 'skip_safety_step']);
    expect(callsFor('scratch-db')).toEqual([]);

    const accepted = await send(id, {
      nameConfirmation: 'scratch-db', backup: { mode: 'none' }, confirmOverrides: ['not_created_by_soldeck', 'skip_safety_step'],
    });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    await finished(started.id, 'succeeded');
    expect(callsFor('scratch-db')).toEqual([expect.objectContaining({ nativeName: 'scratch-db', backup: { mode: 'none' } })]);
    expect((await operation(started.id)).result).toMatchObject({ finalBackup: null });
    expect((await auditOf(started.id))[0]).toMatchObject({ details: {
      acceptedOverrides: ['not_created_by_soldeck', 'skip_safety_step'], databaseBackup: { mode: 'none' },
    } });
  });

  test('a read replica is deleted without a backup choice; deletion protection is shown, not switched off', async () => {
    const target = await project('db-replica');
    const replica = await resource(target, 'database', 'orders-db-r1', { masterInstanceName: `${target.projectId}:orders-db` });
    const guarded = await resource(target, 'database', 'guarded-db', { deletionProtection: true });
    expect(await (await preview(replica)).json()).toMatchObject({ database: { replicaOf: 'orders-db', deletionProtection: false } });
    expect(await (await preview(guarded)).json()).toMatchObject({
      permission: 'cloudsql.instances.delete', blocker: null, database: { replicaOf: null, deletionProtection: true },
    });
    const accepted = await send(replica, { nameConfirmation: 'orders-db-r1', confirmOverrides: ['not_created_by_soldeck'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    await finished(started.id, 'succeeded');
    expect(callsFor('orders-db-r1')).toEqual([expect.objectContaining({ nativeName: 'orders-db-r1', replicaOf: 'orders-db' })]);

    // Google's deletion protection is Google's answer: the operation fails with it and nothing is removed.
    google.failures.push(new GoogleResourceDeletionError('refused',
      'Deletion protection is on for guarded-db in Google Cloud, so Google will not delete it.'));
    const refused = await send(guarded, {
      nameConfirmation: 'guarded-db', backup: { mode: 'final_backup', retentionDays: 7 }, confirmOverrides: ['not_created_by_soldeck'],
    });
    const { operation: failing } = await refused.json();
    await finished(failing.id, 'failed');
    expect(await operation(failing.id)).toMatchObject({ errorMessage: expect.stringContaining('Deletion protection is on for guarded-db') });
    expect(await stored(guarded)).toBe(1);
  });
});

describe('deleting an external bucket', () => {
  async function bucket(suffix: string, ...objects: ReturnType<typeof objectVersion>[]) {
    const target = await project(`bucket-${suffix}`);
    const name = `ext-delete-bucket-${suffix}`;
    const metadata = bucketMetadata(name);
    metadata.identity.projectId = target.projectId;
    storage.seedBucket(metadata, objects);
    return { target, name, id: await resource(target, 'bucket', name, {}, 'US') };
  }
  const deletes = (name: string) => storage.calls.filter(call => call.bucketName === name && call.method === 'deleteBucket');

  test('an empty bucket: asked, typed name, then one bucket delete', async () => {
    const { id, name } = await bucket('empty');
    expect(await (await preview(id)).json()).toMatchObject({
      permission: 'storage.buckets.delete', warnings: [{ code: 'not_created_by_soldeck' }],
      bucket: { objects: { hasObjects: false, sampledObjectCount: 0 }, retentionLocked: false },
    });
    const bare = await send(id);
    expect(bare.status).toBe(409);
    expect(codes(await bare.json())).toEqual(['not_created_by_soldeck']);
    const wrong = await send(id, { nameConfirmation: 'something-else', confirmOverrides: ['not_created_by_soldeck'] });
    expect(wrong.status).toBe(400);
    expect(deletes(name)).toEqual([]);

    const accepted = await send(id, { nameConfirmation: name, confirmOverrides: ['not_created_by_soldeck'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    expect(started.operationType).toBe('bucket_delete');
    await finished(started.id, 'succeeded');
    expect(deletes(name)).toHaveLength(1);
    expect(await stored(id)).toBe(0);
    expect((await auditOf(started.id))[0]).toMatchObject({ action: 'bucket_delete', outcome: 'requested', details: {
      authorization: { confirmedOverrides: ['not_created_by_soldeck'] },
    } });
  });

  test('a bucket with objects is never emptied implicitly: the flag and its own confirmation are both needed', async () => {
    const { id, name } = await bucket('full', objectVersion('a.txt', '1'), objectVersion('b.txt', '2'));
    expect(await (await preview(id)).json()).toMatchObject({ bucket: { objects: { hasObjects: true, sampledObjectCount: 2 } } });

    const withoutFlag = await send(id, { nameConfirmation: name, confirmOverrides: ['not_created_by_soldeck'] });
    expect(withoutFlag.status).toBe(409);
    expect(await withoutFlag.json()).toMatchObject({
      code: 'bucket_not_empty', error: 'This bucket has objects in it. To delete the bucket, also choose to delete everything in it.',
    });
    // The flag alone is asked about (a separate confirmation from "Soldeck didn't create this").
    const flagOnly = await send(id, { nameConfirmation: name, deleteObjects: true, confirmOverrides: ['not_created_by_soldeck'] });
    expect(flagOnly.status).toBe(409);
    expect(await flagOnly.json()).toMatchObject({ code: 'confirmation_required', warnings: [{
      code: 'not_empty', message: 'This bucket is not empty. Emptying it deletes every object in it, older versions included.',
    }] });
    expect(storage.calls.filter(call => call.bucketName === name && call.method === 'deleteObjectVersion')).toEqual([]);
    expect(deletes(name)).toEqual([]);

    // `in_use` ("something else uses this") does not confirm emptying it: a client must name `not_empty`.
    const wrongCode = await send(id, { nameConfirmation: name, deleteObjects: true, confirmOverrides: ['not_created_by_soldeck', 'in_use'] });
    expect(wrongCode.status).toBe(409);
    expect(await wrongCode.json()).toMatchObject({ code: 'confirmation_required', warnings: [{ code: 'not_empty' }] });
    const accepted = await send(id, { nameConfirmation: name, deleteObjects: true, confirmOverrides: ['not_created_by_soldeck', 'not_empty'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    expect(started.operationType).toBe('bucket_empty_and_delete');
    await finished(started.id, 'succeeded');
    expect(storage.calls.filter(call => call.bucketName === name && call.method === 'deleteObjectVersion')).toHaveLength(2);
    expect(deletes(name)).toHaveLength(1);
    expect((await operation(started.id)).result).toMatchObject({ deletedGenerationCount: 2 });
    expect(await stored(id)).toBe(0);
  });
});

test('every warning that applies is collected into one answer, and the other install is named', async () => {
  const target = await project('warnings');
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'ext delete warnings' });
  const prod = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'prod', protectionTier: 'protected' });
  // Soldeck's own webhook receiver, labelled by another Soldeck install.
  const receiver = await resource(target, 'service', 'soldeck-github-webhook', {
    soldeckInstall: 'other', labels: { 'managed-by': 'soldeck', 'soldeck-env': '11111111-1111-4111-8111-111111111111' },
  });
  const asked = await send(receiver);
  expect(asked.status).toBe(409);
  const body = await asked.json();
  expect(codes(body)).toEqual(['not_created_by_soldeck', 'system_resource', 'protected_environment']);
  expect(body.warnings[0].message).toBe(`${NOT_CREATED_BY_SOLDECK_MESSAGE} Another Soldeck install manages it, so deleting it here can break what that install runs.`);
  expect(body.warnings[1].message).toContain('This is part of Soldeck.');
  expect(body.warnings[2].message).toContain('prod');
  expect(codes(await (await preview(receiver)).json())).toEqual(['not_created_by_soldeck', 'system_resource', 'protected_environment']);

  // A database a Soldeck service is bound to: in_use, naming the service.
  const database = await resource(target, 'database', 'shared-db');
  await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
    VALUES ($1, $2, 'service', 'checkout', $3, 'pending')`, [org, prod.id, { externalDatabaseIds: [database] }]);
  const inUse = await (await send(database)).json();
  expect(codes(inUse)).toEqual(['not_created_by_soldeck', 'in_use', 'protected_environment']);
  expect(inUse.warnings[1].message).toBe('checkout uses this database. Deleting it breaks it.');

  // Deleting something another install holds is the user's call once confirmed (the worker does not refuse it).
  const accepted = await send(receiver, {
    nameConfirmation: 'soldeck-github-webhook', confirmOverrides: ['not_created_by_soldeck', 'system_resource', 'protected_environment'],
  });
  expect(accepted.status).toBe(202);
  const { operation: started } = await accepted.json();
  await finished(started.id, 'succeeded');
  expect(callsFor('soldeck-github-webhook')).toHaveLength(1);
  expect((await auditOf(started.id))[0].details).toMatchObject({
    acceptedOverrides: ['not_created_by_soldeck', 'system_resource', 'protected_environment'],
  });
});

test('a Google refusal (403) fails the operation with Google\'s reason and keeps the record', async () => {
  const target = await project('denied');
  const id = await resource(target, 'service', 'locked-api');
  const reason = `Your Google account doesn't have run.services.delete on projects/${target.projectId}/locations/us-central1/services/locked-api.`;
  google.failures.push(new GoogleResourceDeletionError('permission_denied', reason));
  const accepted = await send(id, { nameConfirmation: 'locked-api', confirmOverrides: ['not_created_by_soldeck'] });
  const { operation: started } = await accepted.json();
  await finished(started.id, 'failed');
  expect(await operation(started.id)).toMatchObject({ errorMessage: reason, result: null });
  expect(await stored(id)).toBe(1);
  expect((await auditOf(started.id)).at(-1)).toMatchObject({ outcome: 'failed', details: { errorMessage: reason, resourceName: 'locked-api' } });

  // The same resource can be deleted again afterwards (nothing is left locked).
  const again = await send(id, { nameConfirmation: 'locked-api', confirmOverrides: ['not_created_by_soldeck'] });
  expect(again.status).toBe(202);
  await finished((await again.json()).operation.id, 'succeeded');
  expect(await stored(id)).toBe(0);
});

test('one change at a time, unknown ids and unknown fields', async () => {
  const target = await project('guards');
  const id = await resource(target, 'secret', 'busy-secret');
  // A deletion that is still queued (no worker job): a second request is refused, not asked.
  await harness.pool.query(`INSERT INTO operations
    (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters)
    VALUES ($1, 'external_resource_delete', 'external', $2, 'busy-secret', $3, 'awaiting_confirmation', $4)`,
  [org, id, target.id, { projectId: target.projectId, resourceType: 'secret', region: 'global', nameConfirmation: 'busy-secret' }]);
  expect(await (await preview(id)).json()).toMatchObject({ blocker: { code: 'resource_busy' } });
  const busy = await send(id, { nameConfirmation: 'busy-secret', confirmOverrides: ['not_created_by_soldeck'] });
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({ code: 'resource_busy', error: 'Another operation is already running on busy-secret. Wait for it to finish.' });

  expect((await send('00000000-0000-4000-8000-000000000000', {})).status).toBe(404);
  expect((await send('not-a-uuid')).status).toBe(404);
  const other = await resource(target, 'secret', 'plain-secret');
  const unknown = await send(other, { nameConfirmation: 'plain-secret', force: true });
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ code: 'invalid_request' });
  expect(callsFor('plain-secret')).toEqual([]);
});

test('migration 052: the database refuses a malformed or duplicate deletion on its own', async () => {
  expect((await harness.pool.query('SELECT 1 FROM soldeck_migrations WHERE version = 53')).rowCount).toBe(1);
  const target = await project('migration');
  const insert = (resourceId: string, name: string, parameters: object, status = 'queued') => harness.pool.query(`INSERT INTO operations
    (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters)
    VALUES ($1, 'external_resource_delete', 'external', $2, $3, $4, $5, $6)`, [org, resourceId, name, target.id, status, parameters]);
  const id = await resource(target, 'database', 'm-db');
  const base = { projectId: target.projectId, resourceType: 'database', region: 'us-central1', nameConfirmation: 'm-db' };
  const refused = { constraint: 'external_resource_delete_parameters_check' };
  await expect(insert(id, 'm-db', {})).rejects.toMatchObject(refused);
  // A database without a backup choice, a name that was not typed, a kind this operation does not delete.
  await expect(insert(id, 'm-db', base)).rejects.toMatchObject(refused);
  await expect(insert(id, 'm-db', { ...base, backup: { mode: 'none' }, nameConfirmation: 'other' })).rejects.toMatchObject(refused);
  await expect(insert(id, 'm-db', { ...base, resourceType: 'bucket' })).rejects.toMatchObject(refused);
  await expect(insert(id, 'm-db', { ...base, replicaOf: 'main-db' }, 'failed')).resolves.toMatchObject({ rowCount: 1 });
  await expect(insert(id, 'm-db', { ...base, backup: { mode: 'none' } }, 'awaiting_confirmation')).resolves.toMatchObject({ rowCount: 1 });
  // One deletion of a resource at a time; a finished one does not count.
  await expect(insert(id, 'm-db', { ...base, backup: { mode: 'none' } }, 'awaiting_confirmation'))
    .rejects.toMatchObject({ constraint: 'operations_active_external_resource_delete' });
  await expect(insert(id, 'm-db', { ...base, backup: { mode: 'none' } }, 'succeeded')).resolves.toMatchObject({ rowCount: 1 });
});
