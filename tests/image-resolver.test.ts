/**
 * The image resolver (packages/gcp/src/image-resolver.ts, docker-hub-registry.ts) against the fake
 * registry (packages/gcp/src/fakes/image-registry.ts), whose answers were measured by hand against
 * Docker Hub and Artifact Registry. No test reaches a real registry.
 */
import { describe, expect, test } from 'vitest';
import { ImageLookupError, parseImageReference, parseImageRepository, resolveImageReference } from '../packages/core/src/image-reference';
import { FakeImageRegistry, fakeDigest } from '../packages/gcp/src/fakes/image-registry';
import { RegistryImageResolver } from '../packages/gcp/src/image-resolver';
import { DockerHubRegistry } from '../packages/gcp/src/docker-hub-registry';

function registry() {
  const fake = new FakeImageRegistry().withMeasuredImages();
  return { fake, resolver: fake.resolver() };
}

async function lookupError(run: Promise<unknown>): Promise<ImageLookupError> {
  const error = await run.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(ImageLookupError);
  return error as ImageLookupError;
}

describe('Docker Hub', () => {
  test('a tag resolves with an anonymous token and HEAD, and the index lists its platforms', async () => {
    const { fake, resolver } = registry();
    const resolved = await resolveImageReference(parseImageReference('nginx:1.27'), resolver);
    expect(resolved).toEqual({
      canonical: 'docker.io/library/nginx@sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d',
      registry: 'docker-hub', repository: 'docker.io/library/nginx', tag: '1.27',
      digest: 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d',
      platforms: ['linux/amd64', 'linux/arm/v5', 'linux/arm/v7', 'linux/arm64/v8', 'linux/386', 'linux/mips64le', 'linux/ppc64le', 'linux/s390x'],
      defaultTag: false,
    });
    expect(fake.requests).toEqual([
      'GET https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull',
      'HEAD https://registry-1.docker.io/v2/library/nginx/manifests/1.27',
      'GET https://registry-1.docker.io/v2/library/nginx/manifests/sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d',
    ]);
  });

  test('the platforms of a digest are read once (they never change): a second resolve only asks HEAD', async () => {
    const { fake, resolver } = registry();
    await resolveImageReference(parseImageReference('n8nio/n8n'), resolver);
    fake.requests.length = 0;
    const again = await resolveImageReference(parseImageReference('n8nio/n8n:latest'), resolver);
    expect(again.platforms).toEqual(['linux/amd64', 'linux/arm64']);
    expect(fake.requests.map(request => request.split(' ')[0])).toEqual(['GET', 'HEAD']);
  });

  test('a Docker manifest list and a single image', async () => {
    const { resolver } = registry();
    await expect(resolveImageReference(parseImageReference('containous/whoami'), resolver)).resolves.toMatchObject({ platforms: ['linux/amd64', 'linux/arm64'] });
    // The single image's settings come from a blob that Docker Hub redirects; the redirect is followed.
    await expect(resolveImageReference(parseImageReference('jwilder/whoami'), resolver)).resolves.toMatchObject({
      digest: 'sha256:c621c699e1becc851a27716df9773fa9a3f6bccb331e6702330057a688fd1d5a', platforms: ['linux/amd64'] });
  });

  test('a multi-platform image without linux/amd64 is refused', async () => {
    const { resolver } = registry();
    const error = await lookupError(resolveImageReference(parseImageReference('arm64v8/nginx'), resolver));
    expect(error.code).toBe('no_amd64');
    expect(error.message).toContain('has no linux/amd64 image (it offers linux/arm64/v8)');
  });

  test('an old schema 1 image is refused', async () => {
    const { resolver } = registry();
    const error = await lookupError(resolveImageReference(parseImageReference('tutum/hello-world'), resolver));
    expect(error.code).toBe('unsupported_manifest');
    expect(error.message).toContain('old image format');
  });

  test('a tag that does not exist: 404', async () => {
    const { resolver } = registry();
    const error = await lookupError(resolveImageReference(parseImageReference('nginx:no-such-tag'), resolver));
    expect([error.code, error.status, error.message]).toEqual(['not_found', 404, 'Docker Hub has no nginx:no-such-tag. Check the name and the tag.']);
  });

  test('a private or missing repository: 401 insufficient_scope', async () => {
    const { resolver } = registry();
    const error = await lookupError(resolveImageReference(parseImageReference('someone/private-app:v1'), resolver));
    expect(error.code).toBe('private');
    expect(error.message).toContain('Docker Hub has no public image someone/private-app, or it is private.');
  });

  test('the pull limit: 429', async () => {
    const { fake, resolver } = registry();
    fake.failures.push({ match: 'registry-1.docker.io', answer: 429 });
    const error = await lookupError(resolveImageReference(parseImageReference('nginx:1.27'), resolver));
    expect([error.code, error.status]).toEqual(['rate_limited', 429]);
    expect(error.message).toContain('Docker Hub is limiting requests from this computer');
  });

  test('no answer in time', async () => {
    const fake = new FakeImageRegistry().withMeasuredImages();
    fake.failures.push({ match: 'registry-1.docker.io', answer: 'timeout' });
    const resolver = new RegistryImageResolver({ dockerHubFetch: fake.fetch, dockerHubTimeoutMs: 20, accessToken: 'x' });
    const error = await lookupError(resolveImageReference(parseImageReference('nginx:1.27'), resolver));
    expect([error.code, error.status]).toEqual(['timeout', 504]);
    expect(error.message).toBe('Docker Hub did not answer in time. Check the internet connection of this computer and try again.');
  });

  test('no connection, and an answer that is not JSON', async () => {
    const fake = new FakeImageRegistry().withMeasuredImages();
    fake.failures.push({ match: 'auth.docker.io', answer: 'network' });
    const error = await lookupError(resolveImageReference(parseImageReference('nginx:1.27'), fake.resolver()));
    expect(error.message).toBe('Soldeck could not reach Docker Hub. Check the internet connection of this computer and try again.');
    const proxy = new RegistryImageResolver({ accessToken: 'x', dockerHubFetch: async () => new Response('<html>proxy</html>', { status: 200 }) });
    const notJson = await lookupError(resolveImageReference(parseImageReference('nginx:1.27'), proxy));
    expect(notJson.message).toContain('with something that is not JSON');
  });

  test('a HEAD answer without a digest is not trusted', async () => {
    const resolver = new RegistryImageResolver({ accessToken: 'x', dockerHubFetch: async (input) => {
      if (String(input).startsWith('https://auth.docker.io')) return new Response(JSON.stringify({ token: 't' }), { status: 200 });
      return new Response(null, { status: 200, headers: { 'content-type': 'application/vnd.oci.image.index.v1+json' } });
    } });
    const error = await lookupError(resolveImageReference(parseImageReference('nginx:1.27'), resolver));
    expect(error.message).toBe('Docker Hub did not say which digest nginx:1.27 has. Try again.');
  });

  test('a digest the registry answers differently is refused', async () => {
    const { resolver } = registry();
    const asked = `nginx@sha256:${'b'.repeat(64)}`;
    await expect(resolveImageReference(parseImageReference(asked), resolver)).rejects.toThrow('Docker Hub has no nginx@sha256:');
  });

  test('tags, newest first, from Docker Hub\'s public web API', async () => {
    const { fake, resolver } = registry();
    fake.dockerHub.set('library/nginx', { tags: {
      old: { digest: fakeDigest('old'), mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64'], updatedAt: '2024-01-01T00:00:00Z' },
      new: { digest: fakeDigest('new'), mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64'], updatedAt: '2026-01-01T00:00:00Z' },
      v1: { digest: fakeDigest('v1'), mediaType: 'application/vnd.docker.distribution.manifest.v1+prettyjws', platforms: ['linux/amd64'], updatedAt: '2025-01-01T00:00:00Z' },
    } });
    await expect(resolver.listTags(parseImageRepository('nginx'))).resolves.toEqual([
      { tag: 'new', digest: fakeDigest('new'), updatedAt: '2026-01-01T00:00:00Z' },
      { tag: 'old', digest: fakeDigest('old'), updatedAt: '2024-01-01T00:00:00Z' },
    ]);
    expect(fake.requests.at(-1)).toBe('GET https://hub.docker.com/v2/repositories/library/nginx/tags?page_size=100&ordering=last_updated');
    const missing = await lookupError(resolver.listTags(parseImageRepository('someone/nothing')));
    expect([missing.code, missing.message]).toEqual(['not_found', 'Docker Hub has no public image someone/nothing. Check the name; Soldeck deploys only public Docker Hub images.']);
  });

  // Cloud Run reports a revision of an index as the linux/amd64 image it picked (measured on real Cloud Run).
  test('the digests Cloud Run may report for a revision: the image itself and the linux/amd64 images of its index, asked once', async () => {
    const fake = new FakeImageRegistry().withMeasuredImages();
    const hub = new DockerHubRegistry({ fetchImpl: fake.fetch });
    const index = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
    const nginx = { namespace: 'library', name: 'nginx' };
    await expect(hub.cloudRunDigests(nginx, index)).resolves.toEqual([index, fakeDigest(`${index}/linux/amd64`)]);
    const asked = fake.requests.length;
    await hub.cloudRunDigests(nginx, index);
    expect(fake.requests).toHaveLength(asked);
    const single = 'sha256:c621c699e1becc851a27716df9773fa9a3f6bccb331e6702330057a688fd1d5a';
    await expect(hub.cloudRunDigests({ namespace: 'jwilder', name: 'whoami' }, single)).resolves.toEqual([single]);
    await expect(hub.cloudRunDigests({ namespace: 'someone', name: 'private' }, index)).rejects.toMatchObject({ code: 'private' });
  });

  test('the same for an Artifact Registry image index, read as the signed-in account', async () => {
    const fake = new FakeImageRegistry().withMeasuredImages();
    const index = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
    fake.artifactRegistry.set('europe-west1-docker.pkg.dev/my-project/app/nginx', { tags: {
      '1.27': { digest: index, mediaType: 'application/vnd.oci.image.index.v1+json', platforms: ['linux/amd64', 'linux/arm64/v8'], updatedAt: '2026-12-15T00:00:00Z' },
    } });
    const resolver = fake.resolver();
    await expect(resolver.cloudRunDigests(parseImageReference(`europe-west1-docker.pkg.dev/my-project/app/nginx@${index}`)))
      .resolves.toEqual([index, fakeDigest(`${index}/linux/amd64`)]);
    expect(fake.requests.at(-1)).toBe(`GET https://europe-west1-docker.pkg.dev/v2/my-project/app/nginx/manifests/${index}`);
    await expect(resolver.cloudRunDigests(parseImageReference('nginx:1.27'))).resolves.toEqual([]);
  });

  test('an answer without a length (sent in chunks) is stopped at 1 MB, not read to the end', async () => {
    // A chunked or compressed answer has no usable Content-Length. The stream yields 64 kB pieces
    // forever; the reader must stop after about 1 MB.
    let pulled = 0;
    const endless = () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(64 * 1024).fill(32)); },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const hub = new DockerHubRegistry({ fetchImpl: (async () => endless()) as typeof fetch });
    const error = await lookupError(hub.listTags({ namespace: 'library', name: 'nginx' }));
    expect(error.message).toBe('Docker Hub sent more than Soldeck reads for the tags of nginx.');
    expect(pulled).toBeLessThan(40);
  });
});

describe('Artifact Registry, as the signed-in account', () => {
  test('a tag resolves through the REST API, with the account\'s token', async () => {
    const seen: string[] = [];
    const fake = new FakeImageRegistry().withMeasuredImages();
    const resolver = new RegistryImageResolver({ accessToken: 'user-token', readRetry: { delaysMs: [] }, fetchImpl: async (input, init) => {
      seen.push(new Headers(init?.headers).get('authorization') ?? '');
      return fake.fetch(input, init);
    } });
    const resolved = await resolveImageReference(parseImageReference('us-docker.pkg.dev/cloudrun/container/hello'), resolver);
    expect(resolved).toMatchObject({
      canonical: 'us-docker.pkg.dev/cloudrun/container/hello@sha256:44bfcbb0d45a7e7354093bf16c66c8c3bc955151b5c7c6f52e1c19f008c4c8f6',
      tag: 'latest', defaultTag: true, platforms: ['linux/amd64'],
    });
    expect(fake.requests[0]).toBe('GET https://artifactregistry.googleapis.com/v1/projects/cloudrun/locations/us/repositories/container/packages/hello/tags/latest');
    expect(new Set(seen)).toEqual(new Set(['Bearer user-token']));
  });

  test('an unknown tag: 404; a repository the account cannot read: 403; Google busy: 429', async () => {
    const { fake, resolver } = registry();
    const missing = await lookupError(resolveImageReference(parseImageReference('us-docker.pkg.dev/cloudrun/container/hello:nope'), resolver));
    expect([missing.code, missing.status]).toEqual(['not_found', 404]);
    expect(missing.message).toContain('Artifact Registry has no us-docker.pkg.dev/cloudrun/container/hello:nope');
    fake.artifactRegistry.set('europe-docker.pkg.dev/other/private/app', { private: true, tags: {} });
    const denied = await lookupError(resolveImageReference(parseImageReference('europe-docker.pkg.dev/other/private/app:v1'), resolver));
    expect([denied.code, denied.message]).toEqual(['denied',
      'Your Google account cannot read europe-docker.pkg.dev/other/private/app. It needs the Artifact Registry Reader role on that repository or its project.']);
    fake.failures.push({ match: 'artifactregistry.googleapis.com', answer: 429 });
    const busy = await lookupError(resolveImageReference(parseImageReference('us-docker.pkg.dev/cloudrun/container/hello:latest'), resolver));
    expect([busy.code, busy.status]).toEqual(['rate_limited', 429]);
  });

  test('tags, newest first', async () => {
    const { fake, resolver } = registry();
    fake.artifactRegistry.set('europe-docker.pkg.dev/p/r/app', { tags: {
      v1: { digest: fakeDigest('1'), mediaType: 'application/vnd.docker.distribution.manifest.v2+json', platforms: ['linux/amd64'], updatedAt: '2025-01-01T00:00:00Z' },
      v2: { digest: fakeDigest('2'), mediaType: 'application/vnd.docker.distribution.manifest.v2+json', platforms: ['linux/amd64'], updatedAt: '2026-01-01T00:00:00Z' },
      stable: { digest: fakeDigest('2'), mediaType: 'application/vnd.docker.distribution.manifest.v2+json', platforms: ['linux/amd64'], updatedAt: '2026-01-01T00:00:00Z' },
    } });
    await expect(resolver.listTags(parseImageRepository('europe-docker.pkg.dev/p/r/app'))).resolves.toEqual([
      { tag: 'v2', digest: fakeDigest('2'), updatedAt: '2026-01-01T00:00:00Z' },
      { tag: 'stable', digest: fakeDigest('2'), updatedAt: '2026-01-01T00:00:00Z' },
      { tag: 'v1', digest: fakeDigest('1'), updatedAt: '2025-01-01T00:00:00Z' },
    ]);
    expect(fake.requests.at(-1)).toContain('/packages/app/versions?view=FULL&pageSize=100&orderBy=update_time%20desc');
  });

  test('the tag list of a missing repository does not ask to check a tag nobody gave', async () => {
    const { resolver } = registry();
    const missing = await lookupError(resolver.listTags(parseImageRepository('europe-docker.pkg.dev/p/nothing/app')));
    expect(missing.code).toBe('not_found');
    expect(missing.message).toMatch(/Check the address\.$/);
    expect(missing.message).not.toContain('tag');
  });
});
