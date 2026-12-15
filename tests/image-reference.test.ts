/**
 * The image reference parser (packages/core/src/image-reference.ts): every supported form, every
 * refused one with its plain message, and the old Artifact Registry digest input exactly as before.
 */
import { describe, expect, test } from 'vitest';
import {
  describeDeployedImage, ImageLookupError, isCloudRunReportOf, ImageReferenceError, parseImageReference, parseImageRepository, parsePinnedImage,
  resolveImageForDeploy, type ImageResolverPort,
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
    ['ghcr.io/owner/app:v1', 'Images from ghcr.io are not supported yet'],
    ['quay.io/org/app', 'Images from quay.io are not supported yet'],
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
    expect(() => parseImageReference('ghcr.io/owner/app')).toThrow(
      'Use an Artifact Registry image (REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE) or a public Docker Hub image');
    try { parseImageReference('quay.io/a/b'); } catch (error) { expect((error as ImageReferenceError).code).toBe('unsupported_registry'); }
  });
});

describe('repositories for the tag list', () => {
  test('without tag or digest', () => {
    expect(parseImageRepository('nginx')).toMatchObject({ registry: 'docker-hub', repository: 'docker.io/library/nginx' });
    expect(parseImageRepository('europe-docker.pkg.dev/p/r/app')).toMatchObject({ registry: 'artifact-registry' });
    expect(() => parseImageRepository('nginx:1.27')).toThrow('without a tag');
    expect(() => parseImageRepository(`nginx@${D}`)).toThrow('without a digest');
    expect(() => parseImageRepository('ghcr.io/a/b')).toThrow('not supported');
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
    expect(() => parsePinnedImage(`ghcr.io/a/b@${D}`)).toThrow('pinned by digest');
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
