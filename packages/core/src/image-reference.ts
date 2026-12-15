/**
 * Container image references: what a user may type to deploy an image, and how Soldeck turns it into
 * the pinned image it deploys (docs/adr/0019-deploy-images-by-tag-pinned-to-a-digest.md).
 *
 * Supported:
 * - Artifact Registry, any region and project: `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE`, with
 *   `:TAG` or `@sha256:DIGEST`.
 * - Public Docker Hub images: `nginx`, `library/nginx`, `n8nio/n8n`, `docker.io/n8nio/n8n`, with
 *   `:TAG` or `@sha256:DIGEST`. Their canonical form is `docker.io/NAMESPACE/NAME`.
 * - Public images of the registries in `PULL_THROUGH_REGISTRIES` (`ghcr.io/OWNER/NAME`,
 *   `quay.io/ORG/NAME`), with `:TAG` or `@sha256:DIGEST`. Cloud Run cannot pull from them, so Soldeck
 *   deploys them through an Artifact Registry remote repository in the environment's project and
 *   region (`soldeck-ghcr`, `soldeck-quay`): `pullThroughImageOf` names the image there.
 *   docs/adr/0020-pull-public-registries-through-a-remote-repository.md.
 * Without a tag or digest the tag is `latest`, and the result says so (`defaultTag`). Every other
 * registry is refused with a message that names what is supported.
 *
 * What runs is always pinned: a tag is resolved to a digest when the deploy is requested
 * (`resolveImageForDeploy`), and the deployment records both. An Artifact Registry digest is deployed
 * exactly as given, without asking the registry, as it always was.
 *
 * apps/web/src/lib/image-reference.ts mirrors the supported forms for the page; this file is the
 * authority.
 */

import { GLOBAL_PRICES } from './gcp-prices';

export type ImageRegistry = 'artifact-registry' | 'docker-hub' | PullThroughRegistryId;

/**
 * A public registry Cloud Run cannot pull from, which Soldeck pulls through a remote repository of
 * Artifact Registry in the user's project (docs/adr/0020-pull-public-registries-through-a-remote-repository.md).
 * Adding a registry is one entry here plus its reader in packages/gcp/src/public-registries.ts.
 */
export interface PullThroughRegistry {
  id: PullThroughRegistryId;
  /** The host the user types: `ghcr.io`. */
  host: string;
  /** The id of Soldeck's remote repository for it, in each project and region that uses it. */
  remoteRepository: string;
  /** The upstream the remote repository pulls from. */
  upstreamUri: string;
  /** The fewest and most path components after the host (`owner/name`). */
  minComponents: number;
  maxComponents: number;
  /** An example, for messages. */
  example: string;
}

export type PullThroughRegistryId = 'ghcr' | 'quay';

export const PULL_THROUGH_REGISTRIES: Readonly<Record<PullThroughRegistryId, PullThroughRegistry>> = {
  ghcr: { id: 'ghcr', host: 'ghcr.io', remoteRepository: 'soldeck-ghcr', upstreamUri: 'https://ghcr.io', minComponents: 2, maxComponents: 8,
    example: 'ghcr.io/OWNER/NAME:TAG' },
  quay: { id: 'quay', host: 'quay.io', remoteRepository: 'soldeck-quay', upstreamUri: 'https://quay.io', minComponents: 2, maxComponents: 2,
    example: 'quay.io/ORG/NAME:TAG' },
};

const PULL_THROUGH_BY_HOST: ReadonlyMap<string, PullThroughRegistry> = new Map(
  Object.values(PULL_THROUGH_REGISTRIES).map(registry => [registry.host, registry]));

/** The pull-through registry of `registry`, or null for Artifact Registry and Docker Hub (Cloud Run pulls those itself). */
export function pullThroughRegistry(registry: string): PullThroughRegistry | null {
  return Object.hasOwn(PULL_THROUGH_REGISTRIES, registry) ? PULL_THROUGH_REGISTRIES[registry as PullThroughRegistryId] : null;
}

/** The pull-through registry whose remote repository is `repositoryId` (`soldeck-ghcr`), or null. */
export function pullThroughRegistryOfRepository(repositoryId: string): PullThroughRegistry | null {
  return Object.values(PULL_THROUGH_REGISTRIES).find(registry => registry.remoteRepository === repositoryId) ?? null;
}

/** The parts of an image on a pull-through registry: `ghcr.io/<path>`. */
export interface PullThroughImagePath {
  registry: PullThroughRegistryId;
  host: string;
  /** `owner/name`, as on the registry. */
  path: string;
}

/** The parts of an Artifact Registry repository: `<location>-docker.pkg.dev/<project>/<repository>/<package>`. */
export interface ArtifactRegistryImagePath {
  /** A region such as `europe-west1`, or a multi-region such as `us`. */
  location: string;
  projectId: string;
  repository: string;
  /** The image (package) name; may contain `/`. */
  packageName: string;
}

/** The parts of a Docker Hub repository: `docker.io/<namespace>/<name>`. */
export interface DockerHubImagePath {
  /** `library` for the official images (`nginx`). */
  namespace: string;
  name: string;
}

/** A repository without tag or digest. */
export type ImageRepository =
  | { registry: 'artifact-registry'; repository: string; artifactRegistry: ArtifactRegistryImagePath }
  | { registry: 'docker-hub'; repository: string; dockerHub: DockerHubImagePath }
  | { registry: PullThroughRegistryId; repository: string; pullThrough: PullThroughImagePath };

export type ImageReference = ImageRepository & {
  /** The tag the user gave, or `latest` when they gave neither tag nor digest. Null for a digest without a tag. */
  tag: string | null;
  /** `sha256:` and 64 hex characters, when the user gave one. */
  digest: string | null;
  /** True when the user gave neither tag nor digest, so the tag `latest` was assumed. */
  defaultTag: boolean;
  /** `repository@digest` when there is a digest, otherwise `repository:tag`. */
  canonical: string;
};

/** A plain refusal of what the user typed. Nothing was asked of any registry. */
export class ImageReferenceError extends Error {
  constructor(message: string, readonly code: 'invalid_reference' | 'unsupported_registry' = 'invalid_reference') {
    super(message);
    this.name = 'ImageReferenceError';
  }
}

export const SUPPORTED_IMAGES_SENTENCE =
  'Use an Artifact Registry image (REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE), a public Docker Hub image (such as nginx:1.27 '
  + 'or n8nio/n8n:latest), or a public image from ghcr.io or quay.io (such as ghcr.io/OWNER/NAME:TAG).';
const IMAGE_EXAMPLES = 'nginx:1.27, n8nio/n8n:latest or us-docker.pkg.dev/my-project/app/web:v2';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** One path component of a repository name (the Docker distribution grammar, lowercase only). */
const COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const AR_HOST = /^([a-z0-9-]+)-docker\.pkg\.dev$/;
const AR_SEGMENT = /^[a-z0-9-]+$/;
/**
 * One component of an Artifact Registry image name. Wider than `COMPONENT` on purpose: it is what
 * Soldeck accepted for an image digest before tags were supported, and every such digest still works.
 */
const AR_PACKAGE_COMPONENT = /^[a-z0-9][a-z0-9._-]*$/;
const DOCKER_HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
/** The longest reference Soldeck reads: Docker's limit for a repository name, a tag and a digest. */
const MAX_REFERENCE_LENGTH = 255 + 1 + 128 + 1 + 71;

function hostName(component: string): boolean {
  return component.includes('.') || component.includes(':') || component === 'localhost';
}

function unsupportedHost(host: string): ImageReferenceError {
  if (host.includes(':')) {
    return new ImageReferenceError(`A registry address with a port (${host}) is not supported. ${SUPPORTED_IMAGES_SENTENCE}`, 'unsupported_registry');
  }
  if (host === 'gcr.io' || host.endsWith('.gcr.io')) {
    return new ImageReferenceError(`Container Registry (${host}) is not supported. Its images now live in Artifact Registry: `
      + `use the REGION-docker.pkg.dev address. ${SUPPORTED_IMAGES_SENTENCE}`, 'unsupported_registry');
  }
  return new ImageReferenceError(`Images from ${host} are not supported yet. ${SUPPORTED_IMAGES_SENTENCE}`, 'unsupported_registry');
}

/** The repository of `host` and `path`, or a refusal. */
function repositoryOf(host: string | null, path: string[]): ImageRepository {
  if (path.some(part => part === '.' || part === '..' || part === '')) {
    throw new ImageReferenceError('An image name has no empty parts, "." or "..".');
  }
  if (path.some(part => part !== part.toLowerCase())) {
    throw new ImageReferenceError('Image names use lowercase letters only. Tags may use capitals.');
  }
  const ar = host ? AR_HOST.exec(host) : null;
  if (host && ar) {
    const [projectId, repository, ...image] = path;
    if (!projectId || !repository || image.length === 0) {
      throw new ImageReferenceError('An Artifact Registry image is REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE.');
    }
    if (!AR_SEGMENT.test(projectId) || !AR_SEGMENT.test(repository) || !image.every(part => AR_PACKAGE_COMPONENT.test(part))) {
      throw new ImageReferenceError('Artifact Registry project, repository and image names use lowercase letters, digits and hyphens.');
    }
    return {
      registry: 'artifact-registry', repository: `${host}/${path.join('/')}`,
      artifactRegistry: { location: ar[1], projectId, repository, packageName: image.join('/') },
    };
  }
  if (!host || DOCKER_HUB_HOSTS.has(host)) {
    if (path.length === 0) throw new ImageReferenceError(`Enter the image name after ${host}/, for example ${host}/n8nio/n8n.`);
    if (path.length > 2) throw new ImageReferenceError('A Docker Hub image is NAME or NAMESPACE/NAME, for example nginx or n8nio/n8n.');
    if (!path.every(part => COMPONENT.test(part))) {
      throw new ImageReferenceError('Docker Hub names use lowercase letters, digits, and single periods, underscores or hyphens between them.');
    }
    const namespace = path.length === 1 ? 'library' : path[0];
    const name = path.at(-1)!;
    return { registry: 'docker-hub', repository: `docker.io/${namespace}/${name}`, dockerHub: { namespace, name } };
  }
  const pullThrough = PULL_THROUGH_BY_HOST.get(host);
  if (pullThrough) {
    if (path.length === 0) throw new ImageReferenceError(`Enter the image name after ${host}/, for example ${pullThrough.example}.`);
    if (path.length < pullThrough.minComponents || path.length > pullThrough.maxComponents) {
      throw new ImageReferenceError(`An image on ${host} is written ${pullThrough.example}.`);
    }
    if (!path.every(part => COMPONENT.test(part))) {
      throw new ImageReferenceError(`Image names on ${host} use lowercase letters, digits, and single periods, underscores or hyphens between them.`);
    }
    return { registry: pullThrough.id, repository: `${host}/${path.join('/')}`, pullThrough: { registry: pullThrough.id, host, path: path.join('/') } };
  }
  throw unsupportedHost(host);
}

function readText(input: unknown): string {
  if (typeof input !== 'string') throw new ImageReferenceError(`Enter an image, for example ${IMAGE_EXAMPLES}.`);
  const value = input.trim();
  if (!value) throw new ImageReferenceError(`Enter an image, for example ${IMAGE_EXAMPLES}.`);
  if (value.length > MAX_REFERENCE_LENGTH) throw new ImageReferenceError('This image reference is too long.');
  if (/\s/.test(value)) throw new ImageReferenceError('An image reference has no spaces.');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw new ImageReferenceError('Enter the image without https:// in front, for example nginx:1.27.');
  }
  return value;
}

function splitHost(name: string): { host: string | null; path: string[] } {
  const parts = name.split('/');
  const host = hostName(parts[0]) ? parts[0] : null;
  if (host && host !== host.toLowerCase()) throw new ImageReferenceError('Write the registry address in lowercase letters.');
  return { host, path: host ? parts.slice(1) : parts };
}

/** Parses what the user typed. Leading and trailing spaces are ignored. Throws `ImageReferenceError`. */
export function parseImageReference(input: unknown): ImageReference {
  const value = readText(input);
  const at = value.indexOf('@');
  if (at !== value.lastIndexOf('@')) throw new ImageReferenceError('An image reference has at most one @ before its digest.');
  const namePart = at === -1 ? value : value.slice(0, at);
  const digest = at === -1 ? null : value.slice(at + 1);
  if (digest !== null) {
    if (!digest.startsWith('sha256:')) {
      throw new ImageReferenceError('Only sha256 digests are supported, written as @sha256: and 64 hex characters.');
    }
    if (!DIGEST.test(digest)) {
      throw new ImageReferenceError('A sha256 digest has exactly 64 lowercase hex characters (0-9 and a-f) after sha256:.');
    }
  }
  const lastSlash = namePart.lastIndexOf('/');
  const colon = namePart.lastIndexOf(':');
  const tag = colon > lastSlash ? namePart.slice(colon + 1) : null;
  const name = colon > lastSlash ? namePart.slice(0, colon) : namePart;
  if (tag !== null && !TAG.test(tag)) {
    throw new ImageReferenceError('A tag has 1 to 128 letters, digits, underscores, periods or hyphens, and does not start with a period or hyphen.');
  }
  if (!name) throw new ImageReferenceError(`Enter the image name before the tag or digest, for example ${IMAGE_EXAMPLES}.`);
  const { host, path } = splitHost(name);
  const repository = repositoryOf(host, path);
  const defaultTag = tag === null && digest === null;
  const finalTag = defaultTag ? 'latest' : tag;
  return {
    ...repository, tag: finalTag, digest, defaultTag,
    canonical: digest ? `${repository.repository}@${digest}` : `${repository.repository}:${finalTag}`,
  };
}

/** Parses a repository without tag or digest (the tag list of the page). Throws `ImageReferenceError`. */
export function parseImageRepository(input: unknown): ImageRepository {
  const value = readText(input);
  if (value.includes('@')) throw new ImageReferenceError('Enter the image without a digest to list its tags.');
  const lastSlash = value.lastIndexOf('/');
  if (value.lastIndexOf(':') > lastSlash) throw new ImageReferenceError('Enter the image without a tag to list its tags.');
  const { host, path } = splitHost(value);
  return repositoryOf(host, path);
}

/**
 * Parses a pinned image as Soldeck stores and deploys it: an Artifact Registry digest exactly as
 * Soldeck always accepted it (an image in Soldeck's remote repositories is one), or a Docker Hub digest
 * in its canonical form `docker.io/<namespace>/<name>@sha256:…`. No tag, and never a ghcr.io or quay.io
 * address, which Cloud Run cannot pull. Throws `ImageReferenceError`.
 */
export function parsePinnedImage(value: unknown): string {
  const refused = () => new ImageReferenceError('Enter an image pinned by digest: an Artifact Registry image or a public Docker Hub image '
    + 'with @sha256: and 64 hex characters.');
  if (typeof value !== 'string' || value !== value.trim()) throw refused();
  let reference: ImageReference;
  try {
    reference = parseImageReference(value);
  } catch {
    throw refused();
  }
  if (!reference.digest || reference.tag !== null || reference.canonical !== value) throw refused();
  // Cloud Run cannot pull from a pull-through registry: such an image runs from Soldeck's remote
  // repository (`pullThroughImageOf`), which is an Artifact Registry image.
  if (pullThroughRegistry(reference.registry)) throw refused();
  return value;
}

/** The pinned image of a repository and a digest: what Cloud Run runs. */
export function pinnedImageOf(repository: Pick<ImageRepository, 'repository'>, digest: string): string {
  return `${repository.repository}@${digest}`;
}

/** Where an environment deploys: its project and region. A pull-through image is deployed from a repository there. */
export interface DeployLocation {
  projectId: string;
  region: string;
}

/** Soldeck's remote repository for `registry` in a project and region (`soldeck-ghcr` in `europe-west1`). */
export interface PullThroughRepositoryTarget extends DeployLocation {
  registry: PullThroughRegistryId;
  /** The repository id: `soldeck-ghcr`. */
  repository: string;
}

/**
 * The image Cloud Run runs for a pull-through image pinned to `digest`: the same image in Soldeck's
 * remote repository in `location`, `<region>-docker.pkg.dev/<project>/soldeck-ghcr/<owner>/<name>@sha256:…`.
 * That repository pulls `ghcr.io/<owner>/<name>` from the registry the first time it is asked for it.
 */
export function pullThroughImageOf(path: PullThroughImagePath, digest: string, location: DeployLocation): string {
  const registry = PULL_THROUGH_REGISTRIES[path.registry];
  return `${location.region}-docker.pkg.dev/${location.projectId}/${registry.remoteRepository}/${path.path}@${digest}`;
}

const REMOTE_REPOSITORY_IMAGE = /^([a-z0-9-]+)-docker\.pkg\.dev\/([a-z0-9-]+)\/([a-z0-9-]+)\/(.+)$/;

/**
 * An image as the user knows it: an image in one of Soldeck's remote repositories
 * (`europe-west1-docker.pkg.dev/PROJECT/soldeck-ghcr/acme/app@sha256:…`) is the image on the registry
 * it came from (`ghcr.io/acme/app@sha256:…`). Every other image is returned unchanged.
 */
export function upstreamImageOf(image: string): string {
  const match = REMOTE_REPOSITORY_IMAGE.exec(image);
  const registry = match ? pullThroughRegistryOfRepository(match[3]) : null;
  return match && registry ? `${registry.host}/${match[4]}` : image;
}

/** The remote repository a pinned image is deployed from, when it is one of Soldeck's (`soldeck-ghcr`), or null. */
export function pullThroughRepositoryOfImage(image: string): PullThroughRepositoryTarget | null {
  const match = REMOTE_REPOSITORY_IMAGE.exec(image);
  const registry = match ? pullThroughRegistryOfRepository(match[3]) : null;
  return match && registry ? { registry: registry.id, repository: registry.remoteRepository, region: match[1], projectId: match[2] } : null;
}

/**
 * The remote repository a deployment runs its image from, only when the deployment is a pull-through
 * deploy: the reference the user gave (`imageReference`) is a ghcr.io or quay.io image, and the pinned
 * image is that same image in Soldeck's repository for that registry. An Artifact Registry image the user
 * gave by its own address is never one, whatever its repository is called. Null otherwise.
 */
export function pullThroughRepositoryOfDeployment(image: string, imageReference: string | null | undefined): PullThroughRepositoryTarget | null {
  const target = pullThroughRepositoryOfImage(image);
  if (!target || !imageReference) return null;
  let reference: ImageReference;
  try {
    reference = parseImageReference(imageReference);
  } catch {
    return null;
  }
  if (!('pullThrough' in reference) || reference.pullThrough.registry !== target.registry) return null;
  return upstreamImageOf(image).split('@')[0] === `${reference.pullThrough.host}/${reference.pullThrough.path}` ? target : null;
}

/** Versions a remote repository cached more than this many days ago are deleted by its cleanup policy. */
export const PULL_THROUGH_DELETE_AFTER_DAYS = 30;
/** The most recent versions of each image the cleanup policy of a remote repository always keeps. */
export const PULL_THROUGH_KEEP_RECENT = 3;

/**
 * What creating Soldeck's remote repository means, in plain words: the preview of a new service's setup
 * and the confirmation of a deploy to an existing service both say it before it is created.
 */
export function pullThroughCreationNotice(target: PullThroughRepositoryTarget, options: { later?: boolean } = {}): string {
  const registry = PULL_THROUGH_REGISTRIES[target.registry];
  // `later`: said by a preview that is applied some time after it was made; another deploy may have created it by then.
  const creates = options.later ? 'If it is not there when the image is deployed, the deploy creates it' : 'It does not exist yet, so this deploy creates it';
  return `Cloud Run cannot pull images from ${registry.host} itself, so Soldeck pulls them through a remote repository of Artifact Registry `
    + `in your project: ${target.repository} in ${target.region} of project ${target.projectId}. ${creates}, with image scanning off. `
    + `It keeps copies of the ${registry.host} images you deploy: Artifact Registry charges about $${GLOBAL_PRICES.artifactRegistryGib.toFixed(2)} `
    + `per GB a month for storage, and the first ${GLOBAL_PRICES.artifactRegistryFreeGib} GB a month of each billing account is free. `
    + `Copies cached more than ${PULL_THROUGH_DELETE_AFTER_DAYS} days ago are deleted, except the ${PULL_THROUGH_KEEP_RECENT} most recent of each image. `
    + 'It stays when an environment is deleted, because other environments in this project and region may deploy through it.';
}

/** True for an image in Docker Hub (by its canonical pinned or tag form). */
export function isDockerHubImage(image: string): boolean {
  return image.startsWith('docker.io/');
}

/** The host Cloud Run names when it reports a revision of a public Docker Hub image. */
export const CLOUD_RUN_DOCKER_HUB_MIRROR = 'mirror.gcr.io';

const PINNED = /^(.+)@(sha256:[a-f0-9]{64})$/;

/**
 * The repositories Cloud Run may name when it reports a revision of the pinned image `deployed`:
 * Google's mirror for a Docker Hub image (`docker.io/library/nginx` → `mirror.gcr.io/library/nginx`, as
 * measured) or the Docker Hub repository itself (should Cloud Run ever report it unmirrored), the
 * repository itself for Artifact Registry. Empty for anything else.
 */
function reportedRepositories(deployed: string): string[] {
  const repository = PINNED.exec(deployed)?.[1];
  if (!repository) return [];
  if (repository.startsWith('docker.io/')) return [`${CLOUD_RUN_DOCKER_HUB_MIRROR}/${repository.slice('docker.io/'.length)}`, repository];
  return /^[a-z0-9-]+-docker\.pkg\.dev\//.test(repository) ? [repository] : [];
}

/**
 * True when `reported`, the image Cloud Run gives for a revision, may be how Cloud Run reports the
 * pinned image `deployed`. Measured on real Cloud Run: the service's template keeps the image as it was
 * set, but a revision reports the image it pulled:
 * - a Docker Hub image through Google's mirror: `docker.io/library/nginx@sha256:<index>` reports
 *   `mirror.gcr.io/library/nginx@sha256:<linux/amd64 image in that index>` (official and other
 *   namespaces alike: `n8nio/n8n` reports `mirror.gcr.io/n8nio/n8n`);
 * - an Artifact Registry image index: the same repository with the digest of its linux/amd64 image.
 * Only the repository is compared here. A caller must also prove the digest: that the revision was made
 * from a template that holds `deployed`, or that the registry lists the reported digest in `deployed`
 * (`cloudRunDigests` in packages/gcp).
 */
export function isCloudRunReportOf(deployed: string, reported: string | undefined): boolean {
  const match = reported ? PINNED.exec(reported) : null;
  return Boolean(match && reportedRepositories(deployed).includes(match[1]));
}

/** One tag of a repository, as the page lists them. */
export interface ImageTag {
  tag: string;
  digest: string;
  /** When the tag last moved (or its image was last updated), or null when the registry does not say. */
  updatedAt: string | null;
}

/** What a registry says about one image: the digest a reference names and the platforms it offers. */
export interface ImageInspection {
  digest: string;
  /**
   * `os/architecture[/variant]` of each image a multi-platform image lists (attestations left out),
   * or of the single image. Empty when the registry did not say (a single image whose settings
   * could not be read).
   */
  platforms: string[];
  /** The manifest media type the registry answered. */
  mediaType: string;
}

export type ImageLookupErrorCode =
  | 'not_found' | 'private' | 'denied' | 'rate_limited' | 'timeout' | 'unavailable' | 'no_amd64' | 'unsupported_manifest' | 'sign_in'
  | 'tag_moved' | 'pull_through_conflict'
  /** Google refused a request for good (not a permission, not "try again"): asking again gives the same answer. */
  | 'refused';

/** A registry could not answer, or answered that the image cannot be deployed. The message is plain and complete. */
export class ImageLookupError extends Error {
  constructor(message: string, readonly code: ImageLookupErrorCode) {
    super(message);
    this.name = 'ImageLookupError';
  }

  /** The HTTP status the read API answers with. */
  get status(): number {
    return ({ not_found: 404, private: 403, denied: 403, rate_limited: 429, timeout: 504, unavailable: 502, no_amd64: 422,
      unsupported_manifest: 422, sign_in: 401, tag_moved: 409, pull_through_conflict: 409, refused: 502 } satisfies Record<ImageLookupErrorCode, number>)[this.code];
  }
}

/**
 * Reads registries: Artifact Registry as the signed-in Google account, Docker Hub anonymously. Never
 * through a credential of Soldeck's own. Only reads. Implemented in packages/gcp/src/image-resolver.ts.
 */
export interface ImageResolverPort {
  /** The digest `reference` names (its tag, or the digest itself) and the platforms it offers. Throws `ImageLookupError`. */
  inspect(reference: ImageReference, signal?: AbortSignal): Promise<ImageInspection>;
  /** The tags of a repository, newest first, at most 100. Throws `ImageLookupError`. */
  listTags(repository: ImageRepository, signal?: AbortSignal): Promise<ImageTag[]>;
  /**
   * Whether Soldeck's remote repository for a pull-through registry exists in a project and region,
   * read as the signed-in account. Throws `ImageLookupError` when it cannot be read, and
   * `pull_through_conflict` when a repository with that id exists but is not a remote repository of
   * that registry. Without it, pull-through images cannot be deployed.
   */
  pullThroughRepository?(target: PullThroughRepositoryTarget, signal?: AbortSignal): Promise<{ exists: boolean }>;
}

/** Cloud Run runs `linux/amd64` images only (any `linux/amd64/<variant>` too). */
export const CLOUD_RUN_PLATFORM = 'linux/amd64';

/**
 * Refuses an image that offers platforms, none of them `linux/amd64`. An image whose platforms are
 * not known (empty) is left to Cloud Run.
 */
export function assertRunsOnCloudRun(repository: string, inspection: ImageInspection): void {
  if (inspection.platforms.length && !inspection.platforms.some(platform =>
    platform === CLOUD_RUN_PLATFORM || platform.startsWith(`${CLOUD_RUN_PLATFORM}/`))) {
    throw new ImageLookupError(`${repository} has no linux/amd64 image (it offers ${inspection.platforms.join(', ')}). `
      + 'Cloud Run runs linux/amd64 images only: choose a tag built for linux/amd64.', 'no_amd64');
  }
}

/** The answer of the read API `GET /api/images/resolve`, and what a deploy records. */
export interface ResolvedImage {
  /** `repository@sha256:…`: what will run. */
  canonical: string;
  registry: ImageRegistry;
  repository: string;
  /** The tag the reference named (`latest` when none was given), or null for a digest. */
  tag: string | null;
  digest: string;
  platforms: string[];
  /** True when the user gave neither tag nor digest and `latest` was assumed. */
  defaultTag: boolean;
}

/** Resolves a parsed reference to the digest it names now, refusing an image Cloud Run cannot run. */
export async function resolveImageReference(reference: ImageReference, resolver: ImageResolverPort,
  signal?: AbortSignal): Promise<ResolvedImage> {
  const inspection = await resolver.inspect(reference, signal);
  if (!DIGEST.test(inspection.digest)) {
    throw new ImageLookupError(`The registry did not return a usable digest for ${reference.canonical}. Try again.`, 'unavailable');
  }
  if (reference.digest && inspection.digest !== reference.digest) {
    throw new ImageLookupError(`The registry answered another digest for ${reference.canonical}. Try again.`, 'unavailable');
  }
  assertRunsOnCloudRun(reference.repository, inspection);
  return {
    canonical: pinnedImageOf(reference, inspection.digest), registry: reference.registry, repository: reference.repository,
    tag: reference.tag, digest: inspection.digest, platforms: inspection.platforms, defaultTag: reference.defaultTag,
  };
}

/** The image a deploy runs, and the tag reference it came from. */
export interface ImageForDeploy {
  /**
   * The pinned image: `repository@sha256:…`. For a pull-through image it is the image in Soldeck's
   * remote repository of the environment's project and region (`pullThroughImageOf`).
   */
  image: string;
  /**
   * The tag form the user gave (`docker.io/library/nginx:1.27`), recorded with the deployment. Null
   * when the user gave a digest: the image is then the whole story. A pull-through image always keeps
   * the reference the user gave (`ghcr.io/acme/app:v1`, or `ghcr.io/acme/app@sha256:…`), because the
   * image that runs is named after Soldeck's remote repository.
   */
  imageReference: string | null;
  /** The remote repository a pull-through image is deployed from. Absent for every other image. */
  pullThrough?: PullThroughRepositoryTarget;
  /**
   * Whether that repository existed when the deploy was asked for (`ImageResolverPort.pullThroughRepository`).
   * False: the deploy creates it, which the user approves first. Unset until it was read.
   */
  pullThroughExists?: boolean;
  /** What the user typed, trimmed: what a confirmation may repeat. */
  typed: string;
  /** True when `latest` was assumed because the user gave neither tag nor digest. */
  defaultTag: boolean;
}

/**
 * Turns what the user typed into the image a deploy runs. An Artifact Registry digest is used exactly
 * as given (no registry is asked, as before tags were supported). A Docker Hub digest is checked with
 * Docker Hub (it exists, it is public, it offers linux/amd64). A tag is resolved to the digest it names
 * now. Throws `ImageReferenceError` for what cannot be deployed at all and `ImageLookupError` when a
 * registry refused or did not answer; both messages are plain.
 */
export async function resolveImageForDeploy(input: unknown, resolver: ImageResolverPort | undefined,
  signal?: AbortSignal, location?: DeployLocation): Promise<ImageForDeploy> {
  const reference = parseImageReference(input);
  const typed = (input as string).trim();
  if (reference.digest && reference.registry === 'artifact-registry') {
    return { image: pinnedImageOf(reference, reference.digest), imageReference: null, typed, defaultTag: false };
  }
  if (!resolver) {
    throw new ImageLookupError('Soldeck cannot look up images here. Enter an Artifact Registry image by its sha256 digest.', 'unavailable');
  }
  if ('pullThrough' in reference && !location) {
    // Unreachable through the request paths, which all pass the environment's project and region.
    throw new ImageLookupError(`Soldeck needs the project and region to deploy an image from ${reference.pullThrough.host}.`, 'unavailable');
  }
  const resolved = await resolveImageReference(reference, resolver, signal);
  if ('pullThrough' in reference) {
    const registry = PULL_THROUGH_REGISTRIES[reference.pullThrough.registry];
    return {
      image: pullThroughImageOf(reference.pullThrough, resolved.digest, location!),
      imageReference: reference.canonical, typed, defaultTag: reference.defaultTag,
      pullThrough: { registry: registry.id, repository: registry.remoteRepository, projectId: location!.projectId, region: location!.region },
    };
  }
  return {
    image: resolved.canonical,
    imageReference: reference.digest ? null : `${reference.repository}:${reference.tag}`,
    typed, defaultTag: reference.defaultTag,
  };
}

/**
 * Checks the digest the page showed before the deploy (`expectedDigest` in the request, "Will run: … digest sha256:…")
 * against the digest the request resolved to now. A tag that moved in between is refused, so what runs
 * is never another image than the one the person saw. No shown digest (a script, an older page): the
 * request's own lookup decides, as before. Throws `ImageReferenceError` for a malformed value and
 * `ImageLookupError` (`tag_moved`) for another digest.
 */
export function checkShownDigest(deploy: Pick<ImageForDeploy, 'image'>, shownDigest: unknown): void {
  if (shownDigest === undefined || shownDigest === null || shownDigest === '') return;
  if (typeof shownDigest !== 'string' || !DIGEST.test(shownDigest)) {
    throw new ImageReferenceError('Send expectedDigest (the digest the page showed) as sha256: and 64 lowercase hex characters, or leave it out.');
  }
  const digest = PINNED.exec(deploy.image)?.[2];
  if (digest !== shownDigest) {
    throw new ImageLookupError(`The tag now points to another image: ${digest ?? deploy.image}. Check it and deploy again.`, 'tag_moved');
  }
}

/** `sha256:ab12cd34ef56…`: the first 12 hex characters, enough to tell digests apart. */
export function shortDigest(digest: string): string {
  const match = /^(sha256:)([a-f0-9]{12})[a-f0-9]*$/.exec(digest);
  return match ? `${match[1]}${match[2]}…` : digest;
}

/**
 * How Activity and log lines name a deployed image: "docker.io/library/nginx:1.27 (digest
 * sha256:ab12cd34ef56…)" when a tag was resolved, the pinned image otherwise.
 */
export function describeDeployedImage(image: string, imageReference?: string | null): string {
  const digest = image.split('@')[1];
  if (!digest || !DIGEST.test(digest)) return image;
  // A reference given by digest (a pull-through image keeps it): its repository and the digest once.
  const reference = imageReference?.includes('@') ? imageReference.split('@')[0] : imageReference;
  if (reference) return `${reference} (digest ${shortDigest(digest)})`;
  // An image pulled through Soldeck's remote repository is named as the user knows it.
  const upstream = upstreamImageOf(image);
  return upstream === image ? image : `${upstream.split('@')[0]} (digest ${shortDigest(digest)})`;
}
