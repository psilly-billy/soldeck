import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deployedImageLabel, friendlyReference, imageDeploymentChip, imageReferenceProblem, parseImageReference, revisionImageLabel, runningImageLabel,
  shortDigest, upstreamImageOf,
} from '../apps/web/src/lib/image-reference';
import {
  fetchImageTags, ImageApiError, imageApiUrls, isTagMovedRefusal, resolveImage, sortTagsNewestFirst, withExpectedDigest,
} from '../apps/web/src/lib/image-api';
import {
  defaultTagNote, lacksCloudRunPlatform, pickerLookup, platformLabel, pullThroughNotice, referenceWithTag, resolvedPreview, tagUpdatedLabel,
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
    ['ghcr.io/acme/app:v1', 'ghcr', 'ghcr.io/acme/app:v1', false],
    [`ghcr.io/acme/app@${DIGEST}`, 'ghcr', `ghcr.io/acme/app@${DIGEST}`, false],
    ['quay.io/acme/app:2.0', 'quay', 'quay.io/acme/app:2.0', false],
    ['quay.io/acme/app', 'quay', 'quay.io/acme/app:latest', true],
  ])('accepts %s', (input, registry, canonical, defaultTag) => {
    const result = parseImageReference(input);
    expect(result).toMatchObject({ ok: true, reference: { registry, canonical, defaultTag } });
  });

  it.each([
    ['', /^Enter an image, for example nginx:1\.27/],
    ['registry.gitlab.com/acme/app:1', /^Images from registry\.gitlab\.com are not supported yet\./],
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
    expect(pickerLookup('ghcr.io/a/b')).toMatchObject({ tagsFor: 'ghcr.io/a/b', resolve: 'ghcr.io/a/b', problem: null });
    expect(pickerLookup('registry.gitlab.com/a/b')).toMatchObject({ tagsFor: null, resolve: null, problem: expect.stringMatching(/registry\.gitlab\.com/) });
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
    expect(validateImageDeploy({ ...base, image: 'ghcr.io/a/b:1' })).toBeNull();
    expect(validateImageDeploy({ ...base, image: 'quay.io/a/b:1' })).toBeNull();
    expect(validateImageDeploy({ ...base, image: 'registry.gitlab.com/a/b:1' })).toMatch(/^Images from registry\.gitlab\.com are not supported yet/);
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

/**
 * ghcr.io and quay.io images run from Soldeck's remote repository in the project
 * (`REGION-docker.pkg.dev/PROJECT/soldeck-ghcr/OWNER/NAME@sha256:…`). The page names them as the user
 * gave them, never by that path.
 */
describe('images pulled through a remote repository', () => {
  const REMOTE = `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@${DIGEST}`;
  const QUAY_REMOTE = `us-central1-docker.pkg.dev/my-project/soldeck-quay/acme/app@${DIGEST}`;

  it('reads a remote-repository image as the image on its own registry, and leaves every other image alone', () => {
    expect(upstreamImageOf(REMOTE)).toBe(`ghcr.io/acme/app@${DIGEST}`);
    expect(upstreamImageOf(QUAY_REMOTE)).toBe(`quay.io/acme/app@${DIGEST}`);
    expect(upstreamImageOf(`${AR}@${DIGEST}`)).toBe(`${AR}@${DIGEST}`);
    expect(upstreamImageOf(`europe-west1-docker.pkg.dev/my-project/soldeck/web@${DIGEST}`)).toBe(`europe-west1-docker.pkg.dev/my-project/soldeck/web@${DIGEST}`);
    expect(upstreamImageOf(`docker.io/library/nginx@${DIGEST}`)).toBe(`docker.io/library/nginx@${DIGEST}`);
  });

  it('shows a deployed tag as the user gave it with its digest, and a digest as given', () => {
    expect(deployedImageLabel({ image: REMOTE, imageReference: 'ghcr.io/acme/app:v1' })).toBe('ghcr.io/acme/app:v1 (sha256:ab12cd34ef56…)');
    expect(deployedImageLabel({ image: QUAY_REMOTE, imageReference: 'quay.io/acme/app:2.0' })).toBe('quay.io/acme/app:2.0 (sha256:ab12cd34ef56…)');
    expect(deployedImageLabel({ image: REMOTE })).toBe(`ghcr.io/acme/app@${DIGEST}`);
    expect(deployedImageLabel({ image: REMOTE, imageReference: `ghcr.io/acme/app@${DIGEST}` })).toBe(`ghcr.io/acme/app@${DIGEST}`);
    expect(imageDeploymentChip({ image: REMOTE, imageReference: 'ghcr.io/acme/app:v1' })).toBe('ghcr.io/acme/app:v1 (sha256:ab12cd34ef56…)');
    expect(runningImageLabel(REMOTE, [{ image: REMOTE, imageReference: 'ghcr.io/acme/app:v1' }])).toBe('ghcr.io/acme/app:v1 (sha256:ab12cd34ef56…)');
    // A revision whose image could not be tied to a deployment still never shows the remote-repository path.
    const child = `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@sha256:${'c'.repeat(64)}`;
    expect(revisionImageLabel(child, null)).toBe(`ghcr.io/acme/app@sha256:${'c'.repeat(64)}`);
  });

  it('says before deploying that the image is pulled through a repository in the project, and what it costs', () => {
    const ghcr = { registry: 'ghcr' } as Parameters<typeof pullThroughNotice>[0];
    const quay = { registry: 'quay' } as Parameters<typeof pullThroughNotice>[0];
    expect(pullThroughNotice(ghcr, 'europe-west1', { repository: 'soldeck-ghcr', location: 'europe-west1', exists: false })).toBe(
      'Soldeck pulls images from ghcr.io through a small Artifact Registry repository in your project (soldeck-ghcr, region europe-west1). '
      + "Soldeck asks before it creates it. It keeps copies of the images you deploy, at Artifact Registry's storage price (first 0.5 GB a month free), "
      + 'with image scanning off; copies cached more than 30 days ago are deleted, except the 3 most recent of each image.');
    expect(pullThroughNotice(quay, 'us-central1')).toMatch(
      /^Soldeck pulls images from quay\.io through a small Artifact Registry repository in your project \(soldeck-quay, region us-central1\)\. If it is not there yet, Soldeck asks before it creates it\./);
    expect(pullThroughNotice(ghcr, null)).toMatch(/\(soldeck-ghcr, in the region you deploy to\)/);
    expect(pullThroughNotice(ghcr, 'europe-west1', { repository: 'soldeck-ghcr', location: 'europe-west1', exists: true }))
      .toMatch(/^Soldeck pulls images from ghcr\.io through the Artifact Registry repository soldeck-ghcr, region europe-west1 in your project\. It is already there, so nothing new is created\. It keeps copies of the images you deploy, at Artifact Registry's storage price \(first 0\.5 GB a month free\); if Soldeck created it, copies cached/);
    expect(pullThroughNotice({ registry: 'docker-hub' } as Parameters<typeof pullThroughNotice>[0], 'europe-west1')).toBeNull();
    expect(pullThroughNotice({ registry: 'artifact-registry' } as Parameters<typeof pullThroughNotice>[0], 'europe-west1')).toBeNull();
    expect(pullThroughNotice(null, 'europe-west1')).toBeNull();
  });

  it('recognises the deployment Soldeck started for a ghcr.io image by what the user gave', () => {
    expect(isRequestedDeployment({ image: REMOTE, imageReference: 'ghcr.io/acme/app:v1' }, 'ghcr.io/acme/app:v1')).toBe(true);
    expect(isRequestedDeployment({ image: REMOTE, imageReference: 'ghcr.io/acme/app:v1' }, 'ghcr.io/acme/app:v2')).toBe(false);
    expect(isRequestedDeployment({ image: REMOTE }, `ghcr.io/acme/app@${DIGEST}`)).toBe(true);
    expect(isRequestedDeployment({ image: REMOTE }, 'ghcr.io/acme/app:v1', `ghcr.io/acme/app@${DIGEST}`)).toBe(true);
    expect(isRequestedDeployment({ image: REMOTE }, `quay.io/acme/app@${DIGEST}`)).toBe(false);
  });

  it('reads the ghcr.io and quay.io registry and the repository it is pulled through from the API answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ canonical: `ghcr.io/acme/app@${DIGEST}`, registry: 'ghcr',
      repository: 'ghcr.io/acme/app', tag: 'v1', digest: DIGEST, platforms: ['linux/amd64'],
      pullThrough: { repository: 'soldeck-ghcr', location: 'europe-west1', exists: false } })));
    expect(await resolveImage('ghcr.io/acme/app:v1', 't-1', undefined, 'europe-west1')).toMatchObject({
      registry: 'ghcr', pullThrough: { repository: 'soldeck-ghcr', location: 'europe-west1', exists: false } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ registry: 'quay', repository: 'quay.io/acme/app', tags: [] })));
    expect(await fetchImageTags('quay.io/acme/app', 't-1')).toMatchObject({ registry: 'quay' });
    // An older server without the field: the page does not know, and does not guess.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ canonical: `docker.io/library/nginx@${DIGEST}`, registry: 'docker-hub',
      repository: 'docker.io/library/nginx', tag: '1.27', digest: DIGEST, platforms: [] })));
    expect(await resolveImage('nginx:1.27', 't-1')).toMatchObject({ registry: 'docker-hub', pullThrough: null });
    expect(imageApiUrls.resolve('ghcr.io/a/b:1', 't-1', 'europe-west1')).toBe('/api/images/resolve?ref=ghcr.io%2Fa%2Fb%3A1&projectId=t-1&region=europe-west1');
  });
});
