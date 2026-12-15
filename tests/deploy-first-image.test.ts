/**
 * The first image of a new service is deployed by Soldeck once the service is set up, not by the
 * browser. Closing the Deploy page right after "Deploy" (nothing but the create request was sent)
 * must still end with the image running, never with the service left on Google's placeholder.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import {
  InvalidConfirmationError, InvalidManagedResource, StructuralApplyReconciliationError,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications, DEFAULT_ORGANIZATION_ID, deployments, managedResources, runDeploymentWorker, runStructuralWorker,
} from '../packages/db/src/index';
import { FIRST_IMAGE_PROTECTED_MESSAGE } from '../packages/db/src/deployments';
import { approvalOf } from './change-approval';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const IMAGE = `us-central1-docker.pkg.dev/demo/app/web@sha256:${'c'.repeat(64)}`;
const NEWER = `us-central1-docker.pkg.dev/demo/app/web@sha256:${'d'.repeat(64)}`;
const SPEC = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public', computeDriver: 'cloud_run' };

describe('first image of a new service', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  const tofu = new FakeOpenTofuExecutionAdapter();
  const cloud = new FakeDeploymentExecutionAdapter();
  const prepare = vi.fn(async () => {});

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu, prepare);
    await runDeploymentWorker(harness.pool, harness.boss, cloud);
  });

  afterAll(async () => { await harness?.close(); });

  async function fixture(name: string, options: { protectionTier?: 'standard' | 'protected'; reviewChanges?: boolean } = {}) {
    const target = await harness.targets.register({ projectId: 'first-image-' + name, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name });
    // Left out: changes apply as soon as their preview is ready, as these tests were written for (reviewing off is asked).
    const reviewChanges = options.reviewChanges ?? false;
    return workspace.createEnvironment(app.id, { name, protectionTier: options.protectionTier ?? 'standard', cloudTargetId: target.id, reviewChanges },
      new Set(reviewChanges ? [] : ['review_changes_off']));
  }

  const store = () => managedResources(harness.pool, harness.boss, actor);
  const deploys = () => deployments(harness.pool, harness.boss, actor);
  /** As the API calls it: a request it refuses before anything starts is a rejected promise too. */
  const create = async (environmentId: string, input: object) => store().upsertService(environmentId, input);
  const latest = async (environmentId: string, resourceId: string) => (await deploys().listDeployments(environmentId, resourceId))[0];

  it('deploys and promotes the image after setup with nothing else sent (the page was closed)', async () => {
    const env = await fixture('closed');
    const { resource } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deploys().listDeployments(env.id, resource.id)).toMatchObject([
      { image: IMAGE, mode: 'automatic', rolloutOutcome: 'promoted', active: true, actor: 'you@example.com',
        startedBy: { kind: 'operator', name: 'you@example.com' } },
    ]);
    // The image deploy needs no GitHub build set-up.
    expect(prepare).not.toHaveBeenCalled();
  });

  it('stages the image without traffic when asked', async () => {
    const env = await fixture('staged');
    const { resource } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: false } });
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await latest(env.id, resource.id)).toMatchObject({ image: IMAGE, mode: 'candidate', rolloutOutcome: 'staged', active: false });
  });

  it('checks the image and its confirmation before anything is created', async () => {
    const env = await fixture('checks');
    await expect(create(env.id, { name: 'web', ...SPEC, firstImage: { image: 'us-docker.pkg.dev/p/r/web:latest', confirmationText: 'x' } }))
      .rejects.toBeInstanceOf(InvalidManagedResource);
    await expect(create(env.id, { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: 'something else' } }))
      .rejects.toBeInstanceOf(InvalidConfirmationError);
    await expect(create(env.id, { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: 'yes' } }))
      .rejects.toBeInstanceOf(InvalidManagedResource);
    expect(await store().listForEnvironment(env.id)).toEqual([]);
  });

  it('refuses a first image for a service that is already set up', async () => {
    const env = await fixture('existing');
    const { resource } = await store().upsertService(env.id, { name: 'web', ...SPEC });
    await expect.poll(async () => (await store().listChangesForEnvironment(env.id))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await expect(create(env.id, { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE } }))
      .rejects.toThrow('web already exists. Deploy the image to it from Deploy instead.');
    expect(await deploys().listDeployments(env.id, resource.id)).toEqual([]);
  });

  it('in a Protected environment needs the typed name, never promotes, and deploys once the plan is approved', async () => {
    const env = await fixture('prod', { protectionTier: 'protected' });
    await expect(create(env.id, { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE } }))
      .rejects.toBeInstanceOf(InvalidConfirmationError);
    await expect(create(env.id, { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: env.name, promote: true } }))
      .rejects.toThrow(/starts without traffic/);
    const { resource, change } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: env.name, promote: false } });
    await expect.poll(async () => (await store().getChange(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    expect(await deploys().listDeployments(env.id, resource.id)).toEqual([]);
    await store().confirmChange(change.id, await approvalOf(store(), change.id, env.name));
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await latest(env.id, resource.id)).toMatchObject({ image: IMAGE, mode: 'candidate', active: false });
  });

  it('records a failed deploy that says what to do when the environment became Protected before setup', async () => {
    const env = await fixture('became', { reviewChanges: true });
    const { resource, change } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().getChange(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    await harness.pool.query(`UPDATE environments SET protection_tier = 'protected' WHERE id = $1`, [env.id]);
    await store().confirmChange(change.id, await approvalOf(store(), change.id, env.name));
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('failed');
    expect(await latest(env.id, resource.id)).toMatchObject({ image: IMAGE, errorMessage: FIRST_IMAGE_PROTECTED_MESSAGE, active: false });
    expect(cloud.calls.filter(call => call.execution.managedResourceId === resource.id)).toEqual([]);
  });

  it('keeps the image through a failed setup and deploys it when the setup is tried again', async () => {
    const env = await fixture('replan');
    vi.spyOn(tofu, 'planEnvironment').mockRejectedValueOnce(new Error('Temporary plan failure'));
    const { resource } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().listChangesForEnvironment(env.id))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('failed');
    expect(await deploys().listDeployments(env.id, resource.id)).toEqual([]);
    // "Try again" sends the service's configuration again, without the image.
    const [saved] = await store().listForEnvironment(env.id);
    await store().upsertService(env.id, saved.spec);
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deploys().listDeployments(env.id, resource.id)).toMatchObject([{ image: IMAGE, active: true }]);
  });
  /** What the change says became of its first image (`firstImage.outcome`), or null. */
  const outcomeOf = async (changeId: string) =>
    ((await store().getChange(changeId)) as { firstImage?: { outcome: string } | null }).firstImage?.outcome ?? null;
  const planRequests = async (resourceId: string) => (await harness.pool.query<{ details: { firstImage?: unknown } }>(
    `SELECT details FROM audit_log WHERE action = 'structural_plan_requested' AND details->>'resourceId' = $1 ORDER BY id`,
    [resourceId])).rows.map(row => row.details.firstImage ?? null);

  it('never deploys the first image of a setup that reached Google Cloud but did not finish, also not with a later change', async () => {
    const env = await fixture('incomplete');
    // Applied in Google Cloud, then a follow-up step fails on every try.
    const apply = vi.spyOn(tofu, 'applyEnvironment').mockRejectedValue(
      new StructuralApplyReconciliationError('The change was applied in Google Cloud, but a follow-up step did not finish: network.'));
    const { resource, change } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().getChange(change.id)).status, { timeout: 60000, interval: 500 }).toBe('failed');
    apply.mockRestore();
    expect(await outcomeOf(change.id)).toBe('incomplete');
    expect(await deploys().listDeployments(env.id, resource.id)).toEqual([]);
    // The page offers it as an existing service: the person deploys a newer image there.
    await deploys().stageImage(resource.id, NEWER, NEWER, env.id, true);
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // Weeks later an ordinary settings change: it carries no image and deploys nothing.
    const later = await store().upsertService(env.id, { name: 'web', ...SPEC, maxInstances: 5 });
    await expect.poll(async () => (await store().getChange(later.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await outcomeOf(later.change.id)).toBeNull();
    expect(await deploys().listDeployments(env.id, resource.id)).toMatchObject([{ image: NEWER, active: true }]);
    expect(await planRequests(resource.id)).toEqual([{ image: IMAGE, promote: true }, null]);
  }, 120000);

  it('says in the preview and in Activity that approving the setup also deploys the image, and whether it gets traffic', async () => {
    const env = await fixture('review', { reviewChanges: true });
    const { resource, change } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().getChange(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    expect((await store().getChange(change.id)).planOutput)
      .toContain(`Applying this change also deploys the image ${IMAGE} to web and sends it all traffic.`);
    expect(await planRequests(resource.id)).toEqual([{ image: IMAGE, promote: true }]);
    const prod = await fixture('review-prod', { protectionTier: 'protected' });
    const staged = await store().upsertService(prod.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: prod.name, promote: false } });
    await expect.poll(async () => (await store().getChange(staged.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    expect((await store().getChange(staged.change.id)).planOutput)
      .toContain(`Applying this change also deploys the image ${IMAGE} to web, without traffic.`);
  });

  it('drops the image with a discarded setup, and a later try deploys nothing', async () => {
    const env = await fixture('discard', { reviewChanges: true });
    // A brand-new service: discarding its only change removes it from Soldeck with the image.
    const first = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().getChange(first.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    await store().discardChange(first.change.id, await approvalOf(store(), first.change.id));
    expect(await store().listForEnvironment(env.id)).toEqual([]);
    // After a failed setup, a retry carries the image; discarding that retry drops it.
    vi.spyOn(tofu, 'planEnvironment').mockRejectedValueOnce(new Error('Temporary plan failure'));
    const failed = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().getChange(failed.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
    expect(await outcomeOf(failed.change.id)).toBe('kept');
    const retry = await store().upsertService(env.id, { name: 'web', ...SPEC });
    expect(await outcomeOf(failed.change.id)).toBe('handed_on');
    await expect.poll(async () => (await store().getChange(retry.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    await store().discardChange(retry.change.id, await approvalOf(store(), retry.change.id));
    expect(await store().getChange(retry.change.id)).toMatchObject({ status: 'discarded', firstImage: { outcome: 'discarded' } });
    const third = await store().upsertService(env.id, { name: 'web', ...SPEC });
    expect(await outcomeOf(third.change.id)).toBeNull();
    await expect.poll(async () => (await store().getChange(third.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    expect((await store().getChange(third.change.id)).planOutput).not.toContain('also deploys the image');
    await store().confirmChange(third.change.id, await approvalOf(store(), third.change.id));
    await expect.poll(async () => (await store().getChange(third.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deploys().listDeployments(env.id, failed.resource.id)).toEqual([]);
  });

  it('deploys only the newest image when a failed setup is requested again with another image', async () => {
    const env = await fixture('newest');
    vi.spyOn(tofu, 'planEnvironment').mockRejectedValueOnce(new Error('Temporary plan failure'));
    const failed = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    await expect.poll(async () => (await store().getChange(failed.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
    await store().upsertService(env.id, { name: 'web', ...SPEC, firstImage: { image: NEWER, confirmationText: NEWER, promote: true } });
    expect(await outcomeOf(failed.change.id)).toBe('replaced');
    await expect.poll(async () => (await latest(env.id, failed.resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deploys().listDeployments(env.id, failed.resource.id)).toMatchObject([{ image: NEWER, active: true }]);
  });

  it('says the Protected environment was renamed, not that it became Protected, when the typed name no longer matches', async () => {
    const env = await fixture('renamed', { protectionTier: 'protected' });
    const { resource, change } = await store().upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: IMAGE, confirmationText: env.name, promote: false } });
    await expect.poll(async () => (await store().getChange(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    await applications(harness.pool, actor).renameEnvironment(env.id, { name: 'renamed-prod' });
    await store().confirmChange(change.id, await approvalOf(store(), change.id, 'renamed-prod'));
    await expect.poll(async () => (await latest(env.id, resource.id))?.status, { timeout: WAIT_TIME_MS }).toBe('failed');
    const { errorMessage } = (await latest(env.id, resource.id))!;
    expect(errorMessage).toContain('This environment was renamed to renamed-prod after the deploy was requested');
    expect(errorMessage).not.toBe(FIRST_IMAGE_PROTECTED_MESSAGE);
  });
});
