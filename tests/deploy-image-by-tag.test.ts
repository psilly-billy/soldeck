/**
 * Deploying an image by tag and from Docker Hub, end to end in the fake cloud: the tag is resolved
 * to a digest when the deploy is requested, the deployment runs the digest and records both, and
 * Activity shows both. An Artifact Registry digest goes the old way, without asking any registry.
 * The registries are the fake of packages/gcp/src/fakes/image-registry.ts (answers measured by hand).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import type { DeploymentExecution, DeploymentLog, ServiceRolloutHooks } from '../packages/core/src/deployments';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { InvalidManagedResource } from '../packages/core/src/managed-resources';
import { FakeImageRegistry } from '../packages/gcp/src/fakes/image-registry';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { postDeployment } from '../apps/web/src/deployments-api';
import { loadServicePageDeployments } from '../apps/web/src/service-page-deployments';
import {
  applications, DEFAULT_ORGANIZATION_ID, deployments, managedResources, runDatabaseAdminWorker, runDeploymentWorker, runStructuralWorker,
} from '../packages/db/src/index';
import { collectEnvironmentDeploymentArtifacts, findOtherEnvironmentImageDigests } from '../packages/db/src/internal/teardown-artifacts';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const NGINX_DIGEST = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
const NGINX = `docker.io/library/nginx@${NGINX_DIGEST}`;
const AR_IMAGE = `us-central1-docker.pkg.dev/demo/app/web@sha256:${'c'.repeat(64)}`;
const SPEC = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public', computeDriver: 'cloud_run' };

describe('deploying an image by tag and from Docker Hub', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  const registry = new FakeImageRegistry().withMeasuredImages();
  const imageResolver = registry.resolver();
  const rolledOut: string[] = [];
  const cloud = new class extends FakeDeploymentExecutionAdapter {
    override async rolloutService(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks) {
      rolledOut.push(image);
      return super.rolloutService(execution, image, log, hooks);
    }
  }();

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, new FakeOpenTofuExecutionAdapter(), async () => {});
    await runDeploymentWorker(harness.pool, harness.boss, cloud);
    // A Blueprint's image deploys once its database setup connected the service (docs/blueprints.md).
    await runDatabaseAdminWorker(harness.pool, harness.boss, new FakeDatabaseAdminAdapter());
  });

  afterAll(async () => { await harness?.close(); });

  async function fixture(name: string) {
    const target = await harness.targets.register({ projectId: 'image-tag-' + name, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name });
    const environment = await workspace.createEnvironment(app.id,
      { name, protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: false }, new Set(['review_changes_off']));
    const { rows: [service] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver)
      VALUES ($1, $2, 'service', 'web', '{}', '{}', 'healthy', 'cloud_run') RETURNING id`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    return { environmentId: environment.id, serviceId: service.id };
  }

  const deploys = (resolver = imageResolver) => deployments(harness.pool, harness.boss, actor, { imageResolver: resolver });
  const waitFor = async (id: string) => {
    await expect.poll(async () => (await deploys().getDeployment(id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    return deploys().getDeployment(id);
  };

  it('resolves a Docker Hub tag when the deploy is requested, runs the digest and records both', async () => {
    const env = await fixture('hub');
    registry.requests.length = 0;
    const queued = await deploys().stageImage(env.serviceId, 'nginx:1.27', 'nginx:1.27', env.environmentId, true);
    expect(queued).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27', status: 'queued' });
    // Resolved by HEAD with an anonymous token; the index is read once for its platforms.
    expect(registry.requests.map(request => request.split('?')[0])).toEqual([
      'GET https://auth.docker.io/token',
      'HEAD https://registry-1.docker.io/v2/library/nginx/manifests/1.27',
      `GET https://registry-1.docker.io/v2/library/nginx/manifests/${NGINX_DIGEST}`,
    ]);
    const done = await waitFor(queued.id);
    expect(done).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27', active: true });
    // The service page's first paint (rendered on the server) already has the tag and the digest.
    expect(await loadServicePageDeployments(harness.pool, DEFAULT_ORGANIZATION_ID, env.serviceId))
      .toEqual([expect.objectContaining({ id: queued.id, image: NGINX, imageReference: 'docker.io/library/nginx:1.27' })]);
    expect(rolledOut.at(-1)).toBe(NGINX);
    // Activity: the request and the outcome carry the tag and the digest.
    const { rows } = await harness.pool.query<{ action: string; details: Record<string, unknown> }>(
      `SELECT action, details FROM audit_log WHERE details->>'deploymentId' = $1 ORDER BY id`, [queued.id]);
    expect(rows.find(row => row.action === 'deployment_requested')?.details).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27' });
    expect(rows.find(row => row.action === 'deployment_completed')?.details).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27' });
    // The deployment history shows both.
    expect((await deploys().listDeployments(env.environmentId, env.serviceId))[0]).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27' });
  });

  it('teardown finds nothing of Docker Hub to clean up', async () => {
    const env = await fixture('teardown');
    const queued = await deploys().stageImage(env.serviceId, 'nginx:1.27', 'nginx:1.27', env.environmentId, true);
    await waitFor(queued.id);
    const client = await harness.pool.connect();
    try {
      const found = await collectEnvironmentDeploymentArtifacts(client, DEFAULT_ORGANIZATION_ID,
        { id: env.environmentId, projectId: 'image-tag-teardown', region: 'us-central1' });
      expect(found.imageArtifacts).toEqual([]);
    } finally {
      client.release();
    }
    expect(await findOtherEnvironmentImageDigests(harness.pool, DEFAULT_ORGANIZATION_ID, '00000000-0000-4000-8000-000000000000', ['image-tag-teardown'])).toEqual([]);
  });

  it('a later deploy of the same tag resolves again: nothing moves on its own', async () => {
    const env = await fixture('moved');
    const first = await deploys().stageImage(env.serviceId, 'n8nio/n8n', 'n8nio/n8n', env.environmentId, true);
    expect(first).toMatchObject({ imageReference: 'docker.io/n8nio/n8n:latest' });
    await waitFor(first.id);
    const moved = 'sha256:' + '9'.repeat(64);
    registry.dockerHub.get('n8nio/n8n')!.tags.latest = { ...registry.dockerHub.get('n8nio/n8n')!.tags.latest, digest: moved };
    const second = await deploys().stageImage(env.serviceId, 'n8nio/n8n:latest', 'n8nio/n8n:latest', env.environmentId, true);
    expect(second.image).toBe(`docker.io/n8nio/n8n@${moved}`);
    // The first deployment still says what it ran.
    expect((await deploys().getDeployment(first.id)).image).toBe('docker.io/n8nio/n8n@sha256:c2539249dee5873adad75a8e4ffb9fbe58e1de9a1ddb92991e50e7fd405c47a0');
  });

  it('deploys a Docker Hub digest and an Artifact Registry tag', async () => {
    const env = await fixture('forms');
    const byDigest = await deploys().stageImage(env.serviceId, NGINX, NGINX, env.environmentId, false);
    expect(byDigest).toMatchObject({ image: NGINX, imageReference: null });
    await waitFor(byDigest.id);
    const arTag = 'us-docker.pkg.dev/cloudrun/container/hello:latest';
    const ar = await deploys().stageImage(env.serviceId, arTag, arTag, env.environmentId, false);
    expect(ar).toMatchObject({ image: 'us-docker.pkg.dev/cloudrun/container/hello@sha256:44bfcbb0d45a7e7354093bf16c66c8c3bc955151b5c7c6f52e1c19f008c4c8f6',
      imageReference: arTag });
  });

  it('an Artifact Registry digest goes the old way: no registry is asked, nothing else recorded', async () => {
    const env = await fixture('old');
    registry.requests.length = 0;
    const queued = await deploys().stageImage(env.serviceId, AR_IMAGE, AR_IMAGE, env.environmentId, true);
    expect(queued).toMatchObject({ image: AR_IMAGE, imageReference: null });
    expect(registry.requests).toEqual([]);
    // Also without any resolver (as every caller was before tags existed).
    const plain = await deployments(harness.pool, harness.boss, actor).stageImage(env.serviceId, AR_IMAGE, AR_IMAGE, env.environmentId, true);
    expect(plain.image).toBe(AR_IMAGE);
    const { rows: [stored] } = await harness.pool.query(`SELECT source_config FROM deployments WHERE id = $1`, [queued.id]);
    expect(stored.source_config).toEqual({ sourceType: 'image_digest', image: AR_IMAGE });
    await expect(deploys().stageImage(env.serviceId, AR_IMAGE, 'something else', env.environmentId, true)).rejects.toThrow('exact image digest');
  });

  it('refuses plainly, before anything is queued', async () => {
    const env = await fixture('refused');
    const refuse = (image: string, confirmation = image) => deploys().stageImage(env.serviceId, image, confirmation, env.environmentId, false);
    await expect(refuse('nginx:no-such-tag')).rejects.toThrow('Docker Hub has no nginx:no-such-tag.');
    await expect(refuse('someone/private-app')).rejects.toThrow('or it is private');
    await expect(refuse('arm64v8/nginx')).rejects.toThrow('has no linux/amd64 image');
    await expect(refuse('ghcr.io/owner/app:v1')).rejects.toThrow('Soldeck deploys public images from ghcr.io and quay.io only.');
    await expect(refuse('registry.gitlab.com/a/b:v1')).rejects.toThrow('Images from registry.gitlab.com are not supported yet');
    await expect(refuse('nginx:1.27', 'nginx')).rejects.toThrow('Enter the exact image reference to confirm staging.');
    registry.failures.push({ match: 'registry-1.docker.io', answer: 429 });
    try {
      await expect(refuse('nginx:1.27')).rejects.toThrow('Docker Hub is limiting requests from this computer');
    } finally {
      registry.failures.length = 0;
    }
    expect(await deploys().listDeployments(env.environmentId, env.serviceId)).toEqual([]);
  });

  it('through the API: a tag in the image field is resolved, and its refusal is a plain 400', async () => {
    const env = await fixture('api');
    const request = (body: object) => new Request('http://localhost', {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    });
    const ok = await postDeployment(env.environmentId,
      request({ action: 'stage_image', managedResourceId: env.serviceId, image: 'nginx:1.27', confirmationText: 'nginx:1.27' }),
      async () => deploys());
    expect(ok.status).toBe(202);
    expect(await ok.json()).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27' });
    const refused = await postDeployment(env.environmentId,
      request({ action: 'stage_image', managedResourceId: env.serviceId, image: 'registry.gitlab.com/a/b', confirmationText: 'registry.gitlab.com/a/b' }),
      async () => deploys());
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain('Images from registry.gitlab.com are not supported yet');
  });

  it('the first image of a new service, by tag: pinned when asked, deployed after setup with both recorded', async () => {
    const target = await harness.targets.register({ projectId: 'image-tag-first', displayName: 'first', defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name: 'first' });
    const env = await workspace.createEnvironment(app.id,
      { name: 'first', protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: false }, new Set(['review_changes_off']));
    const store = managedResources(harness.pool, harness.boss, actor, { imageResolver });
    await expect(store.upsertService(env.id, { name: 'web', ...SPEC, firstImage: { image: 'nginx:nope', confirmationText: 'nginx:nope' } }))
      .rejects.toBeInstanceOf(InvalidManagedResource);
    const { resource, change } = await store.upsertService(env.id,
      { name: 'web', ...SPEC, firstImage: { image: 'nginx:1.27', confirmationText: 'nginx:1.27', promote: true } });
    expect((await store.getChange(change.id)).firstImage).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27' });
    // The answer to the request carries the first image too, as reading the change back does.
    expect(change.firstImage).toEqual({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27', promote: true, outcome: 'waiting' });
    const latest = async () => (await deploys().listDeployments(env.id, resource.id))[0];
    await expect.poll(async () => (await latest())?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await latest()).toMatchObject({ image: NGINX, imageReference: 'docker.io/library/nginx:1.27', active: true });
  });

  it('a Blueprint that deploys its image at launch pins the tag to a digest when the launch is requested', async () => {
    const target = await harness.targets.register({ projectId: 'image-tag-blueprint', displayName: 'bp', defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name: 'bp' });
    const env = await workspace.createEnvironment(app.id,
      { name: 'bp', protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: false }, new Set(['review_changes_off']));
    const store = managedResources(harness.pool, harness.boss, actor, { imageResolver });
    const n8n = registry.dockerHub.get('n8nio/n8n')!;
    n8n.tags['3.6.4'] = { ...n8n.tags.latest, digest: 'sha256:' + '4'.repeat(64) };
    const launched = await store.launchBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'auto' },
      requestId: '5b2f3c1e-8a4d-4e6f-9b7a-1c2d3e4f5a6b', confirmPublicAccess: true, confirmOverrides: ['high_cost'] });
    expect((await store.getChange(launched.change.id)).firstImage).toMatchObject({
      image: `docker.io/n8nio/n8n@sha256:${'4'.repeat(64)}`, imageReference: 'docker.io/n8nio/n8n:3.6.4', promote: true });
    expect(launched.change.firstImage).toMatchObject({ image: `docker.io/n8nio/n8n@sha256:${'4'.repeat(64)}`, outcome: 'waiting' });
    const main = launched.resources.find(resource => resource.name === 'auto-n8n')!;
    const latest = async () => (await deploys().listDeployments(env.id, main.id))[0];
    await expect.poll(async () => (await latest())?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await latest()).toMatchObject({ image: `docker.io/n8nio/n8n@sha256:${'4'.repeat(64)}`, imageReference: 'docker.io/n8nio/n8n:3.6.4' });
    // A registry that cannot answer stops the launch before anything is created.
    registry.failures.push({ match: 'registry-1.docker.io', answer: 429 });
    try {
      await expect(store.launchBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'again' },
        requestId: '6c3f4d2e-9b5e-4f70-8c8b-2d3e4f5a6b7c', confirmPublicAccess: true, confirmOverrides: ['high_cost'] }))
        .rejects.toThrow("Soldeck could not look up the Blueprint's image docker.io/n8nio/n8n:3.6.4");
    } finally {
      registry.failures.length = 0;
    }
    // The same request again (its answer was lost) while Docker Hub is down: answered from the launch it
    // made, before any registry is asked, never "Nothing was created".
    registry.failures.push({ match: 'docker.io', answer: 'network' });
    registry.requests.length = 0;
    try {
      const again = await store.launchBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'auto' },
        requestId: '5b2f3c1e-8a4d-4e6f-9b7a-1c2d3e4f5a6b', confirmPublicAccess: true, confirmOverrides: ['high_cost'] });
      expect(again).toMatchObject({ launchId: launched.launchId, replayed: true });
      expect(registry.requests).toEqual([]);
    } finally {
      registry.failures.length = 0;
    }
  });

  describe('the digest the page showed', () => {
    // The page sends the digest it showed ("Will run: … digest sha256:…") as expectedDigest. The tag is
    // resolved again at the request; if it moved in between, nothing is queued or created.
    const SHOWN = NGINX_DIGEST;
    const moveNginx = () => {
      const nginx = registry.dockerHub.get('library/nginx')!;
      const before = nginx.tags['1.27'];
      nginx.tags['1.27'] = { ...before, digest: 'sha256:' + '7'.repeat(64) };
      return () => { nginx.tags['1.27'] = before; };
    };

    it('a service or job deploy: the same digest deploys; a moved tag is refused with 409 and nothing is queued', async () => {
      const env = await fixture('shown');
      const ok = await deploys().stageImage(env.serviceId, 'nginx:1.27', 'nginx:1.27', env.environmentId, false, undefined, SHOWN);
      expect(ok.image).toBe(NGINX);
      await waitFor(ok.id);
      const restore = moveNginx();
      try {
        await expect(deploys().stageImage(env.serviceId, 'nginx:1.27', 'nginx:1.27', env.environmentId, false, undefined, SHOWN))
          .rejects.toThrow(`The tag now points to another image: sha256:${'7'.repeat(64)}. Check it and deploy again.`);
        const request = new Request('http://localhost', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          action: 'stage_image', managedResourceId: env.serviceId, image: 'nginx:1.27', confirmationText: 'nginx:1.27', expectedDigest: SHOWN }) });
        const answer = await postDeployment(env.environmentId, request, async () => deploys());
        expect(answer.status).toBe(409);
        expect((await answer.json()).error).toContain('The tag now points to another image');
        // Without a shown digest (a script), the request's own lookup decides, as before.
        const script = await deploys().stageImage(env.serviceId, 'nginx:1.27', 'nginx:1.27', env.environmentId, false);
        expect(script.image).toBe(`docker.io/library/nginx@sha256:${'7'.repeat(64)}`);
      } finally {
        restore();
      }
      expect((await deploys().listDeployments(env.environmentId, env.serviceId)).map(item => item.image))
        .toEqual([`docker.io/library/nginx@sha256:${'7'.repeat(64)}`, NGINX]);
      await expect(deploys().stageImage(env.serviceId, 'nginx:1.27', 'nginx:1.27', env.environmentId, false, undefined, 'sha256:short'))
        .rejects.toThrow('Send expectedDigest');
    });

    it('the first image of a new service, and a Blueprint launch: a moved tag is refused and nothing is created', async () => {
      const target = await harness.targets.register({ projectId: 'image-tag-shown-new', displayName: 'shown-new', defaultRegion: 'us-central1' });
      const workspace = applications(harness.pool, actor);
      const app = await workspace.createApplication({ name: 'shown-new' });
      const env = await workspace.createEnvironment(app.id,
        { name: 'shown', protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: false }, new Set(['review_changes_off']));
      const store = managedResources(harness.pool, harness.boss, actor, { imageResolver });
      const restore = moveNginx();
      try {
        await expect(store.upsertService(env.id, { name: 'web', ...SPEC,
          firstImage: { image: 'nginx:1.27', confirmationText: 'nginx:1.27', promote: true, expectedDigest: SHOWN } }))
          .rejects.toThrow('The tag now points to another image');
      } finally {
        restore();
      }
      expect(await store.listForEnvironment(env.id)).toEqual([]);
      const n8n = registry.dockerHub.get('n8nio/n8n')!;
      n8n.tags['3.6.4'] = { ...n8n.tags.latest, digest: 'sha256:' + '4'.repeat(64) };
      await expect(store.launchBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'shown' },
        requestId: '7d405e3f-ac6f-4081-9d9c-3e4f5a6b7c8d', confirmPublicAccess: true, confirmOverrides: ['high_cost'],
        expectedDigest: 'sha256:' + '3'.repeat(64) })).rejects.toMatchObject({ code: 'image_tag_moved', status: 409 });
      expect(await store.listForEnvironment(env.id)).toEqual([]);
      const launched = await store.launchBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'shown' },
        requestId: '7d405e3f-ac6f-4081-9d9c-3e4f5a6b7c8d', confirmPublicAccess: true, confirmOverrides: ['high_cost'],
        expectedDigest: 'sha256:' + '4'.repeat(64) });
      expect((await store.getChange(launched.change.id)).firstImage).toMatchObject({ image: `docker.io/n8nio/n8n@sha256:${'4'.repeat(64)}` });
    });
  });
});
