import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deployedImageLabel, friendlyReference, imageDeploymentChip, imageReferenceProblem, parseImageReference, revisionImageLabel, runningImageLabel,
  shortDigest,
} from '../apps/web/src/lib/image-reference';
import {
  fetchImageTags, ImageApiError, imageApiUrls, isTagMovedRefusal, resolveImage, sortTagsNewestFirst, withExpectedDigest,
} from '../apps/web/src/lib/image-api';
import {
  defaultTagNote, lacksCloudRunPlatform, pickerLookup, platformLabel, referenceWithTag, resolvedPreview, tagUpdatedLabel,
} from '../apps/web/src/components/services/image-picker-model';
import {
  DEFAULT_SERVICE_SIZING, isRequestedDeployment, serviceNameFromImage, validateImageDeploy,
} from '../apps/web/src/components/services/container-image-deploy-model';

const DIGEST = `sha256:${'ab12cd34ef56'.padEnd(64, '0')}`;
const AR = 'europe-docker.pkg.dev/my-project/app/web';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('image references on the page', () => {
  it.each([
    ['nginx', 'docker-hub', 'docker.io/library/nginx:latest', true],
    ['nginx:1.27', 'docker-hub', 'docker.io/library/nginx:1.27', false],
    ['library/nginx:1.27', 'docker-hub', 'docker.io/library/nginx:1.27', false],
    ['n8nio/n8n:latest', 'docker-hub', 'docker.io/n8nio/n8n:latest', false],
    ['docker.io/n8nio/n8n:3.6.4', 'docker-hub', 'docker.io/n8nio/n8n:3.6.4', false],
    [`nginx@${DIGEST}`, 'docker-hub', `docker.io/library/nginx@${DIGEST}`, false],
    [`${AR}:v2`, 'artifact-registry', `${AR}:v2`, false],
    [`${AR}@${DIGEST}`, 'artifact-registry', `${AR}@${DIGEST}`, false],
    [`  ${AR}:V2-rc.1  `, 'artifact-registry', `${AR}:V2-rc.1`, false],
  ])('accepts %s', (input, registry, canonical, defaultTag) => {
    const result = parseImageReference(input);
    expect(result).toMatchObject({ ok: true, reference: { registry, canonical, defaultTag } });
  });

  it.each([
    ['', /^Enter an image, for example nginx:1\.27/],
    ['ghcr.io/acme/app:1', /^Images from ghcr\.io are not supported yet\. Use an Artifact Registry image/],
    ['quay.io/acme/app', /^Images from quay\.io are not supported yet\./],
    ['gcr.io/p/app:1', /^Container Registry \(gcr\.io\) is not supported\./],
    ['localhost:5000/app:1', /^A registry address with a port \(localhost:5000\) is not supported\./],
    ['Nginx:1.27', /^Image names use lowercase letters only\./],
    ['a/b/c:1', /^A Docker Hub image is NAME or NAMESPACE\/NAME/],
    ['europe-docker.pkg.dev/p/app:1', /^An Artifact Registry image is REGION-docker\.pkg\.dev\/PROJECT\/REPOSITORY\/IMAGE\./],
    [`${AR}/../x:1`, /no empty parts, "\." or "\.\."/],
    [`nginx@sha256:${'a'.repeat(63)}`, /exactly 64 lowercase hex characters/],
    [`nginx@sha512:${'a'.repeat(64)}`, /^Only sha256 digests are supported/],
    ['nginx:-bad', /^A tag has 1 to 128/],
    ['https://nginx:1.27', /without https:\/\//],
    ['nginx 1.27', /no spaces/],
  ])('refuses %j with a plain message', (input, message) => {
    expect(imageReferenceProblem(input)).toMatch(message);
  });

  it('shows a deployed tag with its digest, and an older digest-only deployment as before', () => {
    expect(deployedImageLabel({ image: `docker.io/library/nginx@${DIGEST}`, imageReference: 'docker.io/library/nginx:1.27' }))
      .toBe('nginx:1.27 (sha256:ab12cd34ef56…)');
    expect(deployedImageLabel({ image: `${AR}@${DIGEST}`, imageReference: `${AR}:v2` })).toBe(`${AR}:v2 (sha256:ab12cd34ef56…)`);
    expect(deployedImageLabel({ image: `${AR}@${DIGEST}` })).toBe(`${AR}@${DIGEST}`);
    expect(deployedImageLabel({ image: `${AR}@${DIGEST}`, imageReference: null })).toBe(`${AR}@${DIGEST}`);
    expect(imageDeploymentChip({ image: `${AR}@${DIGEST}` })).toBe('Image digest');
    expect(imageDeploymentChip({ image: `docker.io/n8nio/n8n@${DIGEST}`, imageReference: 'docker.io/n8nio/n8n:3.6.4' }))
      .toBe('n8nio/n8n:3.6.4 (sha256:ab12cd34ef56…)');
    expect(friendlyReference('docker.io/library/nginx:1.27')).toBe('nginx:1.27');
    expect(friendlyReference(`${AR}:v2`)).toBe(`${AR}:v2`);
    expect(shortDigest(DIGEST)).toBe('sha256:ab12cd34ef56…');
  });

  it('finds the tag of a running digest in the deployments that pinned it', () => {
    const deployments = [
      { image: `${AR}@${'sha256:' + 'f'.repeat(64)}`, imageReference: `${AR}:v1` },
      { image: `${AR}@${DIGEST}`, imageReference: `${AR}:v2` },
    ];
    expect(runningImageLabel(`${AR}@${DIGEST}`, deployments)).toBe(`${AR}:v2 (sha256:ab12cd34ef56…)`);
    expect(runningImageLabel(`${AR}@sha256:${'c'.repeat(64)}`, deployments)).toBe(`${AR}@sha256:${'c'.repeat(64)}`);
    expect(runningImageLabel(null, deployments)).toBeNull();
  });
});

describe('image picker model', () => {
  it('lists tags and resolves a tag, looks nothing up for a digest or an invalid value', () => {
    expect(pickerLookup('nginx')).toMatchObject({ tagsFor: 'docker.io/library/nginx', resolve: 'nginx', problem: null });
    expect(pickerLookup('nginx:1.27')).toMatchObject({ tagsFor: 'docker.io/library/nginx', resolve: 'nginx:1.27' });
    expect(pickerLookup(`${AR}@${DIGEST}`)).toMatchObject({ tagsFor: null, resolve: null, problem: null });
    expect(pickerLookup('ghcr.io/a/b')).toMatchObject({ tagsFor: null, resolve: null, problem: expect.stringMatching(/ghcr\.io/) });
    expect(pickerLookup('  ')).toEqual({ reference: null, problem: null, tagsFor: null, resolve: null });
  });

  it('keeps the name as typed when a tag is picked', () => {
    expect(referenceWithTag('nginx', '1.27')).toBe('nginx:1.27');
    expect(referenceWithTag('nginx:latest', '1.27')).toBe('nginx:1.27');
    expect(referenceWithTag(`${AR}:v1`, 'v2')).toBe(`${AR}:v2`);
  });

  it('says what will run, the tag date, and when linux/amd64 is missing', () => {
    expect(resolvedPreview('nginx:1.27', { digest: DIGEST, platforms: ['linux/amd64', 'linux/arm64'] }))
      .toBe('nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)');
    expect(resolvedPreview(`${AR}:v2`, { digest: DIGEST, platforms: [] })).toBe(`${AR}:v2 → digest sha256:ab12cd34ef56…`);
    expect(platformLabel(['linux/arm64'])).toBe('(linux/arm64)');
    expect(lacksCloudRunPlatform({ platforms: ['linux/arm64'] })).toBe(true);
    expect(lacksCloudRunPlatform({ platforms: [] })).toBe(false);
    // A linux/amd64 variant runs on Cloud Run, as the server accepts it.
    expect(lacksCloudRunPlatform({ platforms: ['linux/amd64/v2', 'linux/arm64'] })).toBe(false);
    expect(platformLabel(['linux/arm64', 'linux/amd64/v2'])).toBe('(linux/amd64/v2)');
    expect(tagUpdatedLabel({ updatedAt: '2026-12-02T23:34:08.287169Z' })).toBe('updated 2026-12-02');
    expect(tagUpdatedLabel({ updatedAt: null })).toBe('');
    const parsed = parseImageReference('nginx');
    expect(parsed.ok && defaultTagNote(parsed.reference)).toMatch(/uses the tag latest/);
  });

  it('sorts tags newest first, undated last', () => {
    const tags = sortTagsNewestFirst([
      { tag: 'old', digest: DIGEST, updatedAt: '2025-01-01T00:00:00Z' },
      { tag: 'undated', digest: DIGEST, updatedAt: null },
      { tag: 'new', digest: DIGEST, updatedAt: '2026-12-01T00:00:00Z' },
    ]);
    expect(tags.map(tag => tag.tag)).toEqual(['new', 'old', 'undated']);
  });
});

describe('deploy form with tags and Docker Hub', () => {
  const base = { name: 'web', sizing: DEFAULT_SERVICE_SIZING, confirmationText: '', confirmationName: '' };

  it('accepts a Docker Hub tag and an Artifact Registry tag, and still the old digest', () => {
    for (const image of ['nginx:1.27', 'n8nio/n8n:latest', `${AR}:v2`, `${AR}@${DIGEST}`]) {
      expect(validateImageDeploy({ ...base, image })).toBeNull();
    }
    expect(validateImageDeploy({ ...base, image: 'ghcr.io/a/b:1' })).toMatch(/^Images from ghcr\.io are not supported yet/);
  });

  it('suggests a service name from a tag or Docker Hub image', () => {
    expect(serviceNameFromImage('n8nio/n8n:latest')).toBe('n8n');
    expect(serviceNameFromImage('nginx:1.27')).toBe('nginx');
    expect(serviceNameFromImage(`${AR}:v2`)).toBe('web');
    expect(serviceNameFromImage(`${AR}@${DIGEST}`)).toBe('web');
  });

  it('recognises the deployment Soldeck started for a tag by its recorded canonical reference', () => {
    const item = { image: `docker.io/library/nginx@${DIGEST}`, imageReference: 'docker.io/library/nginx:1.27' };
    expect(isRequestedDeployment(item, 'nginx:1.27')).toBe(true);
    expect(isRequestedDeployment(item, 'nginx:1.28')).toBe(false);
    expect(isRequestedDeployment({ image: `docker.io/library/nginx@${DIGEST}` }, 'nginx:1.27', `docker.io/library/nginx@${DIGEST}`)).toBe(true);
    expect(isRequestedDeployment({ image: `${AR}@${DIGEST}` }, `${AR}@${DIGEST}`)).toBe(true);
  });
});

describe('image API client', () => {
  function answer(status: number, body: unknown) {
    const fetchMock = vi.fn(async () => Response.json(body, { status }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('reads tags newest first and resolves a reference, with the project in the query', async () => {
    const fetchMock = answer(200, { registry: 'docker-hub', repository: 'docker.io/library/nginx', tags: [
      { tag: '1.26', digest: DIGEST, updatedAt: '2026-01-01T00:00:00Z' },
      { tag: '1.27', digest: DIGEST, updatedAt: '2026-11-01T00:00:00Z' },
      { tag: 42, digest: DIGEST },
    ] });
    const list = await fetchImageTags('docker.io/library/nginx', 't-1');
    expect(list.tags.map(tag => tag.tag)).toEqual(['1.27', '1.26']);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(imageApiUrls.tags('docker.io/library/nginx', 't-1'));
    expect(imageApiUrls.resolve('nginx:1.27', 't 1')).toBe('/api/images/resolve?ref=nginx%3A1.27&projectId=t%201');
    answer(200, { canonical: `docker.io/library/nginx@${DIGEST}`, registry: 'docker-hub', repository: 'docker.io/library/nginx',
      tag: '1.27', digest: DIGEST, platforms: ['linux/amd64'] });
    expect(await resolveImage('nginx:1.27', 't-1')).toMatchObject({ digest: DIGEST, platforms: ['linux/amd64'] });
  });

  it('passes the server plain message on as it is, and knows a rate limit', async () => {
    answer(404, { error: 'not_found', message: 'Docker Hub has no image n8nio/n8n:nope.' });
    await expect(resolveImage('n8nio/n8n:nope', 't-1')).rejects.toMatchObject({
      message: 'Docker Hub has no image n8nio/n8n:nope.', code: 'not_found', rateLimited: false,
    });
    answer(429, { error: 'rate_limited', message: 'Docker Hub is limiting requests. Wait a few minutes.' });
    const error = await fetchImageTags('docker.io/library/nginx', 't-1').catch(failure => failure as ImageApiError);
    expect(error).toBeInstanceOf(ImageApiError);
    expect(error).toMatchObject({ message: 'Docker Hub is limiting requests. Wait a few minutes.', rateLimited: true });
    // Soldeck's usual `{ error: message, code }` shape is read too.
    answer(403, { error: 'Your Google account cannot read this repository.', code: 'gcp_permission_denied' });
    await expect(resolveImage(`${AR}:v2`, 't-1')).rejects.toMatchObject({ message: 'Your Google account cannot read this repository.' });
  });
});

describe('Activity names an image deploy by tag', () => {
  it('shows the tag and the digest it was pinned to, and keeps older titles', async () => {
    const { activityEventTitle } = await import('../apps/web/src/lib/activity');
    type Entry = Parameters<typeof activityEventTitle>[1][number];
    const entry = (details: Record<string, unknown>) => ({ id: 'a-1', action: 'deployment_requested', outcome: 'queued', details } as unknown as Entry);
    const tagged = entry({ deploymentId: 'dep-1', commitSha: '', image: `docker.io/library/nginx@${DIGEST}`, imageReference: 'docker.io/library/nginx:1.27' });
    expect(activityEventTitle('deployment', [tagged], tagged)).toBe('Deploy nginx:1.27 (sha256:ab12cd34ef56…)');
    const digestOnly = entry({ deploymentId: 'dep-2', commitSha: '', image: `${AR}@${DIGEST}` });
    expect(activityEventTitle('deployment', [digestOnly], digestOnly)).toBe('Deployment');
    const git = entry({ deploymentId: 'dep-3', commitSha: 'abcdef1234567' });
    expect(activityEventTitle('deployment', [git], git)).toBe('Deploy @ abcdef1');
  });
});

describe('a revision of a Docker Hub image', () => {
  // As real Cloud Run reported it: the revision names Google's mirror and the linux/amd64 digest.
  const deployment = {
    image: 'docker.io/library/nginx@sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d',
    imageReference: 'docker.io/library/nginx:1.27',
  };
  const mirrored = 'mirror.gcr.io/library/nginx@sha256:fafd5f55296511cd0f1c991efa0cb85f323449bf643f3b6d760c6542f020d6e5';
  it('reads like its deployment: the tag and the digest that was deployed', () => {
    expect(revisionImageLabel(mirrored, deployment)).toBe('nginx:1.27 (sha256:6784fb0834aa…)');
  });
  it('without a deployment, or for another image, shows what Cloud Run reports', () => {
    expect(revisionImageLabel(mirrored, undefined)).toBe(mirrored);
    const ar = `${AR}@${DIGEST}`;
    expect(revisionImageLabel(ar, { image: ar, imageReference: `${AR}:v2` })).toBe(`${AR}:v2 (sha256:ab12cd34ef56…)`);
    expect(revisionImageLabel(ar, undefined)).toBe(ar);
  });
});

describe('the digest a deploy sends, and the refusal of a moved tag', () => {
  const digest = `sha256:${'ab12cd34ef56'.padEnd(64, '0')}`;
  it('sends the digest the field showed for a tag; nothing for a digest typed or nothing shown', () => {
    expect(withExpectedDigest('nginx:1.27', { digest })).toEqual({ expectedDigest: digest });
    expect(withExpectedDigest(`nginx@${digest}`, { digest })).toEqual({});
    expect(withExpectedDigest('nginx:1.27', null)).toEqual({});
    expect(withExpectedDigest('  ', { digest })).toEqual({});
  });

  it('knows the refusal by its 409 sentence, or a Blueprint launch by its code', () => {
    expect(isTagMovedRefusal({ status: 409, message: `The tag now points to another image: ${digest}. Check it and deploy again.` })).toBe(true);
    expect(isTagMovedRefusal({ status: 409, code: 'image_tag_moved', message: 'anything' })).toBe(true);
    expect(isTagMovedRefusal({ status: 409, message: 'Another change is running.' })).toBe(false);
    expect(isTagMovedRefusal(null)).toBe(false);
  });
});
