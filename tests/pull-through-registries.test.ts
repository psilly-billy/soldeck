/**
 * Public registries Soldeck deploys through an Artifact Registry remote repository (ghcr.io, quay.io;
 * docs/adr/0020-pull-public-registries-through-a-remote-repository.md): the anonymous readers
 * (packages/gcp/src/public-registries.ts on oci-registry.ts) and the remote repository itself
 * (packages/gcp/src/pull-through-repository.ts), against the fake of packages/gcp/src/fakes/image-registry.ts,
 * whose answers were measured by hand (ghcr.io, quay.io) or follow the Artifact Registry REST reference
 * (the remote repository and its creation). No test reaches a real registry or Google.
 */
import { describe, expect, test, vi } from 'vitest';
import { DeploymentConflict, ServiceRolloutPending, type DeploymentExecution } from '../packages/core/src/deployments';
import {
  ImageLookupError, isCloudRunReportOf, parseImageReference, parseImageRepository, pullThroughRepositoryOfDeployment, resolveImageReference,
  type PullThroughRepositoryTarget,
} from '../packages/core/src/image-reference';
import { FakeImageRegistry, fakeDigest, OCI_INDEX, SCHEMA1 } from '../packages/gcp/src/fakes/image-registry';
import { GHCR_TAGS_WITH_DIGEST, nextPage } from '../packages/gcp/src/public-registries';
import {
  ensurePullThroughRepository, matchesPullThrough, pullThroughRepositoryBody, readPullThroughRepository,
} from '../packages/gcp/src/pull-through-repository';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { RegistryImageResolver } from '../packages/gcp/src/image-resolver';
import { GcpDeploymentExecutionAdapter } from '../packages/gcp/src/gcp-deployment-adapter';
import { clearUnusedImageMark } from '../packages/gcp/src/image-cleanup';
import { classifySystemResource, systemResourceConfigFromEnv } from '../packages/core/src/system-resources';

const PODINFO = 'sha256:862ca45e61b32392f7941a1bdfdbe5ff8b6899070135f1bdca1c287d0057fc94';
const NODE_EXPORTER = 'sha256:4032c6d5bfd752342c3e631c2f1de93ba6b86c41db6b167b9a35372c139e7706';

/** The fake, a resolver over it, and every Authorization header sent, by host. */
function registry() {
  const fake = new FakeImageRegistry().withMeasuredImages();
  const sent: { host: string; authorization: string | null }[] = [];
  const watched: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    sent.push({ host: url.host, authorization: new Headers(init?.headers).get('authorization') });
    return fake.fetch(input, init);
  };
  const tokens = new GcpUserTokenProvider({ fetchImpl: watched, accessToken: 'google-user-token', account: 'fake@example.com', readRetry: { delaysMs: [] } });
  const resolver = new RegistryImageResolver({ fetchImpl: watched, accessToken: 'google-user-token', account: 'fake@example.com', readRetry: { delaysMs: [] } });
  return { fake, resolver, sent, tokens };
}

async function lookupError(run: Promise<unknown>): Promise<ImageLookupError> {
  const error = await run.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(ImageLookupError);
  return error as ImageLookupError;
}

describe('ghcr.io, read anonymously', () => {
  test('a tag resolves with the token service and HEAD; the index lists its platforms; the Google token never leaves for ghcr.io', async () => {
    const { fake, resolver, sent } = registry();
    await expect(resolveImageReference(parseImageReference('ghcr.io/stefanprodan/podinfo:6.7.1'), resolver)).resolves.toEqual({
      canonical: `ghcr.io/stefanprodan/podinfo@${PODINFO}`, registry: 'ghcr', repository: 'ghcr.io/stefanprodan/podinfo', tag: '6.7.1',
      digest: PODINFO, platforms: ['linux/amd64', 'linux/arm/v7', 'linux/arm64'], defaultTag: false,
    });
    expect(fake.requests).toEqual([
      'GET https://ghcr.io/token?service=ghcr.io&scope=repository%3Astefanprodan%2Fpodinfo%3Apull',
      'HEAD https://ghcr.io/v2/stefanprodan/podinfo/manifests/6.7.1',
      `GET https://ghcr.io/v2/stefanprodan/podinfo/manifests/${PODINFO}`,
    ]);
    expect(sent.filter(request => request.host === 'ghcr.io').every(request => !request.authorization?.includes('google-user-token'))).toBe(true);
  });

  test('a single image reads its platform from its settings file', async () => {
    const { resolver } = registry();
    await expect(resolveImageReference(parseImageReference('ghcr.io/github/super-linter:slim-v5'), resolver)).resolves.toMatchObject({
      digest: 'sha256:25586f44c22b01c465fe00f939fd4d9c5222c71f647dee5f9d07413690067d3e', platforms: ['linux/amd64'] });
  });

  test('a private or missing repository (403 from the token service), a missing tag, a rate limit, no answer: plain messages', async () => {
    const { fake, resolver } = registry();
    const hidden = await lookupError(resolveImageReference(parseImageReference('ghcr.io/someone/private-app:v1'), resolver));
    expect([hidden.code, hidden.message]).toEqual(['private',
      'ghcr.io has no public image ghcr.io/someone/private-app, or it is private. Soldeck deploys public images from ghcr.io and quay.io only.']);
    const missing = await lookupError(resolveImageReference(parseImageReference('ghcr.io/stefanprodan/podinfo:nope'), resolver));
    expect([missing.code, missing.message]).toEqual(['not_found', 'ghcr.io has no ghcr.io/stefanprodan/podinfo:nope. Check the name and the tag.']);
    fake.failures.push({ match: 'ghcr.io/v2/', answer: 429 });
    const limited = await lookupError(resolveImageReference(parseImageReference('ghcr.io/stefanprodan/podinfo:6.7.1'), resolver));
    expect([limited.code, limited.message]).toEqual(['rate_limited', 'ghcr.io is limiting requests from this computer right now. Wait a while and try again.']);
    fake.failures.splice(0, 1, { match: 'ghcr.io/token', answer: 'network' });
    const offline = await lookupError(resolveImageReference(parseImageReference('ghcr.io/stefanprodan/podinfo:6.7.1'), resolver));
    expect(offline.message).toBe('Soldeck could not reach ghcr.io. Check the internet connection of this computer and try again.');
  });

  test('an image without linux/amd64 and an old schema 1 image are refused', async () => {
    const { fake, resolver } = registry();
    fake.ghcr.set('acme/arm', { tags: { v1: { digest: fakeDigest('arm'), mediaType: OCI_INDEX, platforms: ['linux/arm64'], updatedAt: '2026-01-01T00:00:00Z' } } });
    fake.ghcr.set('acme/old', { tags: { v1: { digest: fakeDigest('old'), mediaType: SCHEMA1, platforms: ['linux/amd64'], updatedAt: '2016-01-01T00:00:00Z' } } });
    expect((await lookupError(resolveImageReference(parseImageReference('ghcr.io/acme/arm:v1'), resolver))).code).toBe('no_amd64');
    expect((await lookupError(resolveImageReference(parseImageReference('ghcr.io/acme/old:v1'), resolver))).code).toBe('unsupported_manifest');
  });

  test('the tag list: newest first from the end of the registry\'s pages, signature tags out, each with its digest, at most a bounded number', async () => {
    const { fake, resolver } = registry();
    const tags: Record<string, { digest: string; mediaType: string; platforms: string[]; updatedAt: string }> = {};
    for (let index = 0; index < 1100; index += 1) {
      tags[`1.${index}`] = { digest: fakeDigest(`t${index}`), mediaType: OCI_INDEX, platforms: ['linux/amd64'], updatedAt: new Date(Date.UTC(2020, 0, 1) + index * 60_000).toISOString() };
    }
    fake.ghcr.set('acme/busy', { tags });
    const listed = await resolver.listTags(parseImageRepository('ghcr.io/acme/busy'));
    expect(listed).toHaveLength(GHCR_TAGS_WITH_DIGEST);
    expect(listed[0]).toEqual({ tag: '1.1099', digest: fakeDigest('t1099'), updatedAt: null });
    expect(listed.every(tag => !tag.tag.startsWith('sha256-'))).toBe(true);
    // 2200 names (each tag and its signature) in pages of 1000: three pages, then one HEAD per tag kept.
    expect(fake.requests.filter(request => request.includes('/tags/list'))).toHaveLength(3);
    expect(fake.requests.filter(request => request.startsWith('HEAD '))).toHaveLength(GHCR_TAGS_WITH_DIGEST);
  });

  test('a tag list longer than Soldeck reads is refused plainly, never shown with old tags as the newest', async () => {
    const { fake, resolver } = registry();
    const tags: Record<string, { digest: string; mediaType: string; platforms: string[]; updatedAt: string }> = {};
    // 1600 tags and their signatures: 3200 names, a fourth page Soldeck does not read.
    for (let index = 0; index < 1600; index += 1) {
      tags[`2.${index}`] = { digest: fakeDigest(`u${index}`), mediaType: OCI_INDEX, platforms: ['linux/amd64'], updatedAt: new Date(Date.UTC(2021, 0, 1) + index * 60_000).toISOString() };
    }
    fake.ghcr.set('acme/huge', { tags });
    const refused = await lookupError(resolver.listTags(parseImageRepository('ghcr.io/acme/huge')));
    expect(refused.message).toBe('ghcr.io/acme/huge has more than 3,000 tags, more than Soldeck reads to find the newest ones. Type the tag you want.');
    expect(fake.requests.filter(request => request.startsWith('HEAD '))).toHaveLength(0);
  });

  test('only a next page of the same repository on ghcr.io is followed', () => {
    expect(nextPage('</v2/acme/app/tags/list?last=1.0&n=1000>; rel="next"', 'acme/app')).toBe('/v2/acme/app/tags/list?last=1.0&n=1000');
    expect(nextPage('<https://evil.example/v2/acme/app/tags/list?n=1>; rel="next"', 'acme/app')).toBeNull();
    expect(nextPage('</v2/other/app/tags/list?n=1>; rel="next"', 'acme/app')).toBeNull();
    expect(nextPage(null, 'acme/app')).toBeNull();
  });

  test('the digests Cloud Run may report for an index: its own and its linux/amd64 image\'s', async () => {
    const { resolver } = registry();
    const digests = await resolver.cloudRunDigests(parseImageReference(`ghcr.io/stefanprodan/podinfo@${PODINFO}`));
    expect(digests).toEqual([PODINFO, fakeDigest(`${PODINFO}/linux/amd64`)]);
  });
});

describe('quay.io, read anonymously', () => {
  test('a tag resolves; the manifest list names five platforms', async () => {
    const { resolver, sent } = registry();
    await expect(resolveImageReference(parseImageReference('quay.io/prometheus/node-exporter:v1.8.2'), resolver)).resolves.toMatchObject({
      registry: 'quay', digest: NODE_EXPORTER, platforms: ['linux/amd64', 'linux/arm64/v8', 'linux/arm/v7', 'linux/ppc64le', 'linux/s390x'] });
    expect(sent.filter(request => request.host === 'quay.io').every(request => !request.authorization?.includes('google-user-token'))).toBe(true);
  });

  test('quay.io gives a token for anything; a private or missing repository is refused at the manifest (401)', async () => {
    const { resolver } = registry();
    const error = await lookupError(resolveImageReference(parseImageReference('quay.io/someone/private-app:v1'), resolver));
    expect([error.code, error.message]).toEqual(['private',
      'quay.io has no public image quay.io/someone/private-app, or it is private. Soldeck deploys public images from ghcr.io and quay.io only.']);
  });

  test('the tag list comes from quay.io\'s API, newest first, with digests and times', async () => {
    const { fake, resolver } = registry();
    fake.quay.set('org/app', { tags: {
      old: { digest: fakeDigest('o'), mediaType: OCI_INDEX, platforms: ['linux/amd64'], updatedAt: '2024-01-01T00:00:00.000Z' },
      new: { digest: fakeDigest('n'), mediaType: OCI_INDEX, platforms: ['linux/amd64'], updatedAt: '2026-01-01T00:00:00.000Z' },
    } });
    await expect(resolver.listTags(parseImageRepository('quay.io/org/app'))).resolves.toEqual([
      { tag: 'new', digest: fakeDigest('n'), updatedAt: '2026-01-01T00:00:00.000Z' },
      { tag: 'old', digest: fakeDigest('o'), updatedAt: '2024-01-01T00:00:00.000Z' },
    ]);
    expect(fake.requests).toEqual(['GET https://quay.io/api/v1/repository/org/app/tag/?limit=100&onlyActiveTags=true']);
  });
});

describe('Soldeck\'s remote repository', () => {
  const target: PullThroughRepositoryTarget = { registry: 'ghcr', repository: 'soldeck-ghcr', projectId: 'demo-project', region: 'europe-west1' };

  test('what Soldeck creates: Docker, remote, ghcr.io as its upstream without credentials, the cleanup policy, Soldeck\'s labels', () => {
    expect(pullThroughRepositoryBody(target)).toEqual({
      format: 'DOCKER', mode: 'REMOTE_REPOSITORY',
      description: 'Soldeck: public images from ghcr.io, pulled through for Cloud Run',
      labels: { 'managed-by': 'soldeck', 'soldeck-purpose': 'pull-through-ghcr' },
      remoteRepositoryConfig: { description: 'ghcr.io (public images, no credentials)', dockerRepository: { customRepository: { uri: 'https://ghcr.io' } } },
      cleanupPolicies: {
        'soldeck-keep-recent': { id: 'soldeck-keep-recent', action: 'KEEP', mostRecentVersions: { keepCount: 3 } },
        'soldeck-delete-old': { id: 'soldeck-delete-old', action: 'DELETE', condition: { tagState: 'ANY', olderThan: '2592000s' } },
      },
      cleanupPolicyDryRun: false,
      vulnerabilityScanningConfig: { enablementConfig: 'DISABLED' },
    });
    expect(pullThroughRepositoryBody({ ...target, registry: 'quay', repository: 'soldeck-quay' }).remoteRepositoryConfig.dockerRepository.customRepository.uri)
      .toBe('https://quay.io');
  });

  test('only a remote Docker repository of the same upstream counts as Soldeck\'s (Google may store the uri with a final /)', () => {
    const remote = { format: 'DOCKER', mode: 'REMOTE_REPOSITORY', remoteRepositoryConfig: { dockerRepository: { customRepository: { uri: 'https://ghcr.io/' } } } };
    expect(matchesPullThrough(remote, target)).toBe(true);
    expect(matchesPullThrough({ ...remote, mode: 'STANDARD_REPOSITORY' }, target)).toBe(false);
    expect(matchesPullThrough({ ...remote, remoteRepositoryConfig: { dockerRepository: { customRepository: { uri: 'https://quay.io' } } } }, target)).toBe(false);
    expect(matchesPullThrough({ ...remote, remoteRepositoryConfig: { dockerRepository: { publicRepository: 'DOCKER_HUB' } } }, target)).toBe(false);
  });

  test('read: absent (404), Soldeck\'s, or another repository with that id (refused plainly)', async () => {
    const { fake, tokens } = registry();
    await expect(readPullThroughRepository(tokens, target)).resolves.toEqual({ exists: false });
    fake.withPullThroughRepository('demo-project', 'europe-west1', 'soldeck-ghcr');
    await expect(readPullThroughRepository(tokens, target)).resolves.toEqual({ exists: true });
    fake.repositories.set('demo-project/europe-west1/soldeck-ghcr', { format: 'DOCKER', mode: 'STANDARD_REPOSITORY' });
    expect((await lookupError(readPullThroughRepository(tokens, target))).code).toBe('pull_through_conflict');
    fake.repositories.delete('demo-project/europe-west1/soldeck-ghcr');
    fake.failures.push({ match: 'repositories/soldeck-ghcr', answer: 403 });
    const denied = await lookupError(readPullThroughRepository(tokens, target));
    expect([denied.code, denied.message]).toEqual(['denied', 'Your Google account cannot read the Artifact Registry repository soldeck-ghcr in europe-west1 '
      + 'of project demo-project. It needs the Artifact Registry Reader role in that project (artifactregistry.repositories.get).']);
  });

  test('ensure: creates it only when approved, waits for the operation, and says what it made', async () => {
    const { fake, tokens } = registry();
    const refused = await lookupError(ensurePullThroughRepository(tokens, target, false, { pollIntervalMs: 0 }));
    expect(refused.message).toContain('does not exist (it was deleted after this deploy was asked for). Deploy the image again');
    expect(fake.createdRepositories).toEqual([]);
    const line = await ensurePullThroughRepository(tokens, target, true, { pollIntervalMs: 0 });
    expect(line).toBe('Created the Artifact Registry repository soldeck-ghcr in europe-west1 of project demo-project, a remote repository of ghcr.io, '
      + 'to pull this image through. Versions cached more than 30 days ago are deleted, except the 3 most recent of each image.');
    expect(fake.createdRepositories).toEqual([{ key: 'demo-project/europe-west1/soldeck-ghcr', body: pullThroughRepositoryBody(target) }]);
    expect(fake.requests).toContain('POST https://artifactregistry.googleapis.com/v1/projects/demo-project/locations/europe-west1/repositories?repositoryId=soldeck-ghcr');
    // There now: nothing is created again.
    await expect(ensurePullThroughRepository(tokens, target, true, { pollIntervalMs: 0 })).resolves.toBeNull();
    expect(fake.createdRepositories).toHaveLength(1);
  });

  test('ensure: when another deploy creates it at the same moment, the log does not claim this one did', async () => {
    const { fake } = registry();
    const racing: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'POST') fake.withPullThroughRepository('demo-project', 'europe-west1', 'soldeck-ghcr');
      return fake.fetch(input, init);
    };
    const tokens = new GcpUserTokenProvider({ fetchImpl: racing, accessToken: 'google-user-token', account: 'fake@example.com', readRetry: { delaysMs: [] } });
    expect(await ensurePullThroughRepository(tokens, target, true, { pollIntervalMs: 0 })).toBe('Another deploy created the Artifact Registry repository '
      + 'soldeck-ghcr in europe-west1 of project demo-project meanwhile; this deploy pulls the image through it.');
    expect(fake.createdRepositories).toEqual([]);
  });

  test('ensure: a creation that failed in Google, or Google that did not answer, says so plainly', async () => {
    const { fake, tokens } = registry();
    fake.failures.push({ match: 'repositories?repositoryId=', answer: 503 });
    const busy = await lookupError(ensurePullThroughRepository(tokens, target, true, { pollIntervalMs: 0 }));
    expect([busy.code, busy.message]).toEqual(['unavailable',
      'Artifact Registry did not answer while Soldeck created the Artifact Registry repository soldeck-ghcr in europe-west1 of project demo-project. Try again in a minute.']);
  });
});

describe('the deployment makes sure the remote repository is there before Cloud Run is told the image', () => {
  const mirror = `europe-west1-docker.pkg.dev/demo-project/soldeck-ghcr/stefanprodan/podinfo@${PODINFO}`;
  const execution = (createPullThroughRepository?: true, image = mirror): DeploymentExecution => ({
    deploymentId: '11111111-2222-3333-4444-555555555555', organizationId: 'org-1', environmentId: 'env-1',
    projectId: 'demo-project', region: 'europe-west1', managedResourceId: 'res-1', resourceName: 'web', resourceType: 'service',
    source: { sourceType: 'image_digest', image, ...(image.includes('/soldeck-ghcr/') ? { imageReference: 'ghcr.io/stefanprodan/podinfo:6.7.1' } : {}),
      ...(createPullThroughRepository ? { createPullThroughRepository } : {}) }, commitSha: '',
  });
  const hooks = { checkpoint: null, save: async () => {}, allowPromotion: async () => true };

  function adapter() {
    const { fake, tokens } = registry();
    const cloud = new GcpDeploymentExecutionAdapter({ pollIntervalMs: 0 }, tokens);
    const rollout = vi.spyOn(cloud as unknown as { rolloutServiceRevision: () => Promise<unknown> }, 'rolloutServiceRevision')
      .mockImplementation(async () => ({ revisionName: 'web-1', promoted: true }));
    return { fake, cloud, rollout };
  }

  test('creates it when the user approved it with this deploy, and says so in the log', async () => {
    const { fake, cloud, rollout } = adapter();
    const log: string[] = [];
    await expect(cloud.rolloutService(execution(true), mirror, async line => { log.push(line); }, hooks)).resolves.toBeTruthy();
    expect(fake.createdRepositories.map(created => created.key)).toEqual(['demo-project/europe-west1/soldeck-ghcr']);
    expect(log[0]).toContain('Created the Artifact Registry repository soldeck-ghcr in europe-west1');
    expect(rollout).toHaveBeenCalledOnce();
    // Once there, a later deploy (also with the flag) creates nothing and logs nothing about it.
    log.length = 0;
    await cloud.rolloutService(execution(true), mirror, async line => { log.push(line); }, hooks);
    expect(fake.createdRepositories).toHaveLength(1);
    expect(log).toEqual([]);
  });

  test('without approval a missing repository fails the deploy plainly and nothing is created', async () => {
    const { fake, cloud, rollout } = adapter();
    const failed = await cloud.rolloutService(execution(), mirror, async () => {}, hooks).catch(error => error);
    expect(failed).toBeInstanceOf(DeploymentConflict);
    expect(failed.message).toContain('Deploy the image again');
    expect(fake.createdRepositories).toEqual([]);
    expect(rollout).not.toHaveBeenCalled();
  });

  test('a refusal Google gives for good fails the deploy at once with its reason, and is not sent again', async () => {
    const { fake, cloud, rollout } = adapter();
    fake.failures.push({ match: 'repositories?repositoryId=', answer: 400 });
    const refused = await ensurePullThroughRepository(new GcpUserTokenProvider({ fetchImpl: fake.fetch, accessToken: 'google-user-token',
      account: 'fake@example.com', readRetry: { delaysMs: [] } }), { registry: 'ghcr', repository: 'soldeck-ghcr', projectId: 'demo-project', region: 'europe-west1' },
    true, { pollIntervalMs: 0 }).catch(error => error);
    expect([refused.code, refused.message]).toEqual(['refused',
      'Artifact Registry refused to create the Artifact Registry repository soldeck-ghcr in europe-west1 of project demo-project: HTTP 400']);
    const posts = () => fake.requests.filter(request => request.startsWith('POST ')).length;
    const before = posts();
    const failed = await cloud.rolloutService(execution(true), mirror, async () => {}, hooks).catch(error => error);
    expect(failed).toBeInstanceOf(DeploymentConflict);
    expect(failed.message).toContain('Artifact Registry refused to create the Artifact Registry repository soldeck-ghcr');
    expect(posts() - before).toBe(1);
    expect(rollout).not.toHaveBeenCalled();
  });

  test('a creation operation that ends in a final error fails the deploy; one Google may finish later leaves it waiting', async () => {
    const { fake, cloud, rollout } = adapter();
    fake.creationError = { code: 9, message: 'Precondition check failed.' };
    const failed = await cloud.rolloutService(execution(true), mirror, async () => {}, hooks).catch(error => error);
    expect(failed).toBeInstanceOf(DeploymentConflict);
    expect(failed.message).toBe('Artifact Registry could not create the Artifact Registry repository soldeck-ghcr in europe-west1 of project demo-project: '
      + 'Precondition check failed.');
    fake.creationError = { code: 14, message: 'The service is currently unavailable.' };
    await expect(cloud.rolloutService(execution(true), mirror, async () => {}, hooks)).rejects.toBeInstanceOf(ServiceRolloutPending);
    expect(fake.createdRepositories).toEqual([]);
    expect(rollout).not.toHaveBeenCalled();
  });

  test('Google not answering leaves the deploy waiting to try again; another project is refused', async () => {
    const { fake, cloud, rollout } = adapter();
    fake.failures.push({ match: 'repositories', answer: 503 });
    await expect(cloud.rolloutService(execution(true), mirror, async () => {}, hooks)).rejects.toBeInstanceOf(ServiceRolloutPending);
    fake.failures.length = 0;
    const elsewhere = mirror.replace('demo-project', 'other-project');
    await expect(cloud.rolloutService(execution(true, elsewhere), elsewhere, async () => {}, hooks))
      .rejects.toThrow("in Soldeck's repository of another project or region");
    expect(rollout).not.toHaveBeenCalled();
  });

  test('an Artifact Registry image given by its own address is deployed as it is, whatever its repository is called', async () => {
    const { fake, cloud, rollout } = adapter();
    fake.requests.length = 0;
    // A repository that only has the name, in another region or project, or in this one: no repository step, no refusal.
    for (const typed of [`us-east1-docker.pkg.dev/demo-project/soldeck-ghcr/team/app@${PODINFO}`,
      `europe-west1-docker.pkg.dev/someone-else/soldeck-quay/team/app@${PODINFO}`,
      `europe-west1-docker.pkg.dev/demo-project/soldeck-ghcr/team/app@${PODINFO}`]) {
      const plain: DeploymentExecution = { ...execution(undefined, typed), source: { sourceType: 'image_digest', image: typed } };
      await expect(cloud.rolloutService(plain, typed, async () => {}, hooks)).resolves.toBeTruthy();
    }
    expect(fake.requests).toEqual([]);
    expect(rollout).toHaveBeenCalledTimes(3);
    // The reference the user gave must be that same image: another one is not a pull-through deploy either.
    expect(pullThroughRepositoryOfDeployment(mirror, 'ghcr.io/stefanprodan/podinfo:6.7.1')).toMatchObject({ repository: 'soldeck-ghcr' });
    expect(pullThroughRepositoryOfDeployment(mirror, 'ghcr.io/someone/else:1')).toBeNull();
    expect(pullThroughRepositoryOfDeployment(mirror, 'quay.io/stefanprodan/podinfo:6.7.1')).toBeNull();
    expect(pullThroughRepositoryOfDeployment(mirror, null)).toBeNull();
  });

  test('an ordinary image, or a rollout already submitted, asks nothing about the remote repository', async () => {
    const { fake, cloud, rollout } = adapter();
    const plain = `europe-west1-docker.pkg.dev/demo-project/app/web@${PODINFO}`;
    fake.requests.length = 0;
    await cloud.rolloutService(execution(undefined, plain), plain, async () => {}, hooks);
    await cloud.rolloutService(execution(), mirror, async () => {}, { ...hooks, checkpoint: { submitted: true } as never });
    expect(fake.requests).toEqual([]);
    expect(rollout).toHaveBeenCalledTimes(2);
  });
});

describe('the rollout check of an image pulled through the remote repository', () => {
  const mirror = `europe-west1-docker.pkg.dev/demo-project/soldeck-ghcr/stefanprodan/podinfo@${PODINFO}`;

  test('Cloud Run reporting the linux/amd64 image is accepted only when the registry lists it', async () => {
    const { fake } = registry();
    fake.withPullThroughRepository('demo-project', 'europe-west1', 'soldeck-ghcr');
    const cloud = new GcpDeploymentExecutionAdapter({ fetchImpl: fake.fetch, accessToken: 'google-user-token', account: 'fake@example.com', readRetry: { delaysMs: [] } });
    const runs = (reported: string) => (cloud as unknown as { candidateRunsImage(image: string, reported: string): Promise<boolean> })
      .candidateRunsImage(mirror, reported);
    const amd64 = mirror.replace(PODINFO, fakeDigest(`${PODINFO}/linux/amd64`));
    // What Cloud Run reports for an index: the same repository, the child it pulled.
    expect(isCloudRunReportOf(mirror, amd64)).toBe(true);
    expect(isCloudRunReportOf(mirror, `ghcr.io/stefanprodan/podinfo@${PODINFO}`)).toBe(false);
    expect(await runs(amd64)).toBe(true);
    expect(await runs(mirror.replace(PODINFO, fakeDigest(`${PODINFO}/linux/arm64`)))).toBe(false);
    expect(await runs(mirror.replace(PODINFO, 'sha256:' + '7'.repeat(64)))).toBe(false);
    // Asked through Google's registry with the user's token, never ghcr.io itself.
    expect(fake.requests.every(request => !request.includes('ghcr.io/'))).toBe(true);
  });
});

describe('image cleanup and Soldeck system resources leave the remote repositories alone', () => {
  test('a deploy from the remote repository clears no mark and asks nothing', async () => {
    const request = vi.fn(async () => { throw new Error('nothing may be asked'); });
    expect(await clearUnusedImageMark(request as never, `europe-west1-docker.pkg.dev/demo-project/soldeck-ghcr/stefanprodan/podinfo@${PODINFO}`)).toBeNull();
    expect(await clearUnusedImageMark(request as never, `europe-west1-docker.pkg.dev/demo-project/soldeck-quay/prometheus/node-exporter@${NODE_EXPORTER}`)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  test('soldeck-ghcr and soldeck-quay are shown as Soldeck system resources, asked about before deleting', () => {
    for (const id of ['soldeck-ghcr', 'soldeck-quay']) {
      const found = classifySystemResource({ projectId: 'p', kind: 'artifact_repository', name: `projects/p/locations/eu/repositories/${id}` },
        systemResourceConfigFromEnv({} as unknown as NodeJS.ProcessEnv));
      expect(found?.role).toBe('pull_through_repository');
    }
    expect(classifySystemResource({ projectId: 'p', kind: 'artifact_repository', name: 'soldeck-gitlab' },
      systemResourceConfigFromEnv({} as unknown as NodeJS.ProcessEnv))).toBeNull();
  });
});
