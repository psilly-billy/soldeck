import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { BucketError } from '../packages/core/src';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, buckets, externalResources, runDiscoveryWorker } from '../packages/db/src';
import { admitExternalBucketDelete, runBucketOperation } from '../packages/db/src/bucket-operations';
import { OperationLeaseLostError } from '../packages/db/src/operation-provider-steps';
import { DAY2_OPERATION_QUEUE, day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { bucketAdmin, bucketDeleteRequest, bucketMetadata, objectVersion } from './bucket-fixtures';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
const port = new FakeBucketsAdapter();
const org = bucketAdmin.organizationId;

beforeAll(async () => {
  harness = await createHarness();
  await runOperationsWorker(harness.pool, harness.boss, new FakeDay2OperationsAdapter(), port);
}, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

async function fixture(suffix: string, ...objects: ReturnType<typeof objectVersion>[]) {
  const projectId = `test-buckets-${suffix}`;
  const name = `test-bucket-${suffix}`;
  const metadata = bucketMetadata(name);
  metadata.identity.projectId = projectId;
  port.seedBucket(metadata, objects);
  const target = await harness.targets.register({ projectId, displayName: name, defaultRegion: 'us-central1' });
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
    VALUES ($1, $2, 'bucket', $3, 'US') RETURNING id`, [org, target.id, name]);
  const input = { ...bucketDeleteRequest(name), expectedIdentity: metadata.identity };
  return { id, target, metadata, input, name };
}

/** Admits the deletion of a bucket Soldeck did not create, as `external-resource-deletion.ts` does once every warning was answered. */
async function requestExternalBucketDelete(pool: typeof harness.pool, boss: typeof harness.boss, actor: typeof bucketAdmin, bucketsPort: typeof port,
  id: string, input: unknown) {
  const correlationId = await admitExternalBucketDelete(pool, boss, actor, bucketsPort, id, input, async (client, queue, organizationId, operationId) => {
    await queue.send(DAY2_OPERATION_QUEUE, { organizationId, operationId }, { db: { executeSql: (sql, values) => client.query(sql, values) } });
  });
  return { operation: await day2Operations(pool, boss, actor).getOperation(correlationId), correlationId };
}

const admit = (id: string, input: unknown) =>
  requestExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input);
const listOperation = (id: string) => harness.pool.query('SELECT status, result FROM operations WHERE id = $1', [id])
  .then(({ rows }) => rows[0]);
const waitForStatus = (id: string, status: string) => expect.poll(() => listOperation(id), { timeout: 15_000 })
  .toMatchObject({ status });

test('admission keeps the hard checks (identity, emptiness, retention) and asks once before Soldeck-specific risks', async () => {
  const { id, target, name, input, metadata } = await fixture('admit', objectVersion());
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'bucket aliases' });
  const one = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'critical-one', protectionTier: 'protected' });
  const two = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'critical-two', protectionTier: 'protected' });
  const outsider = { ...bucketAdmin, organizationId: randomUUID() };
  await expect(buckets(harness.pool, outsider, port).detail('external', id))
    .rejects.toMatchObject({ status: 404, code: 'not_found' });
  await expect(requestExternalBucketDelete(harness.pool, harness.boss, outsider, port, id, input))
    .rejects.toMatchObject({ status: 404, code: 'not_found' });
  const read = buckets(harness.pool, bucketAdmin, port);
  expect(await read.detail('external', id)).toMatchObject({
    resourceId: id, bucketName: name, target: { projectId: target.projectId },
    protectedEnvironments: expect.arrayContaining([expect.objectContaining({ id: one.id }), expect.objectContaining({ id: two.id })]),
    capability: { canDelete: true, warnings: [expect.objectContaining({ code: 'protected_environment' })] },
  });
  // Only part of the Protected Environments typed: one warning, asked before anything is recorded.
  const partial = { ...input, emptyBeforeDelete: true, protectedEnvironmentConfirmations: [{ environmentId: one.id, confirmationText: one.name }] };
  await expect(admit(id, partial)).rejects.toMatchObject({
    status: 409, code: 'confirmation_required',
    warnings: [expect.objectContaining({ code: 'protected_environment' }), expect.objectContaining({ code: 'not_empty' })],
  });
  expect((await harness.pool.query('SELECT 1 FROM operations WHERE resource_name = $1', [name])).rowCount).toBe(0);
  const confirmed = { ...input, protectedEnvironmentConfirmations: [one, two].map(({ id: environmentId, name: confirmationText }) => ({ environmentId, confirmationText })) };
  await expect(admit(id, { ...confirmed, expectedIdentity: { ...input.expectedIdentity, projectNumber: '2' } }))
    .rejects.toMatchObject({ code: 'identity_changed' });
  // Google refuses to delete a bucket with objects in it: deleting without emptying stays a hard refusal.
  await expect(admit(id, confirmed)).rejects.toMatchObject({ code: 'bucket_not_empty' });
  port.failures.set('listObjectVersions', [new BucketError('provider_permission_denied', 'Denied.', 403)]);
  await expect(admit(id, confirmed)).rejects.toMatchObject({ code: 'object_listing_unavailable' });
  port.seedBucket({ ...metadata, retentionPolicy: { retentionPeriod: '86400', isLocked: true, effectiveTime: null } });
  await expect(admit(id, confirmed)).rejects.toMatchObject({ code: 'retention_locked' });

  // An Environment that manages the same bucket: an in_use warning, no longer a refusal.
  port.seedBucket(metadata);
  await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
    VALUES ($1, $2, 'bucket', $3, '{}', 'pending')`, [org, one.id, name]);
  expect((await read.detail('external', id)).capability.warnings).toEqual([
    expect.objectContaining({ code: 'in_use', message: expect.stringContaining('An Environment manages this bucket') }),
    expect.objectContaining({ code: 'protected_environment' }),
  ]);
  await expect(admit(id, confirmed)).rejects.toMatchObject({
    code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'in_use' })],
  });
  // No Soldeck role check: a former "viewer" deletes once confirmed; the accepted codes are stored for the worker.
  // The "I know Soldeck did not create this bucket" tick (externalWriteConfirmed) is recorded as its warning code.
  const accepted = await requestExternalBucketDelete(harness.pool, harness.boss, { ...bucketAdmin }, port, id,
    { ...confirmed, confirmOverrides: ['in_use'] });
  const { rows: [stored] } = await harness.pool.query(`SELECT parameters FROM operations WHERE id = $1`, [accepted.correlationId]);
  expect(stored.parameters.authorization).toEqual({
    actor: bucketAdmin.actor, targetId: target.id, confirmedOverrides: ['not_created_by_soldeck', 'in_use'],
    protectedEnvironments: expect.arrayContaining([{ id: one.id, name: one.name }, { id: two.id, name: two.name }]),
  });
  expect(stored.parameters).not.toHaveProperty('confirmOverrides');
  await waitForStatus(accepted.correlationId, 'succeeded');
}, 20_000);

test('a bucket holding Soldeck state is a state_bucket warning; confirmed, it is emptied and deleted', async () => {
  const { id, name, input } = await fixture('state', objectVersion('soldeck/org/env/default.tfstate'), objectVersion('data.csv'));
  const payload = { ...input, emptyBeforeDelete: true };
  await expect(admit(id, payload)).rejects.toMatchObject({
    status: 409, code: 'confirmation_required',
    warnings: [
      expect.objectContaining({ code: 'state_bucket', message: expect.stringContaining('Soldeck') }),
      expect.objectContaining({ code: 'not_empty', message: expect.stringContaining('not empty') }),
    ],
  });
  const accepted = await admit(id, { ...payload, confirmOverrides: ['state_bucket', 'not_empty'] });
  await waitForStatus(accepted.correlationId, 'succeeded');
  expect(port.calls.filter(call => call.bucketName === name && call.method === 'deleteBucket')).toHaveLength(1);
  const { rows: [requested] } = await harness.pool.query(
    `SELECT details FROM audit_log WHERE details->>'operationId' = $1 AND outcome = 'requested'`, [accepted.correlationId]);
  expect(requested.details).toMatchObject({
    authorization: { confirmedOverrides: ['not_created_by_soldeck', 'state_bucket', 'not_empty'] },
    confirmedWarnings: [{ code: 'not_created_by_soldeck' }, { code: 'state_bucket' }, { code: 'not_empty' }],
  });
}, 20_000);

test('emptying a bucket another Environment manages asks both things, each under its own code', async () => {
  const { id, target, name, input } = await fixture('both', objectVersion('data.csv'));
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'bucket both warnings' });
  const environment = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'shared-bucket', protectionTier: 'standard' });
  await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
    VALUES ($1, $2, 'bucket', $3, '{}', 'pending')`, [org, environment.id, name]);
  const payload = { ...input, emptyBeforeDelete: true };
  // Before, both were `in_use` and only the first sentence was shown: the user was never told the files go too.
  await expect(admit(id, payload)).rejects.toMatchObject({
    status: 409, code: 'confirmation_required',
    warnings: [
      expect.objectContaining({ code: 'in_use', message: expect.stringContaining('An Environment manages this bucket') }),
      expect.objectContaining({ code: 'not_empty', message: expect.stringContaining('not empty') }),
    ],
  });
  // Confirming that something else uses it does not confirm deleting its files.
  await expect(admit(id, { ...payload, confirmOverrides: ['in_use'] })).rejects.toMatchObject({
    code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'not_empty' })],
  });
  const accepted = await admit(id, { ...payload, confirmOverrides: ['in_use', 'not_empty'] });
  await waitForStatus(accepted.correlationId, 'succeeded');
}, 20_000);

test('the worker stops when it finds a risk the user did not confirm (Soldeck state appeared after admission)', async () => {
  const { id, name, input, metadata } = await fixture('late');
  const enqueue = vi.fn(async () => {});
  const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input, enqueue);
  port.seedBucket(metadata, [objectVersion('soldeck/org/env/default.tfstate')]);
  const lease = randomUUID();
  await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
    worker_lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE id = $1`, [operationId, lease]);
  const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
  await runBucketOperation(harness.pool, harness.boss, port, { ...operation, operationType: 'bucket_delete' as const }, lease, enqueue);
  expect(await listOperation(operationId)).toMatchObject({ status: 'failed', result: { errorCode: 'confirmation_required' } });
  expect(port.calls.filter(call => call.bucketName === name && call.method.startsWith('delete'))).toHaveLength(0);
}, 20_000);

test('persists batches, reconciles a lost final response and ignores an inventory scan started before deletion', async () => {
  const objects = Array.from({ length: 103 }, (_, index) => objectVersion(`folder/${index}`));
  const { id, target, name, input } = await fixture('recover', ...objects);
  let releaseScan!: () => void;
  let scanStarted!: () => void;
  const started = new Promise<void>(resolve => { scanStarted = resolve; });
  const blocked = new Promise<void>(resolve => { releaseScan = resolve; });
  const { FakeExternalResourceDiscoveryAdapter } = await import('../packages/core/src/fakes/external-resources');
  const inventory = new FakeExternalResourceDiscoveryAdapter();
  inventory.setDiscoveredResources(target, [{ resourceType: 'bucket', nativeName: name, status: 'active', region: 'US', metadata: {} }]);
  const scan = inventory.discoverExternalResources.bind(inventory);
  vi.spyOn(inventory, 'discoverExternalResources').mockImplementation(async cloudTarget => {
    scanStarted();
    await blocked;
    return scan(cloudTarget);
  });
  await runDiscoveryWorker(harness.pool, harness.boss, inventory);
  const discovery = externalResources(harness.pool, harness.boss, bucketAdmin);
  const { discoveryId } = await discovery.requestDiscovery(target.id);
  try {
    await started;
    port.loseDeleteResponse = true;
    const payload = { ...input, emptyBeforeDelete: true, confirmOverrides: ['not_empty'] };
    const [accepted, retry] = await Promise.all([admit(id, payload), admit(id, payload)]);
    expect(accepted.correlationId).toBe(retry.correlationId);
    await expect(admit(id, { ...payload, emptyBeforeDelete: false })).rejects.toMatchObject({ code: 'request_conflict' });
    await expect(admit(id, { ...payload, requestId: randomUUID() })).rejects.toMatchObject({ code: 'resource_busy' });
    await waitForStatus(accepted.correlationId, 'succeeded');
    expect(await listOperation(accepted.correlationId)).toMatchObject({
      result: { phase: 'verifying', deletedGenerationCount: 103, partialDeletion: false, errorCode: null },
    });
    const { rows } = await harness.pool.query('SELECT step_key, state FROM operation_provider_steps WHERE operation_id = $1 ORDER BY step_key',
      [accepted.correlationId]);
    expect(rows).toEqual([{ step_key: 'bucket-batch', state: 'succeeded' }, { step_key: 'bucket-delete', state: 'succeeded' }]);
    expect(port.calls.filter(call => call.bucketName === name && call.method === 'deleteBucket')).toHaveLength(1);
    expect((await admit(id, payload)).correlationId).toBe(accepted.correlationId);
    expect((await harness.pool.query('SELECT outcome FROM audit_log WHERE details->>\'operationId\' = $1 ORDER BY id',
      [accepted.correlationId])).rows).toEqual([{ outcome: 'requested' }, { outcome: 'unknown' }, { outcome: 'succeeded' }]);
  } finally {
    releaseScan();
  }
  await expect.poll(async () => (await discovery.readDiscoveryRun(target.id, discoveryId)).inventory.status,
    { timeout: 10_000 }).toBe('succeeded');
  expect((await harness.pool.query('SELECT id FROM external_resources WHERE cloud_target_id = $1 AND native_name = $2',
    [target.id, name])).rowCount).toBe(0);
}, 30_000);

test('fails on object holds without clearing them or deleting the bucket', async () => {
  const { id, name, input } = await fixture('held', { ...objectVersion(), eventBasedHold: true });
  const accepted = await admit(id, { ...input, emptyBeforeDelete: true, confirmOverrides: ['not_empty'] });
  await waitForStatus(accepted.correlationId, 'failed');
  expect(await listOperation(accepted.correlationId)).toMatchObject({
    result: { deletedGenerationCount: 0, errorCode: 'object_hold' },
  });
  expect(port.calls.filter(call => call.bucketName === name && call.method.startsWith('delete'))).toHaveLength(0);
}, 20_000);

test('checkpoints successful generations before failing a partially completed batch', async () => {
  const versions = [objectVersion('one'), objectVersion('two'), objectVersion('three')];
  const { id, name, input } = await fixture('partial', ...versions);
  port.failures.set('deleteObjectVersion', [new BucketError('provider_permission_denied', 'Denied.', 403)]);
  const accepted = await admit(id, { ...input, emptyBeforeDelete: true, confirmOverrides: ['not_empty'] });
  await waitForStatus(accepted.correlationId, 'failed');
  expect(await listOperation(accepted.correlationId)).toMatchObject({
    result: { errorCode: 'provider_permission_denied', partialDeletion: true, deletedGenerationCount: 2,
      deletedBytes: (2n * BigInt(versions[0].size)).toString() },
  });
  const retained = await port.listObjectVersions({ projectId: input.expectedIdentity.projectId, bucketName: name }, { maxResults: 100 });
  expect(retained.items).toEqual([versions[0]]);
  expect((await harness.pool.query('SELECT id FROM external_resources WHERE id = $1', [id])).rowCount).toBe(1);
}, 20_000);

test('fences a worker with a superseded lease before any provider request', async () => {
  const { id, name, input } = await fixture('lease');
  const enqueue = vi.fn(async () => {});
  const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input, enqueue);
  const lease = randomUUID();
  await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
    worker_lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE id = $1`, [operationId, lease]);
  const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
  const request = { ...operation, operationType: 'bucket_delete' as const };
  const oldCalls = port.calls.length;
  await expect(runBucketOperation(harness.pool, harness.boss, port, request, randomUUID(), enqueue))
    .rejects.toBeInstanceOf(OperationLeaseLostError);
  expect(port.calls).toHaveLength(oldCalls);
  await runBucketOperation(harness.pool, harness.boss, port, request, lease, enqueue);
  expect(await listOperation(operationId)).toMatchObject({ status: 'succeeded' });
  expect(port.calls.filter(call => call.bucketName === name && call.method === 'deleteBucket')).toHaveLength(1);
}, 20_000);

test('reconciliation detects a replacement even when it shares the approved metageneration', async () => {
  const { id, name, input, metadata } = await fixture('replacement');
  const original = port.deleteBucket.bind(port);
  const spy = vi.spyOn(port, 'deleteBucket').mockImplementationOnce(async (...args) => {
    try { await original(...args); } finally {
      port.seedBucket({ ...metadata, identity: { ...metadata.identity, timeCreated: '2025-02-01T00:00:00.123Z' } });
    }
  });
  port.loseDeleteResponse = true;
  try {
    const accepted = await admit(id, input);
    await waitForStatus(accepted.correlationId, 'failed');
    expect(await listOperation(accepted.correlationId)).toMatchObject({ result: { errorCode: 'identity_changed' } });
    expect(port.calls.filter(call => call.bucketName === name && call.method === 'deleteBucket')).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
}, 20_000);

test('the database itself checks bucket delete parameters and allows one active delete per bucket and one per request', async () => {
  const { pool } = harness;
  const projectId = 'test-buckets-constraints';
  const target = await harness.targets.register({ projectId, displayName: 'Buckets', defaultRegion: 'us-central1' });
  const insert = (name: string, type: string, parameters: object, status = 'queued') => pool.query(
    `INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership, cloud_target_id, status, parameters)
     VALUES ($1, $2, $3, $4, 'external', $5, $6, $7)`,
    [org, randomUUID(), name, type, target.id, status, parameters]);
  const request = bucketDeleteRequest('test-bucket-constraints');
  const input = { ...request, expectedIdentity: { ...request.expectedIdentity, projectId }, projectId };
  const name = input.expectedIdentity.bucketName;
  await expect(insert(name, 'bucket_delete', {})).rejects.toMatchObject({ constraint: 'bucket_operation_parameters_check' });
  await expect(insert(name, 'bucket_delete', { ...input, expectedMetageneration: 1 }))
    .rejects.toMatchObject({ constraint: 'bucket_operation_parameters_check' });
  // Other operation types are not held to the bucket parameter shape. The failed status keeps the shared worker away from it.
  await expect(insert(name, 'job_run', {}, 'failed')).resolves.toMatchObject({ rowCount: 1 });
  await expect(insert(name, 'bucket_delete', input, 'awaiting_confirmation')).resolves.toMatchObject({ rowCount: 1 });
  await expect(insert(name, 'bucket_empty_and_delete', { ...input, requestId: randomUUID(), emptyBeforeDelete: true }))
    .rejects.toMatchObject({ constraint: 'operations_active_bucket_unique' });
  await expect(insert(name, 'bucket_delete', input, 'failed'))
    .rejects.toMatchObject({ constraint: 'operations_bucket_request_unique' });
  await expect(insert(name, 'bucket_delete', { ...input, requestId: randomUUID() }, 'succeeded'))
    .resolves.toMatchObject({ rowCount: 1 });
});
