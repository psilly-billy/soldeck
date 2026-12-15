/**
 * The image resolver (`ImageResolverPort`, packages/core/src/image-reference.ts): what a tag names
 * now, which platforms an image offers, and which tags a repository has.
 *
 * - Artifact Registry is read through its REST API (`.../packages/<image>/tags/<tag>`,
 *   `.../versions/<digest>?view=FULL`, `.../versions?orderBy=update_time desc`) and its Docker
 *   registry API (the manifest of a multi-platform image), as the signed-in Google account, like
 *   every other Google call (gcp-token-provider.ts).
 * - Docker Hub is read anonymously (docker-hub-registry.ts), and so are ghcr.io and quay.io
 *   (public-registries.ts), which Soldeck deploys through its remote repository in the environment's
 *   project and region (pull-through-repository.ts, read here as the signed-in account).
 * Never through a credential of Soldeck's own. Only reads.
 */
import {
  ImageLookupError, type ArtifactRegistryImagePath, type ImageInspection, type ImageReference, type ImageRepository,
  type ImageResolverPort, type ImageTag, type PullThroughRepositoryTarget,
} from '@soldeck/core/image-reference';
import { pullThroughReaders, type PullThroughRegistryReader } from './public-registries';
import { readPullThroughRepository } from './pull-through-repository';
import type { PullThroughRegistryId } from '@soldeck/core/image-reference';
import { GcpApiError, GcpReadUnavailableError } from './gcp-api-error';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions, type GcpReads } from './gcp-token-provider';
import { GcpCredentialsError } from './gcp-user-credentials';
import {
  cloudRunDigestsOf, configDigestOf, DockerHubRegistry, IMAGE_MEDIA_TYPES, INDEX_MEDIA_TYPES, indexPlatforms, MANIFEST_ACCEPT, PlatformCache,
  platformName, type DockerHubOptions,
} from './docker-hub-registry';

const ARTIFACT_REGISTRY_API = 'https://artifactregistry.googleapis.com/v1';
const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** Pages of versions read for the tag list: enough for 100 tags among untagged versions, bounded. */
const MAX_VERSION_PAGES = 5;

interface ArtifactVersion {
  name?: string;
  updateTime?: string;
  createTime?: string;
  relatedTags?: { name?: string }[];
  metadata?: { mediaType?: string };
}

function packagePath(path: ArtifactRegistryImagePath): string {
  return `projects/${encodeURIComponent(path.projectId)}/locations/${encodeURIComponent(path.location)}/repositories/`
    + `${encodeURIComponent(path.repository)}/packages/${encodeURIComponent(path.packageName)}`;
}

function registryPath(path: ArtifactRegistryImagePath): string {
  return `https://${path.location}-docker.pkg.dev/v2/${encodeURIComponent(path.projectId)}/${encodeURIComponent(path.repository)}/`
    + path.packageName.split('/').map(encodeURIComponent).join('/');
}

function repositoryName(path: ArtifactRegistryImagePath): string {
  return `${path.location}-docker.pkg.dev/${path.projectId}/${path.repository}/${path.packageName}`;
}

function digestOfVersion(name: string | undefined): string | null {
  const digest = name ? decodeURIComponent(name.split('/versions/')[1] ?? '') : '';
  return DIGEST.test(digest) ? digest : null;
}

/** The plain refusal for a failed Artifact Registry read. */
function artifactRegistryRefusal(error: unknown, shown: string, path: ArtifactRegistryImagePath, hasTag = true): never {
  if (error instanceof ImageLookupError) throw error;
  if (error instanceof GcpCredentialsError) throw new ImageLookupError(error.message, 'sign_in');
  if (error instanceof GcpReadUnavailableError) {
    throw new ImageLookupError(error.status === 429
      ? 'Artifact Registry is limiting requests right now. Wait a minute and try again.'
      : 'Artifact Registry did not answer. Try again in a minute.', error.status === 429 ? 'rate_limited' : 'unavailable');
  }
  if (error instanceof GcpApiError) {
    if (error.status === 404) {
      throw new ImageLookupError(`Artifact Registry has no ${shown}, or the repository ${path.repository} does not exist in `
        + `${path.location} of project ${path.projectId}. ${hasTag ? 'Check the address and the tag.' : 'Check the address.'}`, 'not_found');
    }
    if (error.status === 403) {
      throw new ImageLookupError(error.reason === 'SERVICE_DISABLED' ? error.message
        : `Your Google account cannot read ${repositoryName(path)}. It needs the Artifact Registry Reader role on that repository `
          + 'or its project.', 'denied');
    }
    if (error.status === 429) throw new ImageLookupError('Artifact Registry is limiting requests right now. Wait a minute and try again.', 'rate_limited');
    if (error.status === 502 || error.status === 504) throw new ImageLookupError('Artifact Registry did not answer in time. Try again.', 'timeout');
  }
  throw new ImageLookupError('Artifact Registry did not answer. Try again in a minute.', 'unavailable');
}

/** Artifact Registry, as the signed-in Google account. */
export class ArtifactRegistryImages {
  private readonly platforms = new PlatformCache();
  constructor(private readonly reads: GcpReads) {}

  async inspect(path: ArtifactRegistryImagePath, tag: string | null, knownDigest: string | null, signal?: AbortSignal): Promise<ImageInspection> {
    const shown = knownDigest ? `${repositoryName(path)}@${knownDigest}` : `${repositoryName(path)}:${tag}`;
    const init = signal ? { signal } : {};
    try {
      let digest = knownDigest;
      if (!digest) {
        const found = await this.reads.requestJson<{ version?: string }>(path.projectId,
          `${ARTIFACT_REGISTRY_API}/${packagePath(path)}/tags/${encodeURIComponent(tag!)}`, init);
        digest = digestOfVersion(found.version);
        if (!digest) throw new ImageLookupError(`Artifact Registry did not say which digest ${shown} has. Try again.`, 'unavailable');
      }
      const version = await this.reads.requestJson<ArtifactVersion>(path.projectId,
        `${ARTIFACT_REGISTRY_API}/${packagePath(path)}/versions/${digest}?view=FULL`, init);
      const mediaType = version.metadata?.mediaType ?? '';
      if (mediaType && !INDEX_MEDIA_TYPES.has(mediaType) && !IMAGE_MEDIA_TYPES.has(mediaType)) {
        throw new ImageLookupError(`${shown} uses an image format (${mediaType}) that Cloud Run cannot run.`, 'unsupported_manifest');
      }
      const cached = this.platforms.get(digest);
      if (cached) return { digest, platforms: cached, mediaType };
      const platforms = await this.readPlatforms(path, digest, mediaType, signal);
      if (platforms !== null) this.platforms.set(digest, platforms);
      return { digest, platforms: platforms ?? [], mediaType };
    } catch (error) {
      signal?.throwIfAborted();
      artifactRegistryRefusal(error, shown, path);
    }
  }

  async listTags(path: ArtifactRegistryImagePath, signal?: AbortSignal): Promise<ImageTag[]> {
    const tags: ImageTag[] = [];
    let pageToken = '';
    try {
      for (let page = 0; page < MAX_VERSION_PAGES && tags.length < 100; page += 1) {
        const url = `${ARTIFACT_REGISTRY_API}/${packagePath(path)}/versions?view=FULL&pageSize=100&orderBy=${encodeURIComponent('update_time desc')}`
          + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
        const answer = await this.reads.requestJson<{ versions?: ArtifactVersion[]; nextPageToken?: string }>(path.projectId, url,
          signal ? { signal } : {});
        for (const version of answer.versions ?? []) {
          const digest = digestOfVersion(version.name);
          if (!digest) continue;
          for (const related of version.relatedTags ?? []) {
            const tag = decodeURIComponent(related.name?.split('/tags/')[1] ?? '');
            if (tag) tags.push({ tag, digest, updatedAt: version.updateTime ?? version.createTime ?? null });
          }
        }
        pageToken = answer.nextPageToken ?? '';
        if (!pageToken) break;
      }
    } catch (error) {
      signal?.throwIfAborted();
      artifactRegistryRefusal(error, repositoryName(path), path, false);
    }
    return tags.slice(0, 100);
  }

  /** The digests Cloud Run may report for a revision of `digest` (cloudRunDigestsOf), read once per digest. */
  async cloudRunDigests(path: ArtifactRegistryImagePath, digest: string, signal?: AbortSignal): Promise<string[]> {
    const key = `cloud-run:${repositoryName(path)}@${digest}`;
    const cached = this.platforms.get(key);
    if (cached) return cached;
    try {
      const manifest = await this.reads.requestJson<Record<string, unknown>>(path.projectId, `${registryPath(path)}/manifests/${digest}`,
        { headers: { Accept: MANIFEST_ACCEPT }, ...(signal ? { signal } : {}) });
      const digests = cloudRunDigestsOf(digest, manifest);
      this.platforms.set(key, digests);
      return digests;
    } catch (error) {
      signal?.throwIfAborted();
      artifactRegistryRefusal(error, `${repositoryName(path)}@${digest}`, path);
    }
  }

  /** Null when the platforms could not be read: they are then not known, and Cloud Run decides. */
  private async readPlatforms(path: ArtifactRegistryImagePath, digest: string, mediaType: string, signal?: AbortSignal): Promise<string[] | null> {
    const init = { headers: { Accept: MANIFEST_ACCEPT }, ...(signal ? { signal } : {}) };
    try {
      const manifest = await this.reads.requestJson<Record<string, unknown>>(path.projectId, `${registryPath(path)}/manifests/${digest}`, init);
      if (INDEX_MEDIA_TYPES.has(mediaType) || Array.isArray(manifest.manifests)) return indexPlatforms(manifest);
      const config = configDigestOf(manifest);
      if (!config) return null;
      const settings = await this.reads.requestJson<Record<string, unknown>>(path.projectId, `${registryPath(path)}/blobs/${config}`,
        signal ? { signal } : {});
      const platform = platformName(settings);
      return platform ? [platform] : null;
    } catch (error) {
      signal?.throwIfAborted();
      // The manifest of a multi-platform image is what tells whether it runs on Cloud Run: not
      // reading it is a failure. The settings of a single image are a courtesy.
      if (INDEX_MEDIA_TYPES.has(mediaType)) throw error;
      return null;
    }
  }
}

export interface ImageResolverOptions extends GcpOpsAdapterOptions {
  /** Docker Hub, ghcr.io and quay.io requests (tests and the fake cloud). Defaults to `fetchImpl`, then the global fetch. */
  dockerHubFetch?: typeof fetch;
  dockerHubTimeoutMs?: DockerHubOptions['timeoutMs'];
}

/** Artifact Registry as the signed-in account; Docker Hub, ghcr.io and quay.io anonymously. */
export class RegistryImageResolver implements ImageResolverPort {
  private readonly reads: GcpReads;
  private readonly artifactRegistry: ArtifactRegistryImages;
  private readonly dockerHub: DockerHubRegistry;
  private readonly pullThrough: Record<PullThroughRegistryId, PullThroughRegistryReader>;

  constructor(options: ImageResolverOptions = {}) {
    this.reads = new GcpUserTokenProvider(options);
    this.artifactRegistry = new ArtifactRegistryImages(this.reads);
    const publicOptions = { fetchImpl: options.dockerHubFetch ?? options.fetchImpl, timeoutMs: options.dockerHubTimeoutMs };
    this.dockerHub = new DockerHubRegistry(publicOptions);
    this.pullThrough = pullThroughReaders(publicOptions);
  }

  inspect(reference: ImageReference, signal?: AbortSignal): Promise<ImageInspection> {
    if (reference.registry === 'artifact-registry') {
      return this.artifactRegistry.inspect(reference.artifactRegistry, reference.tag, reference.digest, signal);
    }
    if (reference.registry === 'docker-hub') return this.dockerHub.inspect(reference.dockerHub, reference.digest ?? reference.tag!, signal);
    return this.pullThrough[reference.registry].inspect(reference.pullThrough, reference.digest ?? reference.tag!, signal);
  }

  /** Whether Soldeck's remote repository for a pull-through registry exists (pull-through-repository.ts). */
  pullThroughRepository(target: PullThroughRepositoryTarget, signal?: AbortSignal): Promise<{ exists: boolean }> {
    return readPullThroughRepository(this.reads, target, signal);
  }

  /**
   * The digests Cloud Run may report for a revision of the pinned image `reference`: its own and, for an
   * image index, its linux/amd64 images'. Empty for a reference without a digest.
   */
  cloudRunDigests(reference: ImageReference, signal?: AbortSignal): Promise<string[]> {
    if (!reference.digest) return Promise.resolve([]);
    if (reference.registry === 'artifact-registry') return this.artifactRegistry.cloudRunDigests(reference.artifactRegistry, reference.digest, signal);
    if (reference.registry === 'docker-hub') return this.dockerHub.cloudRunDigests(reference.dockerHub, reference.digest, signal);
    return this.pullThrough[reference.registry].cloudRunDigests(reference.pullThrough, reference.digest, signal);
  }

  listTags(repository: ImageRepository, signal?: AbortSignal): Promise<ImageTag[]> {
    if (repository.registry === 'artifact-registry') return this.artifactRegistry.listTags(repository.artifactRegistry, signal);
    if (repository.registry === 'docker-hub') return this.dockerHub.listTags(repository.dockerHub, signal);
    return this.pullThrough[repository.registry].listTags(repository.pullThrough, signal);
  }
}
