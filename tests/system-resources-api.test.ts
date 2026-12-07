import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeBucketsAdapter } from '../apps/worker/src/gcp-buckets';
import { FakeDay2OperationsAdapter } from '../packages/core/src/operations';
import type { SystemResourceConfig } from '../packages/core/src/system-resources';
import { applications, buckets, DEFAULT_ORGANIZATION_ID, externalResources, resourceAdoption } from '../packages/db/src';
import { admitExternalBucketDelete, runBucketOperation } from '../packages/db/src/bucket-operations';
import { ensureStructuralQueue, managedResources } from '../packages/db/src/managed-resources';
import { day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { bucketAdmin, bucketDeleteRequest, bucketMetadata, objectVersion } from './bucket-fixtures';
import { createHarness } from './harness';

/**
 * Soldeck's own resources (round 17): deleting or emptying one of its buckets is an overridable
 * warning on the server, whatever the UI shows (admission and the worker step re-check against
 * what the user accepted). Adoption refusals (B1) are further down. IAM warnings are in
 * iam.test.ts and iam-member-access.test.ts.
 */
let harness: Awaited<ReturnType<typeof createHarness>>;
const port = new FakeBucketsAdapter();
const org = bucketAdmin.organizationId;
/** Adoption of one of Soldeck's own resources asks first (B1's resource-adoption.ts). */
const SYSTEM = { status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'system_resource' })] };

function configFor(stateBucket: string | null): SystemResourceConfig {
  return {
    stateBucket, githubSourceBucket: null, artifactRepository: 'soldeck', serviceAccountIds: ['soldeck-operator'],
    githubWebhookServices: ['soldeck-github-webhook'],
  };
}

beforeAll(async () => {
  harness = await createHarness();
  await runOperationsWorker(harness.pool, harness.boss, new FakeDay2OperationsAdapter(), port);
}, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

async function bucketFixture(suffix: string, labels: Record<string, string> = {}) {
  const projectId = `test-system-${suffix}`;
  const name = `test-system-bucket-${suffix}`;
  const metadata = { ...bucketMetadata(name), labels };
  metadata.identity.projectId = projectId;
  port.seedBucket(metadata, [objectVersion()]);
  const target = await harness.targets.register({ projectId, displayName: name, defaultRegion: 'us-central1' });
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
    VALUES ($1, $2, 'bucket', $3, 'US') RETURNING id`, [org, target.id, name]);
  const input = { ...bucketDeleteRequest(name), expectedIdentity: metadata.identity, emptyBeforeDelete: true };
  return { id, target, name, input };
}

const operationsFor = (resourceId: string) =>
  harness.pool.query('SELECT id FROM operations WHERE resource_id = $1', [resourceId]).then(({ rows }) => rows.length);

test('the state bucket: the detail lists the warning, admission asks first and proceeds once confirmed', async () => {
  const { id, name, input, target } = await bucketFixture('state');
  const config = configFor(name);
  const detail = await buckets(harness.pool, bucketAdmin, port, config).detail('external', id);
  expect(detail.system).toMatchObject({ role: 'state_bucket', label: 'Soldeck system' });
  const stateWarning = {
    code: 'state_bucket',
    message: `Soldeck keeps its record of what it created in ${target.projectId} here. Without it Soldeck no longer knows what it manages there.`,
  };
  expect(detail.capability).toMatchObject({ canDelete: true, code: 'soldeck_system_resource', warnings: [stateWarning] });

  const enqueue = vi.fn(async () => {});
  const calls = port.calls.length;
  await expect(admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input, enqueue, config))
    .rejects.toMatchObject({ status: 409, code: 'confirmation_required', warnings: [stateWarning, expect.objectContaining({ code: 'in_use' })] });
  await expect(admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id,
    { ...input, confirmOverrides: ['in_use'] }, enqueue, config)).rejects.toMatchObject({ code: 'confirmation_required', warnings: [stateWarning] });
  expect(enqueue).not.toHaveBeenCalled();
  expect(await operationsFor(id)).toBe(0);
  // Nothing that could change the bucket was called while asking.
  expect(port.calls.slice(calls).some(call => /delete/i.test(call.method))).toBe(false);

  const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id,
    { ...input, confirmOverrides: ['state_bucket', 'in_use'] }, enqueue, config);
  expect(enqueue).toHaveBeenCalledTimes(1);
  const { rows: [operation] } = await harness.pool.query('SELECT parameters FROM operations WHERE id = $1', [operationId]);
  expect(operation.parameters.authorization.confirmedOverrides).toEqual(['not_created_by_soldeck', 'state_bucket', 'in_use']);
}, 20_000);

test('a bucket whose live labels mark it as part of Soldeck is a system_resource warning', async () => {
  const { id, input } = await bucketFixture('labelled', { 'soldeck-system': 'true' });
  const enqueue = vi.fn(async () => {});
  await expect(admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input, enqueue, configFor(null)))
    .rejects.toMatchObject({ code: 'confirmation_required', warnings: [
      expect.objectContaining({ code: 'system_resource', message: expect.stringContaining('This is part of Soldeck.') }),
      expect.objectContaining({ code: 'in_use' }),
    ] });
  expect(enqueue).not.toHaveBeenCalled();
  expect(await operationsFor(id)).toBe(0);
  await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id,
    { ...input, confirmOverrides: ['system_resource', 'in_use'] }, enqueue, configFor(null));
  expect(enqueue).toHaveBeenCalledTimes(1);
}, 20_000);

test('the worker step stops a queued delete when the bucket has since become a system resource the user did not accept', async () => {
  const { id, name, input } = await bucketFixture('worker');
  const enqueue = vi.fn(async () => {});
  const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id,
    { ...input, confirmOverrides: ['in_use'] }, enqueue, configFor(null));
  const lease = randomUUID();
  await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
    worker_lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE id = $1`, [operationId, lease]);
  const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
  const calls = port.calls.length;
  await runBucketOperation(harness.pool, harness.boss, port, { ...operation, operationType: 'bucket_empty_and_delete' as const },
    lease, enqueue, configFor(name)).catch(() => undefined);
  const { rows: [row] } = await harness.pool.query('SELECT status, result FROM operations WHERE id = $1', [operationId]);
  expect(row).toMatchObject({ status: 'failed', result: { errorCode: 'confirmation_required' } });
  expect(port.calls.slice(calls).filter(call => call.bucketName === name && /delete/i.test(call.method))).toHaveLength(0);
}, 20_000);

test('adoption asks before taking a resource labelled as a Soldeck system resource', async () => {
  const target = await harness.targets.register({ projectId: 'test-system-adopt', displayName: 'Adopt', defaultRegion: 'us-central1' });
  const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const application = await app.createApplication({ name: 'System adopt' });
  const environment = await app.createEnvironment(application.id, { name: 'system-adopt', protectionTier: 'standard', cloudTargetId: target.id });
  const { rows: [external] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
    (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
    VALUES ($1, $2, 'service', 'soldeck-github-webhook', 'us-central1', $3) RETURNING id`,
  [DEFAULT_ORGANIZATION_ID, target.id, { labels: { 'soldeck-system': 'true' } }]);
  const operator = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'operator@example.test' } as const;
  await expect(resourceAdoption(harness.pool, harness.boss, operator).adopt(external.id, randomUUID(), environment.id))
    .rejects.toMatchObject(SYSTEM);
  const { rowCount } = await harness.pool.query('SELECT 1 FROM resource_ownership_changes WHERE external_resource_id = $1', [external.id]);
  expect(rowCount).toBe(0);
}, 20_000);

test('the unlabelled GitHub webhook service is listed as a system resource and adoption asks first, by name', async () => {
  const target = await harness.targets.register({ projectId: 'test-system-webhook', displayName: 'Webhook', defaultRegion: 'us-central1' });
  const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const application = await app.createApplication({ name: 'Webhook adopt' });
  const environment = await app.createEnvironment(application.id, { name: 'webhook-adopt', protectionTier: 'standard', cloudTargetId: target.id });
  const { rows: [webhook, lookalike] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
    (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
    VALUES ($1, $2, 'service', 'soldeck-github-webhook', 'us-central1', '{}'),
           ($1, $2, 'service', 'soldeck-github-webhook-2', 'us-central1', '{}') RETURNING id`,
  [DEFAULT_ORGANIZATION_ID, target.id]);
  // The listing reads the configuration from the environment: the default webhook name applies.
  const listed = await externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID).listForCloudTarget(target.id);
  expect(listed.find(row => row.id === webhook.id)?.system).toMatchObject({ role: 'webhook_service', label: 'Soldeck system' });
  expect(listed.find(row => row.id === lookalike.id)?.system).toBeUndefined();

  const operator = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'operator@example.test' } as const;
  await expect(resourceAdoption(harness.pool, harness.boss, operator, configFor(null)).adopt(webhook.id, randomUUID(), environment.id))
    .rejects.toMatchObject(SYSTEM);
  const { rowCount } = await harness.pool.query('SELECT 1 FROM resource_ownership_changes WHERE external_resource_id = $1', [webhook.id]);
  expect(rowCount).toBe(0);
}, 20_000);

test('a new service may take the webhook receiver name only outside the project that hosts the receiver', async () => {
  await ensureStructuralQueue(harness.boss);
  vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_PROJECT', 'test-hook-host');
  try {
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: 'Webhook name' });
    async function environmentIn(projectId: string) {
      const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
      const environment = await app.createEnvironment(application.id, { name: projectId, protectionTier: 'standard', cloudTargetId: target.id });
      return { target, environment };
    }
    const spec = {
      name: 'soldeck-github-webhook', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'private',
    };
    const resources = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);

    // The configured receiver project: asks first (it would replace the receiver), before anything is recorded.
    const host = await environmentIn('test-hook-host');
    await expect(resources.upsertService(host.environment.id, spec)).rejects.toMatchObject({
      code: 'confirmation_required', message: expect.stringContaining('replaces it'),
    });
    // A Blueprint naming its service that way is not blocked: launching it asks the same question.
    const blueprint = { blueprintId: 'webhook-receiver', params: { stackPrefix: 'soldeck-github' } };
    const signedIn = managedResources(harness.pool, harness.boss, { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'someone@example.test' });
    await expect(signedIn.previewBlueprint(host.environment.id, blueprint)).resolves.toMatchObject({ canLaunch: true, blockers: [] });
    const launch = { ...blueprint, requestId: randomUUID(), confirmPublicAccess: true };
    await expect(signedIn.launchBlueprint(host.environment.id, launch)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'system_resource', message: expect.stringContaining('replaces it') })],
    });
    expect(await resources.listForEnvironment(host.environment.id)).toHaveLength(0);
    const launched = await signedIn.launchBlueprint(host.environment.id, { ...launch, confirmOverrides: ['system_resource'] });
    expect(launched.resources.map(resource => resource.name)).toContain('soldeck-github-webhook');
    const { rows: [audit] } = await harness.pool.query(`SELECT details FROM audit_log WHERE action = 'blueprint_launch'
      AND details->>'launchId' = $1`, [launched.launchId]);
    expect(audit.details).toMatchObject({ acceptedOverrides: ['system_resource'] });

    // Any other project: the name is an ordinary service name.
    const other = await environmentIn('test-hook-other');
    await expect(resources.upsertService(other.environment.id, spec)).resolves.toMatchObject({ resource: { name: 'soldeck-github-webhook' } });

    // A project where discovery found the receiver: asks there too.
    const found = await environmentIn('test-hook-found');
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'service', 'soldeck-github-webhook', 'europe-west1', '{}')`, [DEFAULT_ORGANIZATION_ID, found.target.id]);
    await expect(resources.upsertService(found.environment.id, spec)).rejects.toMatchObject({ code: 'confirmation_required' });

    // Receiver project not configured and not found: allowed everywhere.
    vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_PROJECT', '');
    const unknown = await environmentIn('test-hook-unknown');
    await expect(resources.upsertService(unknown.environment.id, spec)).resolves.toMatchObject({ resource: { name: 'soldeck-github-webhook' } });
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);
