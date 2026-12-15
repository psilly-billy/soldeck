/**
 * The image read API (`GET /api/images/tags`, `GET /api/images/resolve`, apps/web/src/images-api.ts):
 * its answers and plain errors, with the fake registry of packages/gcp/src/fakes/image-registry.ts.
 * Both routes check the project like every other project read; tests/scope-*.test.ts walk them too.
 */
import { describe, expect, test } from 'vitest';
import { imagesApi, type ImagesApiDependencies } from '../apps/web/src/images-api';
import { GET as tagsRoute } from '../apps/web/src/app/api/images/tags/route';
import { GET as resolveRoute } from '../apps/web/src/app/api/images/resolve/route';
import { ImageProjectNotFound } from '../packages/db/src/image-references';
import { FakeImageRegistry, fakeDigest } from '../packages/gcp/src/fakes/image-registry';
import { isApiRoute } from '../apps/web/src/api-route';
import { parameterDecision } from '../apps/web/src/project-scope';

const PROJECT = '11111111-1111-4111-8111-111111111111';

function api() {
  const registry = new FakeImageRegistry().withMeasuredImages();
  const resolver = registry.resolver();
  const asked: string[] = [];
  const deps: ImagesApiDependencies = {
    resolver: () => resolver,
    projects: async () => ({ project: async (id: string) => {
      asked.push(id);
      if (id !== PROJECT) throw new ImageProjectNotFound();
      return { projectId: 'demo-project' };
    } }),
  };
  return { registry, asked, routes: imagesApi(deps) };
}

const get = (path: string) => new Request(`http://localhost${path}`);

describe('GET /api/images/resolve', () => {
  test('a tag: the digest it names now, the platforms, and the pinned image that would run', async () => {
    const { routes } = api();
    const response = await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent('nginx:1.27')}&projectId=${PROJECT}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({
      canonical: 'docker.io/library/nginx@sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d',
      registry: 'docker-hub', repository: 'docker.io/library/nginx', tag: '1.27',
      digest: 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d',
      platforms: ['linux/amd64', 'linux/arm/v5', 'linux/arm/v7', 'linux/arm64/v8', 'linux/386', 'linux/mips64le', 'linux/ppc64le', 'linux/s390x'],
      defaultTag: false,
    });
  });

  test('no tag: latest is assumed, and the answer says so', async () => {
    const { routes } = api();
    const body = await (await routes.resolve(get(`/api/images/resolve?ref=n8nio/n8n&projectId=${PROJECT}`))).json();
    expect(body).toMatchObject({ tag: 'latest', defaultTag: true, platforms: ['linux/amd64', 'linux/arm64'] });
  });

  test.each([
    ['registry.gitlab.com/owner/app:v1', 400, 'unsupported_registry', 'Images from registry.gitlab.com are not supported yet.'],
    ['ghcr.io/someone/private-app:v1', 403, 'private', 'Soldeck deploys public images from ghcr.io and quay.io only.'],
    ['quay.io/someone/private-app:v1', 403, 'private', 'Soldeck deploys public images from ghcr.io and quay.io only.'],
    ['ghcr.io/stefanprodan/podinfo:no-such-tag', 404, 'not_found', 'ghcr.io has no ghcr.io/stefanprodan/podinfo:no-such-tag.'],
    ['Nginx', 400, 'invalid_reference', 'Image names use lowercase letters only.'],
    ['', 400, 'invalid_reference', 'Enter an image'],
    ['nginx:no-such-tag', 404, 'not_found', 'Docker Hub has no nginx:no-such-tag.'],
    ['someone/private-app', 403, 'private', 'or it is private.'],
    ['arm64v8/nginx', 422, 'no_amd64', 'has no linux/amd64 image'],
    ['tutum/hello-world', 422, 'unsupported_manifest', 'old image format'],
  ])('%j answers %i %s with a plain message', async (ref, status, code, message) => {
    const { routes } = api();
    const response = await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent(ref)}&projectId=${PROJECT}`));
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.error).toBe(code);
    expect(body.message).toContain(message);
  });

  test('rate limited and no answer', async () => {
    const { registry, routes } = api();
    registry.failures.push({ match: 'registry-1.docker.io', answer: 429 });
    const limited = await routes.resolve(get(`/api/images/resolve?ref=nginx:1.27&projectId=${PROJECT}`));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    registry.failures.splice(0, 1, { match: 'auth.docker.io', answer: 'network' });
    const offline = await routes.resolve(get(`/api/images/resolve?ref=nginx:1.27&projectId=${PROJECT}`));
    expect(offline.status).toBe(502);
    expect(await offline.json()).toEqual({ error: 'unavailable',
      message: 'Soldeck could not reach Docker Hub. Check the internet connection of this computer and try again.' });
  });

  test('a ghcr.io or quay.io image: named as the user knows it, and with a region, whether its remote repository exists', async () => {
    const { registry, routes } = api();
    const podinfo = 'sha256:862ca45e61b32392f7941a1bdfdbe5ff8b6899070135f1bdca1c287d0057fc94';
    const plain = await (await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent('ghcr.io/stefanprodan/podinfo:6.7.1')}&projectId=${PROJECT}`))).json();
    expect(plain).toEqual({
      canonical: `ghcr.io/stefanprodan/podinfo@${podinfo}`, registry: 'ghcr', repository: 'ghcr.io/stefanprodan/podinfo', tag: '6.7.1',
      digest: podinfo, platforms: ['linux/amd64', 'linux/arm/v7', 'linux/arm64'], defaultTag: false,
    });
    // No region: Artifact Registry is not asked.
    expect(registry.requests.some(request => request.includes('artifactregistry.googleapis.com'))).toBe(false);
    const withRegion = await (await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent('ghcr.io/stefanprodan/podinfo:6.7.1')}`
      + `&projectId=${PROJECT}&region=europe-west1`))).json();
    expect(withRegion).toMatchObject({ registry: 'ghcr', pullThrough: { repository: 'soldeck-ghcr', location: 'europe-west1', exists: false } });
    // The repository is looked up in the stored project's Google Cloud project, as the signed-in account.
    expect(registry.requests).toContain('GET https://artifactregistry.googleapis.com/v1/projects/demo-project/locations/europe-west1/repositories/soldeck-ghcr');
    registry.withPullThroughRepository('demo-project', 'europe-west1', 'soldeck-quay');
    const quay = await (await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent('quay.io/prometheus/node-exporter:v1.8.2')}`
      + `&projectId=${PROJECT}&region=europe-west1`))).json();
    expect(quay).toMatchObject({ registry: 'quay', canonical: 'quay.io/prometheus/node-exporter@sha256:4032c6d5bfd752342c3e631c2f1de93ba6b86c41db6b167b9a35372c139e7706',
      pullThrough: { repository: 'soldeck-quay', location: 'europe-west1', exists: true } });
    // A Docker Hub image never gets one, region or not.
    const hub = await (await routes.resolve(get(`/api/images/resolve?ref=nginx:1.27&projectId=${PROJECT}&region=europe-west1`))).json();
    expect(hub).not.toHaveProperty('pullThrough');
  });

  test('a repository named like Soldeck\'s that is not its remote repository is refused plainly; a bad region too', async () => {
    const { registry, routes } = api();
    registry.repositories.set('demo-project/europe-west1/soldeck-ghcr', {
      name: 'projects/demo-project/locations/europe-west1/repositories/soldeck-ghcr', format: 'DOCKER', mode: 'STANDARD_REPOSITORY' });
    const response = await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent('ghcr.io/stefanprodan/podinfo:6.7.1')}`
      + `&projectId=${PROJECT}&region=europe-west1`));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'pull_through_conflict',
      message: expect.stringContaining('A repository named soldeck-ghcr already exists in europe-west1 of project demo-project, but it is not a remote repository of ghcr.io') });
    const bad = await routes.resolve(get(`/api/images/resolve?ref=${encodeURIComponent('ghcr.io/stefanprodan/podinfo:6.7.1')}&projectId=${PROJECT}&region=../x`));
    expect([bad.status, (await bad.json()).error]).toEqual([400, 'invalid_reference']);
  });

  test('a project the account cannot reach, or none: "Project not found." and no registry is asked', async () => {
    const { registry, routes } = api();
    for (const projectId of ['22222222-2222-4222-8222-222222222222', 'not-a-uuid', '']) {
      const response = await routes.resolve(get(`/api/images/resolve?ref=nginx:1.27&projectId=${projectId}`));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'project_not_found', message: 'Project not found.' });
    }
    expect(registry.requests).toEqual([]);
  });
});

describe('GET /api/images/tags', () => {
  test('the tags of a Docker Hub image, newest first', async () => {
    const { registry, routes } = api();
    registry.dockerHub.set('n8nio/n8n', { tags: {
      '1.0': { digest: fakeDigest('a'), mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64'], updatedAt: '2025-01-01T00:00:00Z' },
      '2.0': { digest: fakeDigest('b'), mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64'], updatedAt: '2026-01-01T00:00:00Z' },
    } });
    const response = await routes.tags(get(`/api/images/tags?ref=n8nio/n8n&projectId=${PROJECT}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ registry: 'docker-hub', repository: 'docker.io/n8nio/n8n', tags: [
      { tag: '2.0', digest: fakeDigest('b'), updatedAt: '2026-01-01T00:00:00Z' },
      { tag: '1.0', digest: fakeDigest('a'), updatedAt: '2025-01-01T00:00:00Z' },
    ] });
  });

  test('the tags of an Artifact Registry image, as the signed-in account', async () => {
    const { routes } = api();
    const body = await (await routes.tags(get(`/api/images/tags?ref=${encodeURIComponent('us-docker.pkg.dev/cloudrun/container/hello')}&projectId=${PROJECT}`))).json();
    expect(body).toEqual({ registry: 'artifact-registry', repository: 'us-docker.pkg.dev/cloudrun/container/hello', tags: [
      { tag: 'latest', digest: 'sha256:44bfcbb0d45a7e7354093bf16c66c8c3bc955151b5c7c6f52e1c19f008c4c8f6', updatedAt: '2026-12-14T17:25:04.970351Z' },
    ] });
  });

  test('a repository with a tag, an unknown one, another registry', async () => {
    const { routes } = api();
    const withTag = await routes.tags(get(`/api/images/tags?ref=nginx:1.27&projectId=${PROJECT}`));
    expect([withTag.status, (await withTag.json()).message]).toEqual([400, 'Enter the image without a tag to list its tags.']);
    const unknown = await routes.tags(get(`/api/images/tags?ref=someone/nothing&projectId=${PROJECT}`));
    expect(unknown.status).toBe(404);
    const other = await routes.tags(get(`/api/images/tags?ref=registry.gitlab.com/a/b&projectId=${PROJECT}`));
    expect(await other.json()).toMatchObject({ error: 'unsupported_registry' });
  });

  test('the tags of a ghcr.io image: the newest from the registry\'s own list, each with its digest, signature tags left out', async () => {
    const { registry, routes } = api();
    registry.ghcr.set('acme/app', { tags: {
      '1.0': { digest: fakeDigest('a'), mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64'], updatedAt: '2025-01-01T00:00:00Z' },
      '2.0': { digest: fakeDigest('b'), mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64'], updatedAt: '2026-01-01T00:00:00Z' },
    } });
    const response = await routes.tags(get(`/api/images/tags?ref=ghcr.io/acme/app&projectId=${PROJECT}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ registry: 'ghcr', repository: 'ghcr.io/acme/app', tags: [
      { tag: '2.0', digest: fakeDigest('b'), updatedAt: null },
      { tag: '1.0', digest: fakeDigest('a'), updatedAt: null },
    ] });
    // Never the Google token to ghcr.io.
    expect(registry.requests.every(request => !request.includes('googleapis.com'))).toBe(true);
  });

  test('the tags of a quay.io image, newest first, from quay.io\'s tag list', async () => {
    const { routes } = api();
    const body = await (await routes.tags(get(`/api/images/tags?ref=quay.io/prometheus/node-exporter&projectId=${PROJECT}`))).json();
    expect(body).toEqual({ registry: 'quay', repository: 'quay.io/prometheus/node-exporter', tags: [
      { tag: 'v1.8.2', digest: 'sha256:4032c6d5bfd752342c3e631c2f1de93ba6b86c41db6b167b9a35372c139e7706', updatedAt: '2024-07-14T11:59:43.000Z' },
    ] });
    const missing = await routes.tags(get(`/api/images/tags?ref=quay.io/someone/private-app&projectId=${PROJECT}`));
    expect([missing.status, (await missing.json()).error]).toEqual([403, 'private']);
  });
});

describe('the routes', () => {
  test('are wrapped like every API route, and projectId is an address there', () => {
    expect(isApiRoute(tagsRoute)).toBe(true);
    expect(isApiRoute(resolveRoute)).toBe(true);
    expect(parameterDecision('query', 'projectId', '/api/images/tags')).toMatchObject({ kind: 'address', tables: ['cloud_targets'] });
    expect(parameterDecision('query', 'projectId', '/api/images/resolve')).toMatchObject({ kind: 'address', tables: ['cloud_targets'] });
    // Elsewhere it stays the filter it was.
    expect(parameterDecision('query', 'projectId', '/api/activity')).toMatchObject({ kind: 'filter' });
    expect(parameterDecision('query', 'ref', '/api/images/tags')).toBeNull();
  });
});
