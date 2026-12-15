/**
 * Public registries Cloud Run cannot pull from, which Soldeck deploys through an Artifact Registry remote
 * repository in the user's project (docs/adr/0020-pull-public-registries-through-a-remote-repository.md):
 * ghcr.io and quay.io. They are read here anonymously, with the shared registry reader
 * (oci-registry.ts); the Google token is never sent to them. Adding a registry is a profile here and an
 * entry in `PULL_THROUGH_REGISTRIES` (packages/core/src/image-reference.ts).
 *
 * Measured by hand (the answers fakes/image-registry.ts gives):
 * - ghcr.io: `GET ghcr.io/token?service=ghcr.io&scope=repository:<name>:pull` → 200 `{ token }` for a
 *   public repository, 403 `{"errors":[{"code":"DENIED","message":"requested access to the resource is
 *   denied"}]}` for one that is private or does not exist. `HEAD ghcr.io/v2/<name>/manifests/<tag>` → 200
 *   with `Content-Type` and `docker-content-digest`, 404 `MANIFEST_UNKNOWN` for a missing tag. Without a
 *   token every `/v2/` request is 401 with `www-authenticate: Bearer realm="https://ghcr.io/token"`.
 *   Tags: `GET ghcr.io/v2/<name>/tags/list?n=<n>` → `{ name, tags: [...] }` with a `Link: <...>; rel="next"`
 *   header when there are more; tag names only (no dates, no digests), oldest first, including the
 *   signature tags signing tools add (`sha256-<hex>`, `sha256-<hex>.sig`).
 * - quay.io: `GET quay.io/v2/auth?service=quay.io&scope=repository:<name>:pull` → 200 `{ token }`, also
 *   for a repository that is private or does not exist; the manifest then answers 401 `UNAUTHORIZED`.
 *   Tags: `GET quay.io/api/v1/repository/<name>/tag/?limit=100&onlyActiveTags=true` (no token) →
 *   `{ tags: [{ name, manifest_digest, start_ts, last_modified, is_manifest_list, ... }], page, has_additional }`,
 *   newest first; 401 `{"error_type":"invalid_token",...}` for a repository that is private or missing.
 */
import { ImageLookupError, type ImageInspection, type ImageTag, type PullThroughImagePath, type PullThroughRegistryId } from '@soldeck/core/image-reference';
import { OciRegistry, type OciRegistryOptions, type OciRegistryProfile } from './oci-registry';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** Tags signing tools add next to an image (`sha256-<hex>`, `.sig`, `.att`): not images to deploy. */
const SIGNATURE_TAG = /^sha256-[a-f0-9]{64}(?:\..+)?$/;
/** At most this many tag names are read from ghcr.io (pages of the registry's tag list). */
const GHCR_MAX_TAG_PAGES = 3;
const GHCR_TAG_PAGE = 1000;
/** ghcr.io's tag list has no digests: the newest this many tags are each asked for theirs (one `HEAD` each). */
export const GHCR_TAGS_WITH_DIGEST = 30;
const GHCR_HEAD_PARALLEL = 6;

const PUBLIC_ONLY = 'Soldeck deploys public images from ghcr.io and quay.io only.';

function profile(label: string, registryBase: string, tokenUrl: (name: string) => string, tokenRefusesPrivate: boolean): OciRegistryProfile {
  return {
    label, registryBase, tokenUrl, tokenRefusesPrivate,
    privateMessage: repository => `${label} has no public image ${repository}, or it is private. ${PUBLIC_ONLY}`,
    notFoundMessage: shown => `${label} has no ${shown}. Check the name and the tag.`,
    rateLimitedMessage: `${label} is limiting requests from this computer right now. Wait a while and try again.`,
  };
}

export const GHCR_PROFILE = profile('ghcr.io', 'https://ghcr.io',
  name => `https://ghcr.io/token?service=ghcr.io&scope=${encodeURIComponent(`repository:${name}:pull`)}`, true);
export const QUAY_PROFILE = profile('quay.io', 'https://quay.io',
  name => `https://quay.io/v2/auth?service=quay.io&scope=${encodeURIComponent(`repository:${name}:pull`)}`, false);

/** One pull-through registry, read anonymously. */
export abstract class PullThroughRegistryReader extends OciRegistry {
  inspect(path: PullThroughImagePath, tagOrDigest: string, signal?: AbortSignal): Promise<ImageInspection> {
    return this.inspectImage(path.path, `${path.host}/${path.path}`, tagOrDigest, signal);
  }

  cloudRunDigests(path: PullThroughImagePath, digest: string, signal?: AbortSignal): Promise<string[]> {
    return this.cloudRunDigestsOfImage(path.path, `${path.host}/${path.path}`, digest, signal);
  }

  abstract listTags(path: PullThroughImagePath, signal?: AbortSignal): Promise<ImageTag[]>;
}

/** ghcr.io (GitHub's container registry). */
export class GhcrRegistry extends PullThroughRegistryReader {
  constructor(options: OciRegistryOptions = {}) {
    super(GHCR_PROFILE, options);
  }

  /**
   * The newest tags, at most `GHCR_TAGS_WITH_DIGEST`. ghcr.io lists tag names only, oldest first, so
   * the list is read from the end (a list longer than `GHCR_MAX_TAG_PAGES` pages is refused with a plain
   * message: its newest tags are not in what was read), signature tags left out, and each tag kept is asked for its digest
   * with a `HEAD`. A tag whose image cannot be deployed (an old format) or that vanished meanwhile is
   * left out. No dates: `updatedAt` is null.
   */
  async listTags(path: PullThroughImagePath, signal?: AbortSignal): Promise<ImageTag[]> {
    const shownRepository = `${path.host}/${path.path}`;
    const token = await this.pullToken(path.path, shownRepository, signal);
    const names: string[] = [];
    let next: string | null = `/v2/${path.path}/tags/list?n=${GHCR_TAG_PAGE}`;
    for (let page = 0; next && page < GHCR_MAX_TAG_PAGES; page += 1) {
      const response = await this.send(`${GHCR_PROFILE.registryBase}${next}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      }, signal);
      this.refuse(response, shownRepository, shownRepository);
      next = nextPage(response.headers.get('link'), path.path);
      const body = await this.readJson(response, `the tags of ${shownRepository}`);
      const tags = (body as { tags?: unknown }).tags;
      if (tags !== null && tags !== undefined && !Array.isArray(tags)) {
        throw new ImageLookupError(`ghcr.io answered the tags of ${shownRepository} in an unexpected form. Try again.`, 'unavailable');
      }
      names.push(...(tags ?? []).filter((tag): tag is string => typeof tag === 'string'));
    }
    // The list is read oldest first: when it goes on past what Soldeck reads, the newest tags are in the part
    // not read, so the end of what was read is not "the newest". Say so instead of offering old tags as new.
    if (next) {
      throw new ImageLookupError(`${shownRepository} has more than ${(GHCR_MAX_TAG_PAGES * GHCR_TAG_PAGE).toLocaleString('en-US')} tags, `
        + 'more than Soldeck reads to find the newest ones. Type the tag you want.', 'unavailable');
    }
    const newest = [...new Set(names)].reverse().filter(tag => !SIGNATURE_TAG.test(tag)).slice(0, GHCR_TAGS_WITH_DIGEST);
    const found: (ImageTag | null)[] = new Array(newest.length).fill(null);
    let index = 0;
    const work = async () => {
      while (index < newest.length) {
        const position = index++;
        const tag = newest[position]!;
        try {
          const head = await this.headManifest(path.path, token, tag, `${shownRepository}:${tag}`, shownRepository, signal);
          found[position] = { tag, digest: head.digest, updatedAt: null };
        } catch (error) {
          // A rate limit or a lost connection ends the list with the plain message; one tag that
          // vanished or is an old format is only left out.
          if (!(error instanceof ImageLookupError) || !['not_found', 'unsupported_manifest'].includes(error.code)) throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(GHCR_HEAD_PARALLEL, newest.length) }, work));
    return found.filter((tag): tag is ImageTag => tag !== null);
  }
}

/**
 * The next page of ghcr.io's tag list from its `Link` header (`</v2/<name>/tags/list?last=x&n=5>; rel="next"`).
 * Only a path of the same repository on the same host is followed.
 */
export function nextPage(link: string | null, name: string): string | null {
  const match = link ? /<([^>]+)>\s*;\s*rel="?next"?/.exec(link) : null;
  const target = match?.[1];
  return target && target.startsWith(`/v2/${name}/tags/list?`) ? target : null;
}

interface QuayTag {
  name?: unknown;
  manifest_digest?: unknown;
  start_ts?: unknown;
  last_modified?: unknown;
}

/** quay.io (Red Hat's registry). */
export class QuayRegistry extends PullThroughRegistryReader {
  constructor(options: OciRegistryOptions = {}) {
    super(QUAY_PROFILE, options);
  }

  /** The newest tags, at most 100, from quay.io's public API (one request: names, digests and times). */
  async listTags(path: PullThroughImagePath, signal?: AbortSignal): Promise<ImageTag[]> {
    const shownRepository = `${path.host}/${path.path}`;
    const response = await this.send(`https://quay.io/api/v1/repository/${path.path}/tag/?limit=100&onlyActiveTags=true`,
      { headers: { Accept: 'application/json' } }, signal);
    this.refuse(response, shownRepository, shownRepository);
    const body = await this.readJson(response, `the tags of ${shownRepository}`);
    const tags = (body as { tags?: unknown }).tags;
    if (!Array.isArray(tags)) throw new ImageLookupError(`quay.io answered the tags of ${shownRepository} in an unexpected form. Try again.`, 'unavailable');
    const listed: ImageTag[] = [];
    for (const entry of tags as QuayTag[]) {
      if (typeof entry?.name !== 'string' || typeof entry.manifest_digest !== 'string' || !DIGEST.test(entry.manifest_digest)) continue;
      const seconds = typeof entry.start_ts === 'number' && Number.isFinite(entry.start_ts) ? entry.start_ts : null;
      const modified = typeof entry.last_modified === 'string' && Number.isFinite(Date.parse(entry.last_modified)) ? Date.parse(entry.last_modified) : null;
      const time = seconds !== null ? seconds * 1000 : modified;
      listed.push({ tag: entry.name, digest: entry.manifest_digest, updatedAt: time === null ? null : new Date(time).toISOString() });
    }
    const time = (tag: ImageTag) => (tag.updatedAt ? Date.parse(tag.updatedAt) : 0);
    return listed.sort((a, b) => time(b) - time(a)).slice(0, 100);
  }
}

/** A reader for each pull-through registry. */
export function pullThroughReaders(options: OciRegistryOptions = {}): Record<PullThroughRegistryId, PullThroughRegistryReader> {
  return { ghcr: new GhcrRegistry(options), quay: new QuayRegistry(options) };
}
