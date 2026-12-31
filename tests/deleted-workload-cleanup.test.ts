/**
 * A deleted service or job is forgotten everywhere it was named: the Secrets, databases and buckets
 * bound to it (with a Secret's variable name for it), the alerts that watched it, its callers and
 * topics. The module grants by name, so a new workload that later takes the name would otherwise get
 * Secret values, database access and bucket access nobody gave it. Every way a workload goes does
 * the same: a deletion applied in Google Cloud (also when a step after it failed), the removal of
 * one that was never set up, and a discarded change that would have created it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { StructuralApplyReconciliationError } from '../packages/core/src/managed-resources';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src';
import { approvalOf } from './change-approval';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const organizationId = DEFAULT_ORGANIZATION_ID;
const actor = { actor: 'Admin', organizationId };
const SERVICE = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'private', computeDriver: 'cloud_run' };

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
});

async function setup(projectId: string, { reviewChanges = false } = {}) {
  const harness = await createHarness();
  close = harness.close;
  const target = await harness.targets.register({ projectId, displayName: 'Shop', defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, organizationId);
  const app = await apps.createApplication({ name: 'Shop' });
  const env = await apps.createEnvironment(app.id, { name: 'staging', cloudTargetId: target.id, protectionTier: 'standard', reviewChanges },
    new Set(['review_changes_off']));
  const tofu = new FakeOpenTofuExecutionAdapter();
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  const resources = managedResources(harness.pool, harness.boss, actor);
  /** A resource as Soldeck stores one it set up: the same settings saved and applied. */
  const insert = (type: string, name: string, spec: object, { applied = true, status = 'healthy' } = {}) => harness.pool.query<{ id: string }>(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [organizationId, env.id, type, name, spec, applied ? spec : null, status]);
  const row = async (type: string, name: string) => (await harness.pool.query<{ spec: Record<string, unknown>; appliedSpec: unknown; status: string }>(
    `SELECT spec, applied_spec AS "appliedSpec", status FROM managed_resources
      WHERE environment_id = $1 AND resource_type = $2 AND name = $3`, [env.id, type, name])).rows[0];
  const settled = (changeId: string, status = 'succeeded') =>
    expect.poll(async () => (await resources.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(status);
  /** A Secret, a bucket, a database and an alert, each naming `gone`; the Secret and the database also `kept`. */
  const dependents = async (gone: string, kept: string) => {
    await insert('secret', 'token', { name: 'token', boundWorkloads: [gone, kept], variables: { [gone]: 'API_TOKEN', [kept]: 'WEB_TOKEN' }, hasValue: true });
    await insert('bucket', 'files', { name: 'files', storageClass: 'STANDARD', boundWorkloads: [gone] });
    await insert('database', 'main', { name: 'main', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20, privateNetworking: true,
      boundWorkloads: [gone, kept] });
    await insert('alert', 'errors', { name: 'errors', target: { type: 'service', name: gone }, condition: 'error_rate', emails: ['you@example.com'] });
  };
  /** Nothing names `gone` any more, saved or applied, and nothing else changed: the next preview has nothing for them. */
  const forgotten = async (kept: string) => {
    expect(await row('secret', 'token')).toMatchObject({
      spec: { name: 'token', boundWorkloads: [kept], variables: { [kept]: 'WEB_TOKEN' }, hasValue: true },
      appliedSpec: { name: 'token', boundWorkloads: [kept], variables: { [kept]: 'WEB_TOKEN' }, hasValue: true },
    });
    const bucket = await row('bucket', 'files');
    expect(bucket.spec).toEqual({ name: 'files', storageClass: 'STANDARD', boundWorkloads: [] });
    expect(bucket.appliedSpec).toEqual(bucket.spec);
    const database = await row('database', 'main');
    expect(database.spec.boundWorkloads).toEqual([kept]);
    expect(database.appliedSpec).toEqual(database.spec);
    // The same change deleted its policy: the alert is recorded as deleted.
    expect(await row('alert', 'errors')).toMatchObject({ status: 'healthy', appliedSpec: null });
  };
  return { ...harness, env, tofu, resources, insert, row, settled, dependents, forgotten };
}

describe('a deleted workload is forgotten everywhere', () => {
  it('after its deletion is applied, so a new service of its name gets no Secret, database or bucket', async () => {
    const { env, resources, settled, dependents, forgotten, row } = await setup('forget-applied');
    const api = await resources.upsertService(env.id, { name: 'api', ...SERVICE });
    await settled(api.change.id);
    await settled((await resources.upsertService(env.id, { name: 'web', ...SERVICE })).change.id);
    await dependents('api', 'web');

    const removal = await resources.removeService(env.id, api.resource.id, new Set(['permanent_delete'])) as { change: { id: string } };
    await settled(removal.change.id);
    await forgotten('web');

    // A new service of the same name starts with nothing bound to it.
    await settled((await resources.upsertService(env.id, { name: 'api', ...SERVICE })).change.id);
    expect((await row('secret', 'token')).spec.boundWorkloads).toEqual(['web']);
    expect((await row('bucket', 'files')).spec.boundWorkloads).toEqual([]);
  });

  it('after a deletion that reached Google Cloud but whose step after it failed: recorded as deleted, and the message says so', async () => {
    const { env, tofu, resources, settled, dependents, forgotten, row } = await setup('forget-follow-up');
    const api = await resources.upsertService(env.id, { name: 'api', ...SERVICE });
    await settled(api.change.id);
    await settled((await resources.upsertService(env.id, { name: 'web', ...SERVICE })).change.id);
    await dependents('api', 'web');

    const apply = vi.spyOn(tofu, 'applyEnvironment').mockRejectedValue(new StructuralApplyReconciliationError(
      'The change was applied in Google Cloud, but a follow-up step did not finish: network. '
      + 'Make the change again to finish; what was already applied is not repeated.'));
    const removal = await resources.removeService(env.id, api.resource.id, new Set(['permanent_delete'])) as { change: { id: string } };
    await settled(removal.change.id, 'failed');
    apply.mockRestore();
    expect((await resources.getChange(removal.change.id)).errorMessage).toBe('api was deleted from Google Cloud. '
      + 'The change was applied in Google Cloud, but a follow-up step did not finish: network. The next change in this environment finishes that step.');
    // Deleted, not failed: it is not listed, and saving its name again makes a new service.
    expect(await row('service', 'api')).toMatchObject({ status: 'healthy', appliedSpec: null });
    expect((await resources.listForEnvironment(env.id)).map(resource => resource.name)).not.toContain('api');
    await forgotten('web');
  }, 90_000);

  it('when a service that was never set up is removed', async () => {
    const { env, resources, insert, dependents, forgotten } = await setup('forget-never-applied');
    await insert('service', 'web', { name: 'web', ...SERVICE });
    const { rows: [draft] } = await insert('service', 'draft', { name: 'draft', ...SERVICE }, { applied: false, status: 'failed' });
    await dependents('draft', 'web');

    expect(await resources.removeService(env.id, draft.id)).toEqual({ deleted: true });
    await forgotten('web');
  });

  it('when a change that would have created it is discarded', async () => {
    const { env, resources, settled, insert, dependents, forgotten } = await setup('forget-discarded', { reviewChanges: true });
    await insert('service', 'web', { name: 'web', ...SERVICE });
    const draft = await resources.upsertService(env.id, { name: 'draft', ...SERVICE });
    await settled(draft.change.id, 'awaiting_confirmation');
    await dependents('draft', 'web');

    await resources.discardChange(draft.change.id, await approvalOf(resources, draft.change.id));
    await forgotten('web');
  });
});
