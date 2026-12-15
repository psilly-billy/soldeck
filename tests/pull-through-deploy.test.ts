/**
 * Deploying a public image from ghcr.io or quay.io, end to end in the fake cloud: the reference is
 * resolved when the deploy is asked for, the deployment runs the image through Soldeck's remote
 * repository in the environment's project and region (`soldeck-ghcr`, `soldeck-quay`) and records the
 * user's own reference. Creating that repository is asked first ("Are you sure?" with its cost) and,
 * for a new service, said again in the setup's preview. The registries and the Artifact Registry API
 * are the fake of packages/gcp/src/fakes/image-registry.ts (ghcr.io and quay.io measured by hand; the
 * repository API modelled on its REST reference).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { OverrideRequiredError } from '../packages/core/src/overrides';
import { FakeImageRegistry } from '../packages/gcp/src/fakes/image-registry';
import { postDeployment } from '../apps/web/src/deployments-api';
import {
  applications, DEFAULT_ORGANIZATION_ID, deployments, managedResources, runDeploymentWorker, runStructuralWorker,
} from '../packages/db/src/index';
import { collectEnvironmentDeploymentArtifacts } from '../packages/db/src/internal/teardown-artifacts';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const PODINFO_DIGEST = 'sha256:862ca45e61b32392f7941a1bdfdbe5ff8b6899070135f1bdca1c287d0057fc94';
const NODE_EXPORTER_DIGEST = 'sha256:4032c6d5bfd752342c3e631c2f1de93ba6b86c41db6b167b9a35372c139e7706';
const SPEC = { port: 9898, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public', computeDriver: 'cloud_run' };

describe('deploying a public image from ghcr.io or quay.io', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  const registry = new FakeImageRegistry().withMeasuredImages();
  const imageResolver = registry.resolver();

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, new FakeOpenTofuExecutionAdapter(), async () => {});
    await runDeploymentWorker(harness.pool, harness.boss, new FakeDeploymentExecutionAdapter());
  });

  afterAll(async () => { await harness?.close(); });

  async function fixture(name: string, options: { reviewChanges?: boolean } = {}) {
    const projectId = 'pull-through-' + name;
    const target = await harness.targets.register({ projectId, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name });
    const reviewChanges = options.reviewChanges ?? false;
    const environment = await workspace.createEnvironment(app.id,
      { name, protectionTier: 'standard', cloudTargetId: target.id, reviewChanges }, new Set(reviewChanges ? [] : ['review_changes_off']));
    const { rows: [service] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver)
      VALUES ($1, $2, 'service', 'web', '{}', '{}', 'healthy', 'cloud_run') RETURNING id`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    return { projectId, environmentId: environment.id, serviceId: service.id };
  }

  const deploys = () => deployments(harness.pool, harness.boss, actor, { imageResolver });
  const sourceOf = async (id: string) =>
    (await harness.pool.query(`SELECT source_config FROM deployments WHERE id = $1`, [id])).rows[0].source_config;

  it('asks before creating the remote repository, then records the mirror path and the user\'s own reference', async () => {
    const env = await fixture('ghcr');
    const reference = 'ghcr.io/stefanprodan/podinfo:6.7.1';
    const mirror = `us-central1-docker.pkg.dev/${env.projectId}/soldeck-ghcr/stefanprodan/podinfo@${PODINFO_DIGEST}`;
    const asked = await deploys().stageImage(env.serviceId, reference, reference, env.environmentId, true).catch(error => error);
    expect(asked).toBeInstanceOf(OverrideRequiredError);
    expect(asked.warnings).toEqual([{ code: 'pull_through_repository', message: expect.stringContaining('soldeck-ghcr') }]);
    expect(asked.warnings[0].message).toContain('about $0.10 per GB a month');
    expect(asked.warnings[0].message).toContain('first 0.5 GB a month of each billing account is free');
    expect(await deploys().listDeployments(env.environmentId, env.serviceId)).toEqual([]);
    // Nothing was created by asking: the repository is made by the deployment, once approved.
    expect(registry.createdRepositories).toEqual([]);

    const queued = await deploys().stageImage(env.serviceId, reference, reference, env.environmentId, true, new Set(['pull_through_repository']));
    expect(queued).toMatchObject({ image: mirror, imageReference: reference, status: 'queued' });
    expect(await sourceOf(queued.id)).toEqual({ sourceType: 'image_digest', image: mirror, imageReference: reference, createPullThroughRepository: true });
    await expect.poll(async () => (await deploys().getDeployment(queued.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deploys().getDeployment(queued.id)).toMatchObject({ image: mirror, imageReference: reference });
  });

  it('does not ask again once the repository is there, and never sends the flag to create it', async () => {
    const env = await fixture('quay');
    registry.withPullThroughRepository(env.projectId, 'us-central1', 'soldeck-quay');
    const reference = 'quay.io/prometheus/node-exporter:v1.8.2';
    const queued = await deploys().stageImage(env.serviceId, reference, reference, env.environmentId, false);
    const mirror = `us-central1-docker.pkg.dev/${env.projectId}/soldeck-quay/prometheus/node-exporter@${NODE_EXPORTER_DIGEST}`;
    expect(queued).toMatchObject({ image: mirror, imageReference: reference });
    expect(await sourceOf(queued.id)).toEqual({ sourceType: 'image_digest', image: mirror, imageReference: reference });
    await expect.poll(async () => (await deploys().getDeployment(queued.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // Tearing the environment down deletes no cached image: the repository serves other environments too.
    const client = await harness.pool.connect();
    try {
      const found = await collectEnvironmentDeploymentArtifacts(client, DEFAULT_ORGANIZATION_ID,
        { id: env.environmentId, projectId: env.projectId, region: 'us-central1' });
      expect(found.imageArtifacts).toEqual([]);
    } finally {
      client.release();
    }
  });

  it('a digest reference is recorded as typed; a repository of the same name made by someone else stops the deploy', async () => {
    const env = await fixture('conflict');
    const byDigest = `ghcr.io/stefanprodan/podinfo@${PODINFO_DIGEST}`;
    registry.withPullThroughRepository(env.projectId, 'us-central1', 'soldeck-ghcr');
    const queued = await deploys().stageImage(env.serviceId, byDigest, byDigest, env.environmentId, false);
    expect(queued.imageReference).toBe(byDigest);
    // Someone turns it into an ordinary repository (or points it elsewhere): Soldeck will not use it.
    const key = `${env.projectId}/us-central1/soldeck-ghcr`;
    registry.repositories.set(key, { ...registry.repositories.get(key)!, mode: 'STANDARD_REPOSITORY' });
    await expect(deploys().stageImage(env.serviceId, byDigest, byDigest, env.environmentId, false))
      .rejects.toThrow('soldeck-ghcr');
  });

  it('a private or missing image is refused plainly, through the API', async () => {
    const env = await fixture('private');
    const request = (image: string) => new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ action: 'stage_image', managedResourceId: env.serviceId, image, confirmationText: image }),
      headers: { 'content-type': 'application/json' },
    });
    for (const image of ['ghcr.io/someone/private-app:v1', 'quay.io/someone/private-app:v1']) {
      const refused = await postDeployment(env.environmentId, request(image), async () => deploys());
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toContain('Soldeck deploys public images from ghcr.io and quay.io only.');
    }
    // The "Are you sure?" answer is a 409 with the warning, as every other one is.
    const asked = await postDeployment(env.environmentId, request('ghcr.io/stefanprodan/podinfo:6.7.1'), async () => deploys());
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ code: 'confirmation_required', warnings: [{ code: 'pull_through_repository' }] });
  });

  it('the first image of a new service: asked with the setup, said again in the preview, carried to the deployment', async () => {
    const env = await fixture('first', { reviewChanges: true });
    const store = managedResources(harness.pool, harness.boss, actor, { imageResolver });
    const reference = 'ghcr.io/stefanprodan/podinfo:6.7.1';
    const firstImage = { image: reference, confirmationText: reference, promote: true };
    await expect(store.upsertService(env.environmentId, { name: 'api', ...SPEC, firstImage })).rejects.toBeInstanceOf(OverrideRequiredError);
    const { change } = await store.upsertService(env.environmentId, { name: 'api', ...SPEC, firstImage }, new Set(['pull_through_repository']));
    await expect.poll(async () => (await store.getChange(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    const preview = (await store.getChange(change.id)).planOutput;
    expect(preview).toContain('soldeck-ghcr in us-central1');
    expect(preview).toContain('If it is not there when the image is deployed, the deploy creates it, with image scanning off.');
    expect(preview).toContain('about $0.10 per GB a month');
    // Applied (reviewing off here): the deployment it queues carries the approval to create the repository.
    const quick = await fixture('first-quick');
    const applied = await store.upsertService(quick.environmentId, { name: 'api', ...SPEC, firstImage }, new Set(['pull_through_repository']));
    const latest = async () => (await deploys().listDeployments(quick.environmentId, applied.resource.id))[0];
    await expect.poll(async () => (await latest())?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const deployed = (await latest())!;
    expect(deployed).toMatchObject({ imageReference: reference,
      image: `us-central1-docker.pkg.dev/${quick.projectId}/soldeck-ghcr/stefanprodan/podinfo@${PODINFO_DIGEST}` });
    expect(await sourceOf(deployed.id)).toMatchObject({ createPullThroughRepository: true, imageReference: reference });
  });

  it('a Blueprint cannot name a ghcr.io or quay.io image', async () => {
    const { resolveBlueprintImage } = await import('../packages/db/src/internal/image-deploy');
    await expect(resolveBlueprintImage('ghcr.io/stefanprodan/podinfo:6.7.1', imageResolver))
      .rejects.toThrow('ghcr.io');
  });
});
