import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { FakeResourceAdoptionAdapter } from '../apps/worker/src/fakes/resource-adoption-adapter';
import { runResourceAdoptionWorker } from '../apps/worker/src/resource-adoption-worker';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, resourceAdoption } from '../packages/db/src/index';
import type { OwnershipChangeStatus } from '../packages/core/src/resource-adoption';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const org = DEFAULT_ORGANIZATION_ID;
const operator = { organizationId: org, actor: 'operator@example.test' } as const;
const admin = { ...operator, actor: 'admin@example.test' } as const;
const adapter = new FakeResourceAdoptionAdapter();
let harness: Awaited<ReturnType<typeof createHarness>>;
let target: string;

beforeAll(async () => {
  harness = await createHarness();
  target = (await harness.targets.register({
    projectId: 'adoption-test', displayName: 'Adoption', defaultRegion: 'us-central1',
  })).id;
  await runResourceAdoptionWorker(harness.pool, harness.boss, adapter);
});
afterAll(async () => { await harness?.close(); });

async function setup(name: string, protectionTier = 'standard') {
  const app = applications(harness.pool, org);
  const application = await app.createApplication({ name: 'App ' + name });
  const environment = await app.createEnvironment(application.id, { name, protectionTier, cloudTargetId: target });
  const { rows: [external] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
    (organization_id, cloud_target_id, resource_type, native_name, region) VALUES ($1,$2,'service',$3,'us-central1') RETURNING id`,
  [org, target, name]);
  const service = resourceAdoption(harness.pool, harness.boss, operator);
  const administrator = resourceAdoption(harness.pool, harness.boss, admin);
  async function wait(id: string, status: OwnershipChangeStatus) {
    await expect.poll(async () => (await service.read(id)).status, { timeout: WAIT_TIME_MS }).toBe(status);
    return service.read(id);
  }
  return { environment, external, service, administrator, wait };
}

it('imports only after confirmation, releases and reuses the tombstone', async () => {
  const { environment, external, service, wait } = await setup('web');
  const requestId = randomUUID();
  const first = await service.adopt(external.id, requestId, environment.id);
  expect((await service.adopt(external.id, requestId, environment.id)).id).toBe(first.id);
  await expect(service.release(external.id, requestId)).rejects.toMatchObject({ status: 409 });
  const planned = await wait(first.id, 'awaiting_confirmation');
  expect(planned.preview).toMatchObject({ imports: 1, forgets: 0, canConfirm: true, diff: { toCreate: 0, toUpdate: 0, toDestroy: 0 } });
  const resources = managedResources(harness.pool, harness.boss, operator);
  expect(await resources.listForEnvironment(environment.id)).toEqual([]);
  await expect(resources.upsertService(environment.id, planned.preview?.spec)).rejects.toThrow('active ownership change');
  await service.transition(first.id, 'confirm', { previewDigest: planned.previewDigest! });
  await wait(first.id, 'succeeded');
  expect(await resources.listForEnvironment(environment.id)).toMatchObject([{ id: first.managedResourceId, capabilities: { canRelease: true } }]);
  await expect(resources.removeService(environment.id, first.managedResourceId)).rejects.toThrow('Release');
  await expect(resources.upsertResource(environment.id, 'bucket', 'web-assets', null, () => ({
    name: 'web-assets', boundWorkloads: ['web'],
  }))).rejects.toThrow('cannot be attached');
  const release = await service.release(first.managedResourceId, randomUUID());
  const releasePlan = await wait(release.id, 'awaiting_confirmation');
  expect(releasePlan.preview).toMatchObject({ imports: 0, forgets: 1 });
  await service.transition(release.id, 'confirm', { previewDigest: releasePlan.previewDigest! });
  const released = await wait(release.id, 'succeeded');
  expect(await resources.listForEnvironment(environment.id)).toEqual([]);
  await expect(resources.upsertService(environment.id, planned.preview?.spec)).rejects.toThrow('belongs to an adopted Service');
  const readopted = await service.adopt(released.externalResourceId!, randomUUID(), environment.id);
  expect(readopted.managedResourceId).toBe(first.managedResourceId);
  const nextPlan = await wait(readopted.id, 'awaiting_confirmation');
  await service.transition(readopted.id, 'confirm', { previewDigest: nextPlan.previewDigest! });
  await wait(readopted.id, 'succeeded');
  expect(await resources.listForEnvironment(environment.id)).toHaveLength(1);
});

it('requires the Protected confirmation and reconciles an interrupted mutation without replay', async () => {
  const { environment, external, service, wait } = await setup('protected-web', 'protected');
  adapter.uncertain.add(environment.name);
  const first = await service.adopt(external.id, randomUUID(), environment.id);
  const planned = await wait(first.id, 'awaiting_confirmation');
  const input = { previewDigest: planned.previewDigest!, confirmationText: environment.name };
  await expect(service.transition(first.id, 'confirm', { ...input, confirmationText: 'wrong' })).rejects.toMatchObject({ status: 400 });
  // Any signed-in account confirms by typing the Environment name.
  await service.transition(first.id, 'confirm', input);
  await wait(first.id, 'recovery_required');
  await expect(service.adopt(external.id, randomUUID(), environment.id)).rejects.toMatchObject({ status: 409 });
  await service.transition(first.id, 'reconcile');
  await wait(first.id, 'succeeded');
});

it('asks before adopting a Soldeck system service, and keeps the accepted warning with the preview', async () => {
  const { environment, external, service, wait } = await setup('soldeck-github-webhook');
  const changes = async () => Number((await harness.pool.query<{ count: string }>(
    'SELECT count(*) FROM resource_ownership_changes WHERE external_resource_id = $1', [external.id])).rows[0].count);
  await expect(service.adopt(external.id, randomUUID(), environment.id)).rejects.toMatchObject({
    code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'system_resource' })],
  });
  expect(await changes()).toBe(0);
  const first = await service.adopt(external.id, randomUUID(), environment.id, new Set(['system_resource']));
  const planned = await wait(first.id, 'awaiting_confirmation');
  const { rows: [row] } = await harness.pool.query('SELECT execution_metadata FROM resource_ownership_changes WHERE id = $1', [first.id]);
  expect(row.execution_metadata).toMatchObject({ acceptedOverrides: ['system_resource'] });
  await service.transition(first.id, 'confirm', { previewDigest: planned.previewDigest! });
  await wait(first.id, 'succeeded');
});

it('blocks unsupported configurations and rejects changes after the preview', async () => {
  const { environment, external, service, wait } = await setup('drift-web');
  adapter.unsupported.add(environment.name);
  const first = await service.adopt(external.id, randomUUID(), environment.id);
  const blocked = await wait(first.id, 'awaiting_confirmation');
  expect(blocked.preview).toMatchObject({ canConfirm: false, imports: 0 });
  await expect(service.transition(first.id, 'confirm', { previewDigest: blocked.previewDigest! })).rejects.toMatchObject({ status: 409 });
  await service.transition(first.id, 'cancel');
  adapter.unsupported.delete(environment.name);
  const second = await service.adopt(external.id, randomUUID(), environment.id);
  const planned = await wait(second.id, 'awaiting_confirmation');
  adapter.drift.add(environment.name);
  await service.transition(second.id, 'confirm', { previewDigest: planned.previewDigest! });
  expect((await wait(second.id, 'failed')).errorMessage).toContain('Request a new preview');
});

it('expires unconfirmed previews and releases their reservations', async () => {
  const { environment, external, service, wait } = await setup('expired-web');
  const first = await service.adopt(external.id, randomUUID(), environment.id);
  const planned = await wait(first.id, 'awaiting_confirmation');
  await harness.pool.query(`UPDATE resource_ownership_changes SET expires_at = clock_timestamp() - interval '1 second'
    WHERE organization_id = $1 AND id = $2`, [org, first.id]);
  await expect(service.transition(first.id, 'confirm', { previewDigest: planned.previewDigest! })).rejects.toMatchObject({ status: 409 });
  expect((await service.read(first.id)).status).toBe('expired');
  expect((await service.adopt(external.id, randomUUID(), environment.id)).status).toBe('planning');
});

it('adopts an existing GCP resource into any Environment of the project, not only the one it was found from', async () => {
  const found = await setup('any-env-found');
  const other = await setup('any-env-other');
  // The resource discovered alongside `found` is adopted into the other Environment of the same project.
  const change = await found.service.adopt(found.external.id, randomUUID(), other.environment.id);
  const planned = await found.wait(change.id, 'awaiting_confirmation');
  expect(planned.environmentId).toBe(other.environment.id);
  await found.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
  await found.wait(change.id, 'succeeded');
  const resources = managedResources(harness.pool, harness.boss, operator);
  expect(await resources.listForEnvironment(other.environment.id)).toMatchObject([{ name: 'any-env-found' }]);
  expect(await resources.listForEnvironment(found.environment.id)).toEqual([]);
});
