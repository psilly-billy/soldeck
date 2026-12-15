/**
 * Public Docker Hub images, read anonymously: Soldeck holds no Docker Hub account and sends no
 * credential of the user's (docs/adr/0019-deploy-images-by-tag-pinned-to-a-digest.md).
 *
 * - A tag is resolved with the registry API: an anonymous pull token from `auth.docker.io`, then
 *   `HEAD /v2/<namespace>/<name>/manifests/<tag>`, whose `Docker-Content-Digest` header is the digest
 *   and `Content-Type` the kind of manifest. A `HEAD` does not count against Docker Hub's pull limit.
 * - The platforms are read from the manifest by its digest (one `GET`, which Docker Hub counts as a
 *   pull) and, for a single-platform image, from its small settings file (a blob, not counted). They
 *   never change for a digest, so they are kept in memory and read once.
 * - Tags are listed with Docker Hub's public web API (`hub.docker.com/v2/repositories/.../tags`).
 *
 * Every answer is turned into an `ImageLookupError` with a plain message; a raw error never reaches
 * the user. The answers modelled in fakes/image-registry.ts were measured by hand against Docker Hub.
 * The registry API part is the shared anonymous reader (oci-registry.ts); this file adds Docker Hub's
 * token service, its tag list and its words.
 */
import { ImageLookupError, type DockerHubImagePath, type ImageInspection, type ImageTag } from '@soldeck/core/image-reference';
import { OciRegistry, type OciRegistryOptions, type OciRegistryProfile } from './oci-registry';

export {
  BodyTooLarge, cloudRunDigestsOf, configDigestOf, IMAGE_MEDIA_TYPES, INDEX_MEDIA_TYPES, indexPlatforms, MANIFEST_ACCEPT, PlatformCache,
  platformName, readBodyText,
} from './oci-registry';

export const DOCKER_HUB_AUTH = 'https://auth.docker.io/token';
export const DOCKER_HUB_REGISTRY = 'https://registry-1.docker.io';
export const DOCKER_HUB_WEB = 'https://hub.docker.com';

const DIGEST = /^sha256:[a-f0-9]{64}$/;

export type DockerHubOptions = OciRegistryOptions;

export const DOCKER_HUB_PROFILE: OciRegistryProfile = {
  label: 'Docker Hub',
  registryBase: DOCKER_HUB_REGISTRY,
  tokenUrl: name => `${DOCKER_HUB_AUTH}?service=registry.docker.io&scope=${encodeURIComponent(`repository:${name}:pull`)}`,
  // Docker Hub gives a token for any repository and answers a private one and one that does not exist
  // alike at the manifest: 401, insufficient_scope.
  tokenRefusesPrivate: false,
  privateMessage: repository => `Docker Hub has no public image ${repository}, or it is private. `
    + 'Soldeck deploys only public Docker Hub images; copy a private image into Artifact Registry to deploy it.',
  notFoundMessage: shown => `Docker Hub has no ${shown}. Check the name and the tag.`,
  rateLimitedMessage: 'Docker Hub is limiting requests from this computer right now (it allows a set number per hour '
    + 'without an account). Wait a while and try again, or copy the image into Artifact Registry.',
};

export class DockerHubRegistry extends OciRegistry {
  constructor(options: DockerHubOptions = {}) {
    super(DOCKER_HUB_PROFILE, options);
  }

  /** The digest `tagOrDigest` names now, and the platforms it offers. */
  inspect(path: DockerHubImagePath, tagOrDigest: string, signal?: AbortSignal): Promise<ImageInspection> {
    return this.inspectImage(`${path.namespace}/${path.name}`, shownName(path), tagOrDigest, signal);
  }

  /**
   * The digests Cloud Run may report for a revision of `digest`: the digest itself and, for an image
   * index, the digest of each linux/amd64 image in it (cloudRunDigestsOf). Asked once per digest.
   */
  cloudRunDigests(path: DockerHubImagePath, digest: string, signal?: AbortSignal): Promise<string[]> {
    return this.cloudRunDigestsOfImage(`${path.namespace}/${path.name}`, shownName(path), digest, signal);
  }

  /** The tags of a public repository, newest first, at most 100. */
  async listTags(path: DockerHubImagePath, signal?: AbortSignal): Promise<ImageTag[]> {
    const url = `${DOCKER_HUB_WEB}/v2/repositories/${path.namespace}/${path.name}/tags?page_size=100&ordering=last_updated`;
    const response = await this.send(url, { headers: { Accept: 'application/json' } }, signal);
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      throw new ImageLookupError(`Docker Hub has no public image ${shownName(path)}. Check the name; Soldeck deploys only public Docker Hub images.`, 'not_found');
    }
    this.refuse(response, shownName(path), shownName(path));
    const body = await this.readJson(response, `the tags of ${shownName(path)}`);
    const results = (body as { results?: unknown }).results;
    if (!Array.isArray(results)) throw new ImageLookupError(`Docker Hub answered the tags of ${shownName(path)} in an unexpected form. Try again.`, 'unavailable');
    const tags: ImageTag[] = [];
    for (const entry of results as Record<string, unknown>[]) {
      const tag = entry?.name;
      const digest = entry?.digest;
      // A tag without a digest (an old schema 1 image) cannot be deployed: it is left out.
      if (typeof tag !== 'string' || typeof digest !== 'string' || !DIGEST.test(digest)) continue;
      const updated = entry.last_updated ?? entry.tag_last_pushed;
      tags.push({ tag, digest, updatedAt: typeof updated === 'string' && Number.isFinite(Date.parse(updated)) ? updated : null });
    }
    const time = (tag: ImageTag) => (tag.updatedAt ? Date.parse(tag.updatedAt) : 0);
    return tags.sort((a, b) => time(b) - time(a)).slice(0, 100);
  }
}

/** How a Docker Hub image is named in messages: `nginx` for an official image, `n8nio/n8n` otherwise. */
function shownName(path: DockerHubImagePath): string {
  return path.namespace === 'library' ? path.name : `${path.namespace}/${path.name}`;
}
