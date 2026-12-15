/**
 * Typed browser client for Soldeck's image read API:
 *
 * - `GET /api/images/tags?ref=<repository without tag>&projectId=<id>`
 *   → `{ registry, repository, tags: [{ tag, digest, updatedAt }] }`, newest first.
 * - `GET /api/images/resolve?ref=<full reference>&projectId=<id>[&region=<region>]`
 *   → `{ canonical, registry, repository, tag, digest, platforms[, pullThrough] }`.
 *   For a ghcr.io or quay.io image, the page also sends the region it deploys to; the server may add
 *   `pullThrough: { repository, location, exists }`, whether the project already has Soldeck's
 *   remote repository for that registry there. Without it the page does not know, and says so.
 *
 * `projectId` is Soldeck's id of the connected project (the cloud target), which the server checks
 * like any other project read. Artifact Registry is read as the signed-in Google account; public
 * Docker Hub, ghcr.io and quay.io images anonymously, from the registry itself. Errors arrive as `{ error, message }` with a plain message, shown
 * as it is. Both calls only read; neither changes anything.
 */
import { fetchWhenFree } from './change-queue';
import { parseImageReference, pullThroughRegistry, type ImageRegistry } from './image-reference';

export interface ImageTag {
  tag: string;
  digest: string;
  /** ISO timestamp of the last push of this tag, or null when the registry does not say. */
  updatedAt: string | null;
}

export interface ImageTagList {
  registry: ImageRegistry;
  repository: string;
  tags: ImageTag[];
}

export interface ResolvedImage {
  /** `repository@sha256:…`: what will run, named as the user knows it (`ghcr.io/acme/app@sha256:…`). */
  canonical: string;
  registry: ImageRegistry;
  repository: string;
  tag: string | null;
  digest: string;
  /** `linux/amd64`, `linux/arm64`, … for a multi-platform image; may be empty for a single-platform one. */
  platforms: string[];
  /**
   * For a ghcr.io or quay.io image: Soldeck's remote repository it is pulled through, and whether the
   * project has it in that region yet. Null when the server did not say.
   */
  pullThrough: PullThroughRepository | null;
}

export interface PullThroughRepository {
  /** `soldeck-ghcr`, `soldeck-quay`. */
  repository: string;
  /** The region it is (or will be) in. */
  location: string;
  exists: boolean;
}

function pullThroughOf(value: unknown): PullThroughRepository | null {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : null;
  return item && typeof item.repository === 'string' && typeof item.location === 'string' && typeof item.exists === 'boolean'
    ? { repository: item.repository, location: item.location, exists: item.exists } : null;
}

/** Why a read failed. `rateLimited`: the registry asked Soldeck to slow down (HTTP 429). */
export class ImageApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'ImageApiError';
    this.status = status;
    this.code = code;
  }

  get rateLimited(): boolean {
    return this.status === 429 || this.code === 'rate_limited';
  }
}

export const imageApiUrls = {
  tags: (repository: string, projectId: string) =>
    `/api/images/tags?ref=${encodeURIComponent(repository)}&projectId=${encodeURIComponent(projectId)}`,
  resolve: (reference: string, projectId: string, region?: string | null) =>
    `/api/images/resolve?ref=${encodeURIComponent(reference)}&projectId=${encodeURIComponent(projectId)}`
    + (region ? `&region=${encodeURIComponent(region)}` : ''),
};

/**
 * The plain message and code of an error body. The contract is `{ error: code, message }`; Soldeck's
 * other routes answer `{ error: message, code }`, which is accepted too.
 */
function errorFrom(body: unknown, status: number): ImageApiError {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const message = typeof record.message === 'string' && record.message.trim() ? record.message
    : typeof record.error === 'string' && record.error.trim() && typeof record.code === 'string' ? record.error
      : status === 429 ? 'The registry is limiting requests right now. Wait a minute and try again.'
        : `Could not read the image (HTTP ${status}). Try again.`;
  const code = typeof record.code === 'string' ? record.code
    : typeof record.message === 'string' && typeof record.error === 'string' ? record.error : null;
  return new ImageApiError(message, status, code);
}

const REGISTRIES = new Set<string>(['artifact-registry', 'docker-hub', 'ghcr', 'quay']);

/**
 * The registry an answer names. One this page does not know yet is read from the repository (so a
 * ghcr.io image never passes for Artifact Registry), and Artifact Registry otherwise, as before.
 */
function registryOf(value: unknown, repository: string): ImageRegistry {
  if (typeof value === 'string' && REGISTRIES.has(value)) return value as ImageRegistry;
  const parsed = parseImageReference(repository);
  return parsed.ok ? parsed.reference.registry : 'artifact-registry';
}

async function readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetchWhenFree(url, { cache: 'no-store', signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ImageApiError('Soldeck could not be reached. Check that it is still running, then try again.', 0, 'network');
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw errorFrom(body, response.status);
  if (body === null || typeof body !== 'object') {
    throw new ImageApiError('The server returned an invalid answer. Try again.', response.status, 'invalid_response');
  }
  return body as T;
}

function validTag(item: unknown): item is ImageTag {
  const tag = item as Partial<ImageTag> | null;
  return Boolean(tag) && typeof tag!.tag === 'string' && typeof tag!.digest === 'string'
    && (tag!.updatedAt === null || tag!.updatedAt === undefined || typeof tag!.updatedAt === 'string');
}

/** The repository's tags, newest first (sorted again here, so the order never depends on the registry). */
export async function fetchImageTags(repository: string, projectId: string, signal?: AbortSignal): Promise<ImageTagList> {
  const body = await readJson<Partial<ImageTagList>>(imageApiUrls.tags(repository, projectId), signal);
  const tags = (Array.isArray(body.tags) ? body.tags.filter(validTag) : [])
    .map(tag => ({ tag: tag.tag, digest: tag.digest, updatedAt: tag.updatedAt ?? null }));
  const shownRepository = typeof body.repository === 'string' ? body.repository : repository;
  return { registry: registryOf(body.registry, shownRepository), repository: shownRepository, tags: sortTagsNewestFirst(tags) };
}

/** What a reference runs: its digest and platforms. */
export async function resolveImage(reference: string, projectId: string, signal?: AbortSignal,
  region?: string | null): Promise<ResolvedImage> {
  const parsed = parseImageReference(reference);
  // Only a pulled-through image needs the region: everything else reads exactly as before.
  const sendRegion = parsed.ok && pullThroughRegistry(parsed.reference.registry) ? region : null;
  const body = await readJson<Partial<ResolvedImage>>(imageApiUrls.resolve(reference, projectId, sendRegion), signal);
  if (typeof body.digest !== 'string' || typeof body.canonical !== 'string') {
    throw new ImageApiError('The server returned an invalid answer. Try again.', 200, 'invalid_response');
  }
  const repository = typeof body.repository === 'string' ? body.repository : body.canonical.split('@')[0];
  return {
    canonical: body.canonical,
    registry: registryOf(body.registry, repository),
    repository,
    tag: typeof body.tag === 'string' ? body.tag : null,
    digest: body.digest,
    platforms: Array.isArray(body.platforms) ? body.platforms.filter((item): item is string => typeof item === 'string') : [],
    pullThrough: pullThroughOf(body.pullThrough),
  };
}

/** Newest first; tags without a date last, in the order given. */
export function sortTagsNewestFirst(tags: readonly ImageTag[]): ImageTag[] {
  const time = (tag: ImageTag) => {
    const parsed = tag.updatedAt ? Date.parse(tag.updatedAt) : Number.NaN;
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  return tags.map((tag, index) => ({ tag, index }))
    .sort((a, b) => time(b.tag) - time(a.tag) || a.index - b.index)
    .map(({ tag }) => tag);
}

/**
 * The digest to send with a deploy as `expectedDigest`: the one the image field showed for exactly
 * what is being deployed (the field reports null again as soon as its value changes). Undefined when
 * nothing was shown for it (a digest typed, or still loading); the server's own lookup then decides.
 */
export function expectedDigestFor(typed: string, resolved: Pick<ResolvedImage, 'digest'> | null): string | undefined {
  if (!resolved || !typed.trim() || typed.includes('@')) return undefined;
  return resolved.digest;
}

/** `{ expectedDigest }` to spread into a deploy request, or nothing (see `expectedDigestFor`). */
export function withExpectedDigest(typed: string, resolved: Pick<ResolvedImage, 'digest'> | null): { expectedDigest?: string } {
  const digest = expectedDigestFor(typed, resolved);
  return digest ? { expectedDigest: digest } : {};
}

/**
 * True when the server refused a deploy because the tag points to another image now than the field
 * showed (HTTP 409, `image_tag_moved` for a Blueprint launch). The form looks the tag up again.
 */
export function isTagMovedRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { status, code, message } = error as { status?: unknown; code?: unknown; message?: unknown };
  return code === 'image_tag_moved'
    || (status === 409 && typeof message === 'string' && message.startsWith('The tag now points to another image'));
}
