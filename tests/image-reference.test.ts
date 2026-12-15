/**
 * The image reference parser (packages/core/src/image-reference.ts): every supported form, every
 * refused one with its plain message, and the old Artifact Registry digest input exactly as before.
 */
import { describe, expect, test } from 'vitest';
import {
  describeDeployedImage, ImageLookupError, isCloudRunReportOf, ImageReferenceError, parseImageReference, parseImageRepository, parsePinnedImage,
  pullThroughCreationNotice, pullThroughImageOf, pullThroughRepositoryOfImage, resolveImageForDeploy, upstreamImageOf, type ImageResolverPort,
} from '../packages/core/src/image-reference';

const D = 'sha256:' + 'a'.repeat(64);
const AR_DIGEST = `us-central1-docker.pkg.dev/my-project/app/web@${D}`;

describe('supported forms', () => {
  test.each([
    ['nginx', 'docker-hub', 'docker.io/library/nginx', 'latest', null, true],
    ['nginx:1.27', 'docker-hub', 'docker.io/library/nginx', '1.27', null, false],
    ['library/nginx:1.27', 'docker-hub', 'docker.io/library/nginx', '1.27', null, false],
    ['docker.io/library/nginx:1.27', 'docker-hub', 'docker.io/library/nginx', '1.27', null, false],
    ['index.docker.io/library/nginx', 'docker-hub', 'docker.io/library/nginx', 'latest', null, true],
    ['n8nio/n8n', 'docker-hub', 'docker.io/n8nio/n8n', 'latest', null, true],
    ['docker.io/n8nio/n8n:1.80.0', 'docker-hub', 'docker.io/n8nio/n8n', '1.80.0', null, false],
    [`nginx@${D}`, 'docker-hub', 'docker.io/library/nginx', null, D, false],
    [`nginx:1.27@${D}`, 'docker-hub', 'docker.io/library/nginx', '1.27', D, false],
    ['ghcr-mirror/some_image:V1_Final', 'docker-hub', 'docker.io/ghcr-mirror/some_image', 'V1_Final', null, false],
    ['europe-docker.pkg.dev/p-1/repo/app:v2', 'artifact-registry', 'europe-docker.pkg.dev/p-1/repo/app', 'v2', null, false],
    ['us-docker.pkg.dev/proj/repo/team/app', 'artifact-registry', 'us-docker.pkg.dev/proj/repo/team/app', 'latest', null, true],
    [AR_DIGEST, 'artifact-registry', 'us-central1-docker.pkg.dev/my-project/app/web', null, D, false],
    ['  nginx:1.27  ', 'docker-hub', 'docker.io/library/nginx', '1.27', null, false],
    // Public registries pulled through Soldeck's remote repository (docs/adr/0020).
    ['ghcr.io/owner/app:v1', 'ghcr', 'ghcr.io/owner/app', 'v1', null, false],
    ['ghcr.io/stefanprodan/podinfo', 'ghcr', 'ghcr.io/stefanprodan/podinfo', 'latest', null, true],
    ['ghcr.io/acme/tools/cli:2.0', 'ghcr', 'ghcr.io/acme/tools/cli', '2.0', null, false],
    [`ghcr.io/owner/app@${D}`, 'ghcr', 'ghcr.io/owner/app', null, D, false],
    ['quay.io/prometheus/node-exporter:v1.8.2', 'quay', 'quay.io/prometheus/node-exporter', 'v1.8.2', null, false],
    ['quay.io/org/app', 'quay', 'quay.io/org/app', 'latest', null, true],
  ])('%s', (input, registry, repository, tag, digest, defaultTag) => {
    const parsed = parseImageReference(input);
    expect(parsed).toMatchObject({ registry, repository, tag, digest, defaultTag });
    expect(parsed.canonical).toBe(digest ? `${repository}@${digest}` : `${repository}:${tag}`);
  });

  test('the parts of each registry', () => {
    expect(parseImageReference('europe-west1-docker.pkg.dev/p-1/repo/team/app:v2')).toMatchObject({
      artifactRegistry: { location: 'europe-west1', projectId: 'p-1', repository: 'repo', packageName: 'team/app' },
    });
    expect(parseImageReference('nginx')).toMatchObject({ dockerHub: { namespace: 'library', name: 'nginx' } });
    expect(parseImageReference('ghcr.io/acme/app:v1')).toMatchObject({ pullThrough: { registry: 'ghcr', host: 'ghcr.io', path: 'acme/app' } });
    expect(parseImageReference('quay.io/org/app')).toMatchObject({ pullThrough: { registry: 'quay', host: 'quay.io', path: 'org/app' } });
  });
});

describe('refused forms, each with a plain message', () => {
  test.each([
    ['', 'Enter an image'],
    ['   ', 'Enter an image'],
    ['nginx :1.27', 'no spaces'],
    ['https://nginx:1.27', 'without https://'],
    ['localhost:5000/app:v1', 'with a port (localhost:5000)'],
    ['europe-docker.pkg.dev:443/p/r/app:v1', 'with a port (europe-docker.pkg.dev:443)'],
    ['registry.gitlab.com/acme/app:v1', 'Images from registry.gitlab.com are not supported yet'],
    ['ghcr.io', 'Enter the image name after ghcr.io/, for example ghcr.io/OWNER/NAME:TAG'],
    ['ghcr.io/app:v1', 'An image on ghcr.io is written ghcr.io/OWNER/NAME:TAG'],
    ['quay.io/a/b/c', 'An image on quay.io is written quay.io/ORG/NAME:TAG'],
    ['ghcr.io/Owner/app', 'lowercase letters only'],
    ['ghcr.io/owner/app-', 'Image names on ghcr.io use lowercase letters'],
    ['ghcr.io:443/owner/app', 'with a port (ghcr.io:443)'],
    ['gcr.io/project/app:v1', 'Container Registry (gcr.io)'],
    ['eu.gcr.io/project/app', 'Container Registry (eu.gcr.io)'],
    ['localhost/app', 'Images from localhost'],
    ['Nginx:1.27', 'lowercase letters only'],
    ['n8nio/N8N', 'lowercase letters only'],
    ['Europe-docker.pkg.dev/p/r/app:v1', 'registry address in lowercase'],
    ['library/../nginx', 'no empty parts, "." or ".."'],
    ['europe-docker.pkg.dev/p/r/../app:v1', 'no empty parts, "." or ".."'],
    ['n8nio//n8n', 'no empty parts'],
    [':1.27', 'image name before the tag'],
    [`@${D}`, 'image name before the tag'],
    ['europe-docker.pkg.dev/p/r', 'REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE'],
    ['europe-docker.pkg.dev/p/r:v1', 'REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE'],
    ['europe-docker.pkg.dev/p_1/r/app', 'lowercase letters, digits and hyphens'],
    ['a/b/c', 'NAME or NAMESPACE/NAME'],
    ['nginx-', 'single periods, underscores or hyphens'],
    ['nginx:', 'A tag has 1 to 128'],
    ['nginx:-bad', 'A tag has 1 to 128'],
    [`nginx:${'t'.repeat(129)}`, 'A tag has 1 to 128'],
    [`nginx@sha256:${'a'.repeat(63)}`, 'exactly 64 lowercase hex'],
    [`nginx@sha256:${'a'.repeat(65)}`, 'exactly 64 lowercase hex'],
    [`nginx@sha256:${'A'.repeat(64)}`, 'exactly 64 lowercase hex'],
    [`nginx@sha512:${'a'.repeat(128)}`, 'Only sha256 digests'],
    [`nginx@${D}@${D}`, 'at most one @'],
    ['x'.repeat(600), 'too long'],
    // A Docker Hub host with no image after it (someone still typing docker.io/n8nio/n8n).
    ['docker.io', 'Enter the image name after docker.io/'],
    ['index.docker.io', 'Enter the image name after index.docker.io/'],
    ['registry-1.docker.io:latest', 'Enter the image name after registry-1.docker.io/'],
    ['docker.io:1.2', 'Enter the image name after docker.io/'],
    [`docker.io@${D}`, 'Enter the image name after docker.io/'],
    ['docker.io/', 'no empty parts'],
  ])('%j', (input, message) => {
    expect(() => parseImageReference(input)).toThrow(ImageReferenceError);
    expect(() => parseImageReference(input)).toThrow(message);
  });

  test('a value that is no text', () => {
    expect(() => parseImageReference(undefined)).toThrow('Enter an image');
    expect(() => parseImageReference(42)).toThrow('Enter an image');
  });

  test('other registries say what is supported', () => {
    expect(() => parseImageReference('registry.gitlab.com/owner/app')).toThrow(
      'Use an Artifact Registry image (REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE), a public Docker Hub image (such as nginx:1.27 '
      + 'or n8nio/n8n:latest), or a public image from ghcr.io or quay.io (such as ghcr.io/OWNER/NAME:TAG).');
    expect.assertions(2);
    try { parseImageReference('public.ecr.aws/a/b'); } catch (error) { expect((error as ImageReferenceError).code).toBe('unsupported_registry'); }
  });
});

describe('repositories for the tag list', () => {
  test('without tag or digest', () => {
    expect(parseImageRepository('nginx')).toMatchObject({ registry: 'docker-hub', repository: 'docker.io/library/nginx' });
    expect(parseImageRepository('europe-docker.pkg.dev/p/r/app')).toMatchObject({ registry: 'artifact-registry' });
    expect(() => parseImageRepository('nginx:1.27')).toThrow('without a tag');
    expect(() => parseImageRepository(`nginx@${D}`)).toThrow('without a digest');
    expect(parseImageRepository('ghcr.io/a/b')).toMatchObject({ registry: 'ghcr', repository: 'ghcr.io/a/b' });
    expect(parseImageRepository('quay.io/a/b')).toMatchObject({ registry: 'quay', repository: 'quay.io/a/b' });
    expect(() => parseImageRepository('registry.gitlab.com/a/b')).toThrow('not supported');
    expect(() => parseImageRepository('docker.io')).toThrow('Enter the image name after docker.io/');
    expect(() => parseImageRepository('index.docker.io')).toThrow('Enter the image name after index.docker.io/');
  });
});

describe('pinned images as stored and deployed', () => {
  test('an Artifact Registry digest, exactly as Soldeck always accepted it', () => {
    expect(parsePinnedImage(AR_DIGEST)).toBe(AR_DIGEST);
    // Package names with dots, underscores and several parts were accepted before tags existed.
    const odd = `europe-west1-docker.pkg.dev/p/r/team/my_app.v2@${D}`;
    expect(parsePinnedImage(odd)).toBe(odd);
  });

  test('a Docker Hub digest only in its canonical form', () => {
    expect(parsePinnedImage(`docker.io/library/nginx@${D}`)).toBe(`docker.io/library/nginx@${D}`);
    expect(() => parsePinnedImage(`nginx@${D}`)).toThrow('pinned by digest');
    expect(() => parsePinnedImage('docker.io/library/nginx:1.27')).toThrow('pinned by digest');
    expect(() => parsePinnedImage(`docker.io/library/nginx:1.27@${D}`)).toThrow('pinned by digest');
    expect(() => parsePinnedImage(` ${AR_DIGEST}`)).toThrow('pinned by digest');
    // Cloud Run cannot pull from ghcr.io or quay.io: their images run from Soldeck's remote repository.
    expect(() => parsePinnedImage(`ghcr.io/a/b@${D}`)).toThrow('pinned by digest');
    expect(() => parsePinnedImage(`quay.io/a/b@${D}`)).toThrow('pinned by digest');
    const mirrored = `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/a/b@${D}`;
    expect(parsePinnedImage(mirrored)).toBe(mirrored);
  });
});

describe('an image pulled through Soldeck\'s remote repository', () => {
  const location = { projectId: 'my-project', region: 'europe-west1' };
  const resolver: ImageResolverPort = {
    inspect: async () => ({ digest: D, platforms: ['linux/amd64', 'linux/arm64'], mediaType: 'x' }), listTags: async () => [],
  };

  test('runs from the remote repository of the environment\'s project and region, and keeps the reference the user gave', async () => {
    await expect(resolveImageForDeploy('ghcr.io/acme/app:v1', resolver, undefined, location)).resolves.toEqual({
      image: `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@${D}`, imageReference: 'ghcr.io/acme/app:v1',
      typed: 'ghcr.io/acme/app:v1', defaultTag: false,
      pullThrough: { registry: 'ghcr', repository: 'soldeck-ghcr', projectId: 'my-project', region: 'europe-west1' },
    });
    // By digest the reference the user gave is kept too (the image that runs is named after the repository).
    await expect(resolveImageForDeploy(`quay.io/org/app@${D}`, resolver, undefined, location)).resolves.toMatchObject({
      image: `europe-west1-docker.pkg.dev/my-project/soldeck-quay/org/app@${D}`, imageReference: `quay.io/org/app@${D}` });
  });

  test('is never deployed without a project and region', async () => {
    await expect(resolveImageForDeploy('ghcr.io/acme/app:v1', resolver)).rejects.toThrow(ImageLookupError);
  });

  test('is named as the user knows it', () => {
    const image = `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@${D}`;
    expect(upstreamImageOf(image)).toBe(`ghcr.io/acme/app@${D}`);
    expect(upstreamImageOf(AR_DIGEST)).toBe(AR_DIGEST);
    expect(pullThroughRepositoryOfImage(image)).toEqual({ registry: 'ghcr', repository: 'soldeck-ghcr', projectId: 'my-project', region: 'europe-west1' });
    expect(pullThroughRepositoryOfImage(AR_DIGEST)).toBeNull();
    expect(pullThroughImageOf({ registry: 'quay', host: 'quay.io', path: 'org/app' }, D, location))
      .toBe(`europe-west1-docker.pkg.dev/my-project/soldeck-quay/org/app@${D}`);
    expect(describeDeployedImage(image, 'ghcr.io/acme/app:v1')).toBe('ghcr.io/acme/app:v1 (digest sha256:aaaaaaaaaaaa…)');
    expect(describeDeployedImage(image, `ghcr.io/acme/app@${D}`)).toBe('ghcr.io/acme/app (digest sha256:aaaaaaaaaaaa…)');
    expect(describeDeployedImage(image, null)).toBe('ghcr.io/acme/app (digest sha256:aaaaaaaaaaaa…)');
  });

  test('a revision Cloud Run reports from the remote repository matches by repository only (the digest is proven by the registry)', () => {
    const image = `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@${D}`;
    const child = 'sha256:' + 'b'.repeat(64);
    expect(isCloudRunReportOf(image, `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@${child}`)).toBe(true);
    expect(isCloudRunReportOf(image, `ghcr.io/acme/app@${child}`)).toBe(false);
    expect(isCloudRunReportOf(image, `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/other@${child}`)).toBe(false);
  });

  test('the notice before the repository is created names it, its cost and its cleanup', () => {
    const notice = pullThroughCreationNotice({ registry: 'ghcr', repository: 'soldeck-ghcr', projectId: 'my-project', region: 'europe-west1' });
    expect(notice).toContain('soldeck-ghcr in europe-west1 of project my-project');
    expect(notice).toContain('about $0.10 per GB a month');
    expect(notice).toContain('first 0.5 GB a month of each billing account is free');
    expect(notice).toContain('cached more than 30 days ago are deleted, except the 3 most recent of each image');
    expect(notice).toContain('stays when an environment is deleted');
  });
});

describe('the image a deploy runs', () => {
  const never: ImageResolverPort = {
    inspect: async () => { throw new Error('no registry may be asked'); },
    listTags: async () => { throw new Error('no registry may be asked'); },
  };

  test('an Artifact Registry digest is used as given, without asking any registry (as before)', async () => {
    await expect(resolveImageForDeploy(AR_DIGEST, never)).resolves.toEqual({ image: AR_DIGEST, imageReference: null, typed: AR_DIGEST, defaultTag: false });
    await expect(resolveImageForDeploy(AR_DIGEST, undefined)).resolves.toMatchObject({ image: AR_DIGEST });
  });

  test('a tag resolves to the digest it names now, and both are kept', async () => {
    const resolver: ImageResolverPort = { inspect: async () => ({ digest: D, platforms: ['linux/amd64', 'linux/arm64'], mediaType: 'x' }), listTags: async () => [] };
    await expect(resolveImageForDeploy('nginx:1.27', resolver)).resolves.toEqual({
      image: `docker.io/library/nginx@${D}`, imageReference: 'docker.io/library/nginx:1.27', typed: 'nginx:1.27', defaultTag: false });
    await expect(resolveImageForDeploy('nginx', resolver)).resolves.toMatchObject({ imageReference: 'docker.io/library/nginx:latest', defaultTag: true });
    // A Docker Hub digest is checked with Docker Hub, and records no tag.
    await expect(resolveImageForDeploy(`nginx@${D}`, resolver)).resolves.toMatchObject({ image: `docker.io/library/nginx@${D}`, imageReference: null });
  });

  test('without a resolver, only an Artifact Registry digest can be deployed', async () => {
    await expect(resolveImageForDeploy('nginx:1.27', undefined)).rejects.toThrow(ImageLookupError);
  });

  test('an image without linux/amd64 is refused plainly', async () => {
    const resolver: ImageResolverPort = { inspect: async () => ({ digest: D, platforms: ['linux/arm64/v8'], mediaType: 'x' }), listTags: async () => [] };
    await expect(resolveImageForDeploy('arm64v8/nginx', resolver)).rejects.toThrow(
      'docker.io/arm64v8/nginx has no linux/amd64 image (it offers linux/arm64/v8). Cloud Run runs linux/amd64 images only');
    const variant: ImageResolverPort = { inspect: async () => ({ digest: D, platforms: ['linux/amd64/v3'], mediaType: 'x' }), listTags: async () => [] };
    await expect(resolveImageForDeploy('nginx:1.27', variant)).resolves.toMatchObject({ image: `docker.io/library/nginx@${D}` });
  });

  test('how a deployed image is named', () => {
    expect(describeDeployedImage(`docker.io/library/nginx@${D}`, 'docker.io/library/nginx:1.27')).toBe('docker.io/library/nginx:1.27 (digest sha256:aaaaaaaaaaaa…)');
    expect(describeDeployedImage(AR_DIGEST, null)).toBe(AR_DIGEST);
  });
});

// Measured on real Cloud Run: a revision made from docker.io/library/nginx@<index digest> reports
// mirror.gcr.io/library/nginx@<digest of its linux/amd64 image>; Artifact Registry images come back as set.
describe('how Cloud Run reports a revision of a Docker Hub image or an image index', () => {
  const index = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
  const amd64 = 'sha256:fafd5f55296511cd0f1c991efa0cb85f323449bf643f3b6d760c6542f020d6e5';
  test('the mirror (Docker Hub) or the same repository (Artifact Registry) matches; anything else does not', () => {
    expect(isCloudRunReportOf(`docker.io/library/nginx@${index}`, `mirror.gcr.io/library/nginx@${amd64}`)).toBe(true);
    expect(isCloudRunReportOf(`docker.io/n8nio/n8n@${index}`, `mirror.gcr.io/n8nio/n8n@${amd64}`)).toBe(true);
    expect(isCloudRunReportOf(`docker.io/library/nginx@${index}`, `mirror.gcr.io/library/httpd@${amd64}`)).toBe(false);
    // Should Cloud Run ever report a Docker Hub image unmirrored: the same repository is accepted too
    // (the digest is still proven by the template or the registry).
    expect(isCloudRunReportOf(`docker.io/n8nio/n8n@${index}`, `docker.io/n8nio/n8n@${amd64}`)).toBe(true);
    expect(isCloudRunReportOf(`docker.io/n8nio/n8n@${index}`, `docker.io/n8nio/other@${amd64}`)).toBe(false);
    expect(isCloudRunReportOf(`docker.io/library/nginx@${index}`, `mirror.gcr.io/library/nginx:1.27`)).toBe(false);
    expect(isCloudRunReportOf(`docker.io/library/nginx@${index}`, `evil.example/library/nginx@${amd64}`)).toBe(false);
    expect(isCloudRunReportOf(`docker.io/library/nginx@${index}`, undefined)).toBe(false);
    expect(isCloudRunReportOf(AR_DIGEST, `mirror.gcr.io/my-project/app@${amd64}`)).toBe(false);
    expect(isCloudRunReportOf('docker.io/library/nginx:1.27', `mirror.gcr.io/library/nginx@${amd64}`)).toBe(false);
    // An Artifact Registry image index: the same repository, with the digest of its linux/amd64 image.
    const ar = 'europe-west1-docker.pkg.dev/my-project/app/nginx';
    expect(isCloudRunReportOf(`${ar}@${index}`, `${ar}@${amd64}`)).toBe(true);
    expect(isCloudRunReportOf(`${ar}@${index}`, `${ar}-other@${amd64}`)).toBe(false);
    expect(isCloudRunReportOf(`${ar}@${index}`, `mirror.gcr.io/my-project/app/nginx@${amd64}`)).toBe(false);
  });
});
