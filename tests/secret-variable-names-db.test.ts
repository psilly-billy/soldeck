// A chosen variable name for each Secret binding, through the server: stored with the Secret, kept by
// a request that leaves it out, held for review and applied like any other change, and refused with a
// plain message when the workload already has the name.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeSecretValueAdapter } from '../packages/core/src/fakes/managed-extras';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { ensureStructuralQueue, managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { approvalOf } from './change-approval';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const ORG = DEFAULT_ORGANIZATION_ID;
const actor = { actor: 'person@example.test', organizationId: ORG } as const;

/** Keeps what each plan was asked to plan. */
class RecordingTofu extends FakeOpenTofuExecutionAdapter {
  readonly planned: { environment: OpenTofuEnvironment; resources: PlannedResource[] }[] = [];
  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
    this.planned.push({ environment, resources: [...resources] });
    return super.planEnvironment(environment, resources);
  }
}

const serviceSpec = (name: string, env?: { name: string; value: string }[]) => ({
  name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private', ...(env ? { env } : {}),
});

describe('a chosen variable name for a Secret binding', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const tofu = new RecordingTofu();
  const values = new FakeSecretValueAdapter();
  const service = () => managedResources(harness.pool, harness.boss, actor);
  const extras = () => managedExtras(harness.pool, harness.boss, actor, values);

  async function environment(name: string, reviewChanges = false) {
    const target = await harness.targets.register({ projectId: `secvar-${name}`, displayName: name, defaultRegion: 'us-central1' });
    return applications(harness.pool, ORG).createProjectEnvironment(target.id, { name, protectionTier: 'standard', reviewChanges },
      new Set(reviewChanges ? [] : ['review_changes_off']));
  }
  async function settled(changeId: string) {
    await expect.poll(async () => {
      const status = (await service().getChange(changeId)).status;
      return ['planning', 'applying'].includes(status) ? 'busy' : 'settled';
    }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('settled');
    return service().getChange(changeId);
  }
  async function applied(changeId: string) {
    let change = await settled(changeId);
    if (change.status === 'awaiting_confirmation') {
      await service().confirmChange(changeId, await approvalOf(service(), changeId));
      change = await settled(changeId);
    }
    expect(change.status).toBe('succeeded');
  }
  async function row(id: string) {
    const { rows: [found] } = await harness.pool.query(`SELECT spec, applied_spec AS "appliedSpec" FROM managed_resources WHERE id = $1`, [id]);
    return found as { spec: Record<string, unknown>; appliedSpec: Record<string, unknown> | null };
  }
  /** An environment with the Service `web` applied and the Secret `shop-key` bound to it with a value. */
  async function boundSecret(name: string, reviewChanges = false) {
    const env = await environment(name, reviewChanges);
    await applied((await service().upsertService(env.id, serviceSpec('web'))).change.id);
    const created = await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'] });
    await applied(created.change!.id);
    const valued = await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'], value: 'v1' },
      new Set(reviewChanges ? ['runs_before_review'] : []));
    await applied(valued.change!.id);
    return { env, secret: created.resource };
  }

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
  });
  afterAll(async () => { await harness?.close(); });

  it('leaves an existing binding exactly as it was: same stored spec, same OpenTofu input', async () => {
    const { env, secret } = await boundSecret('upgrade');
    const before = await row(secret.id);
    expect(before.spec).not.toHaveProperty('variables');
    // Saving again without names (a new value, as before this field existed) keeps the default name.
    const rotated = await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'], value: 'v2' });
    await applied(rotated.change!.id);
    const after = await row(secret.id);
    expect(after.spec).not.toHaveProperty('variables');
    const planned = tofu.planned.at(-1)!;
    expect(buildOpenTofuVariables(planned.environment, planned.resources).secrets[secret.id])
      .toEqual({ name: 'shop-key', bound_workloads: ['web'], has_value: true, version: after.spec.version });
  });

  it('renames the variable on a live Service through a change that waits for review, then applies it', async () => {
    const { env, secret } = await boundSecret('rename', true);
    const renamed = await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'], variables: { web: 'APP_KEY' } });
    expect(renamed.change).not.toBeNull();
    const waiting = await settled(renamed.change!.id);
    expect(waiting.status).toBe('awaiting_confirmation');
    // Nothing is applied before it is approved.
    expect((await row(secret.id)).appliedSpec).not.toHaveProperty('variables');
    const listed = async () => (await service().listForEnvironment(env.id)).find(item => item.id === secret.id)!.appliedTopology;
    expect(await listed()).not.toHaveProperty('variables');
    const planned = tofu.planned.at(-1)!;
    expect(buildOpenTofuVariables(planned.environment, planned.resources).secrets[secret.id]).toMatchObject({ variables: { web: 'APP_KEY' } });
    await applied(renamed.change!.id);
    expect(await row(secret.id)).toMatchObject({ spec: { variables: { web: 'APP_KEY' } }, appliedSpec: { variables: { web: 'APP_KEY' } } });
    // The page reads the applied names from the list, as it reads the applied bindings.
    expect(await listed()).toMatchObject({ variables: { web: 'APP_KEY' } });
  });

  it('keeps the chosen names when a request leaves them out, and goes back to the default with an empty object', async () => {
    const { env, secret } = await boundSecret('keep');
    await applied((await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'], variables: { web: 'APP_KEY' } })).change!.id);
    // A new value from a page or script that does not know the field: the name stays, and so does the binding.
    const rotated = await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'], value: 'v3' });
    await applied(rotated.change!.id);
    expect((await row(secret.id)).spec).toMatchObject({ variables: { web: 'APP_KEY' } });
    await applied((await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['web'], variables: {} })).change!.id);
    expect((await row(secret.id)).spec).not.toHaveProperty('variables');
  });

  it('asks for a change when a new value comes with a new name, so the rename is not lost', async () => {
    // Bound to a name that is no service yet: a new value alone would need no change.
    const env = await environment('value-and-name');
    const created = await extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: ['checkout'] });
    await applied(created.change!.id);
    const written = await extras().upsertSecret(env.id,
      { name: 'shop-key', boundWorkloads: ['checkout'], variables: { checkout: 'APP_KEY' }, value: 'v4' });
    expect(written.change).not.toBeNull();
    await applied(written.change!.id);
    expect((await row(created.resource.id)).appliedSpec).toMatchObject({ variables: { checkout: 'APP_KEY' }, hasValue: true });
  });

  it('refuses a name the Service already has as a plain variable, from either side', async () => {
    const env = await environment('plain-clash');
    await applied((await service().upsertService(env.id, serviceSpec('web', [{ name: 'DATABASE_URL', value: 'x' }]))).change.id);
    await expect(extras().upsertSecret(env.id, { name: 'shop-url', boundWorkloads: ['web'], variables: { web: 'DATABASE_URL' } }))
      .rejects.toThrow('DATABASE_URL is already a plain variable of the Service web. Rename the variable or unbind the Secret.');
    // Bound under its default name, then renamed to the plain variable's name: refused too.
    await applied((await extras().upsertSecret(env.id, { name: 'shop-url', boundWorkloads: ['web'] })).change!.id);
    await expect(extras().upsertSecret(env.id, { name: 'shop-url', boundWorkloads: ['web'], variables: { web: 'DATABASE_URL' } }))
      .rejects.toThrow('DATABASE_URL is already a plain variable of the Service web.');
    // The other side: a plain variable named like the chosen name of a bound Secret.
    await applied((await extras().upsertSecret(env.id, { name: 'shop-url', boundWorkloads: ['web'], variables: { web: 'SHOP_DB' } })).change!.id);
    await expect(service().upsertService(env.id, serviceSpec('web', [{ name: 'SHOP_DB', value: 'x' }])))
      .rejects.toThrow('SHOP_DB is already set from the bound Secret shop-url. Rename the variable or unbind the Secret.');
    // The default name is free again once it is not used.
    await applied((await service().upsertService(env.id, serviceSpec('web', [{ name: 'SHOP_URL', value: 'x' }]))).change.id);
  });

  it('refuses the chosen name of a bound Secret as a plain variable of a Job', async () => {
    const env = await environment('job-clash');
    await applied((await extras().upsertJob(env.id, { name: 'migrate', cpuPreset: '1', memoryPreset: '512Mi' })).change!.id);
    await applied((await extras().upsertSecret(env.id, { name: 'shop-url', boundWorkloads: ['migrate'], variables: { migrate: 'DATABASE_URL' } })).change!.id);
    await expect(extras().upsertJob(env.id, { name: 'migrate', cpuPreset: '1', memoryPreset: '512Mi', env: [{ name: 'DATABASE_URL', value: 'x' }] }))
      .rejects.toThrow('DATABASE_URL is already set from the bound Secret shop-url.');
  });

  it('refuses two Secrets under one variable name on the same workload', async () => {
    const { env } = await boundSecret('secret-clash');
    await expect(extras().upsertSecret(env.id, { name: 'other-key', boundWorkloads: ['web'], variables: { web: 'SHOP_KEY' } }))
      .rejects.toThrow('The Service web already gets SHOP_KEY from the Secret shop-key. Choose another variable name.');
  });

  it('refuses a name for a workload the Secret is not bound to', async () => {
    const { env } = await boundSecret('unbound-name');
    await expect(extras().upsertSecret(env.id, { name: 'shop-key', boundWorkloads: [], variables: { web: 'APP_KEY' } }))
      .rejects.toThrow('A variable name is set for web, but the Secret is not bound to it.');
  });
});
