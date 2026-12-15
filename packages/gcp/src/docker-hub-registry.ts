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
 */
import { ImageLookupError, type DockerHubImagePath, type ImageInspection, type ImageTag } from '@soldeck/core/image-reference';

export const DOCKER_HUB_AUTH = 'https://auth.docker.io/token';
export const DOCKER_HUB_REGISTRY = 'https://registry-1.docker.io';
export const DOCKER_HUB_WEB = 'https://hub.docker.com';

export const INDEX_MEDIA_TYPES = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']);
export const IMAGE_MEDIA_TYPES = new Set(['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']);
/** What Soldeck asks for: every manifest kind Cloud Run can run. Schema 1 manifests are not asked for and are refused. */
export const MANIFEST_ACCEPT = [...INDEX_MEDIA_TYPES, ...IMAGE_MEDIA_TYPES].join(', ');

const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** The largest manifest or settings file read (real ones are a few kB; nginx's index is 10 kB). */
const MAX_BODY_BYTES = 1024 * 1024;

export interface DockerHubOptions {
  fetchImpl?: typeof fetch;
  /** Per request (default 10 s). */
  timeoutMs?: number;
}

interface ManifestPlatform { os?: unknown; architecture?: unknown; variant?: unknown }

/** `os/architecture[/variant]`, or null for an attestation (`unknown/unknown`) or a malformed entry. */
export function platformName(platform: ManifestPlatform | undefined): string | null {
  const os = platform?.os;
  const architecture = platform?.architecture;
  if (typeof os !== 'string' || typeof architecture !== 'string' || !os || !architecture || os === 'unknown' || architecture === 'unknown') return null;
  return `${os}/${architecture}${typeof platform?.variant === 'string' && platform.variant ? `/${platform.variant}` : ''}`;
}

/** The platforms an image index lists, in order, without attestations and repeats. */
export function indexPlatforms(index: unknown): string[] | null {
  const manifests = (index as { manifests?: unknown } | null)?.manifests;
  if (!Array.isArray(manifests)) return null;
  const names = manifests.map(entry => platformName((entry as { platform?: ManifestPlatform } | null)?.platform));
  return [...new Set(names.filter((name): name is string => name !== null))];
}

/**
 * The digests Cloud Run may report for a revision of the image `digest` whose manifest is `manifest`:
 * the digest itself and, for an image index, each linux/amd64 image in it. Measured on real Cloud Run: a
 * revision of an index reports the linux/amd64 image it pulled, not the index (isCloudRunReportOf).
 */
export function cloudRunDigestsOf(digest: string, manifest: unknown): string[] {
  const entries = (manifest as { manifests?: unknown } | null)?.manifests;
  const digests = [digest];
  for (const entry of Array.isArray(entries) ? entries as { digest?: unknown; platform?: ManifestPlatform }[] : []) {
    if (typeof entry?.digest === 'string' && DIGEST.test(entry.digest) && platformName(entry.platform)?.startsWith('linux/amd64')) {
      digests.push(entry.digest);
    }
  }
  return digests;
}

/** The settings-file digest of a single-platform manifest, or null. */
export function configDigestOf(manifest: unknown): string | null {
  const digest = (manifest as { config?: { digest?: unknown } } | null)?.config?.digest;
  return typeof digest === 'string' && DIGEST.test(digest) ? digest : null;
}

/** Keeps what is known about a digest: it never changes. */
export class PlatformCache {
  private readonly entries = new Map<string, string[]>();
  constructor(private readonly limit = 500) {}
  get(key: string) { return this.entries.get(key); }
  set(key: string, platforms: string[]) {
    if (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, platforms);
  }
}

export class DockerHubRegistry {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly platforms = new PlatformCache();

  constructor(options: DockerHubOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  /** The digest `tagOrDigest` names now, and the platforms it offers. */
  async inspect(path: DockerHubImagePath, tagOrDigest: string, signal?: AbortSignal): Promise<ImageInspection> {
    const name = `${path.namespace}/${path.name}`;
    const shown = DIGEST.test(tagOrDigest) ? `${shownName(path)}@${tagOrDigest}` : `${shownName(path)}:${tagOrDigest}`;
    const token = await this.pullToken(name, signal);
    const head = await this.send(`${DOCKER_HUB_REGISTRY}/v2/${name}/manifests/${encodeURIComponent(tagOrDigest)}`, {
      method: 'HEAD', headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    }, signal);
    await head.body?.cancel().catch(() => {});
    this.refuse(head, shown, path);
    const digest = head.headers.get('docker-content-digest')?.trim() ?? '';
    const mediaType = head.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    if (!DIGEST.test(digest)) {
      throw new ImageLookupError(`Docker Hub did not say which digest ${shown} has. Try again.`, 'unavailable');
    }
    if (!INDEX_MEDIA_TYPES.has(mediaType) && !IMAGE_MEDIA_TYPES.has(mediaType)) {
      throw new ImageLookupError(`${shown} uses an old image format (${mediaType || 'unknown'}) that Cloud Run cannot run. `
        + 'Choose a newer tag of this image.', 'unsupported_manifest');
    }
    const cached = this.platforms.get(digest);
    if (cached) return { digest, platforms: cached, mediaType };
    const platforms = await this.readPlatforms(name, digest, mediaType, token, shown, path, signal);
    if (platforms !== null) this.platforms.set(digest, platforms);
    return { digest, platforms: platforms ?? [], mediaType };
  }

  /**
   * The digests Cloud Run may report for a revision of `digest`: the digest itself and, for an image
   * index, the digest of each linux/amd64 image in it (cloudRunDigestsOf). A digest never changes what it
   * names, so the answer is kept and Docker Hub is asked once per digest.
   */
  async cloudRunDigests(path: DockerHubImagePath, digest: string, signal?: AbortSignal): Promise<string[]> {
    const key = `cloud-run:${path.namespace}/${path.name}@${digest}`;
    const cached = this.platforms.get(key);
    if (cached) return cached;
    const name = `${path.namespace}/${path.name}`;
    const shown = `${shownName(path)}@${digest}`;
    const token = await this.pullToken(name, signal);
    const manifest = await this.send(`${DOCKER_HUB_REGISTRY}/v2/${name}/manifests/${digest}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    }, signal);
    this.refuse(manifest, shown, path);
    const digests = cloudRunDigestsOf(digest, await this.readJson(manifest, `the manifest of ${shown}`));
    this.platforms.set(key, digests);
    return digests;
  }

  /** The tags of a public repository, newest first, at most 100. */
  async listTags(path: DockerHubImagePath, signal?: AbortSignal): Promise<ImageTag[]> {
    const url = `${DOCKER_HUB_WEB}/v2/repositories/${path.namespace}/${path.name}/tags?page_size=100&ordering=last_updated`;
    const response = await this.send(url, { headers: { Accept: 'application/json' } }, signal);
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      throw new ImageLookupError(`Docker Hub has no public image ${shownName(path)}. Check the name; Soldeck deploys only public Docker Hub images.`, 'not_found');
    }
    this.refuse(response, shownName(path), path);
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

  private async pullToken(name: string, signal?: AbortSignal): Promise<string> {
    const url = `${DOCKER_HUB_AUTH}?service=registry.docker.io&scope=${encodeURIComponent(`repository:${name}:pull`)}`;
    const response = await this.send(url, { headers: { Accept: 'application/json' } }, signal);
    if (response.status === 429) this.refuse(response, name, null);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ImageLookupError(`Docker Hub's sign-in service answered HTTP ${response.status}. Try again in a minute.`, 'unavailable');
    }
    const body = await this.readJson(response, 'an anonymous Docker Hub pull token');
    const token = (body as { token?: unknown; access_token?: unknown }).token ?? (body as { access_token?: unknown }).access_token;
    if (typeof token !== 'string' || !token) throw new ImageLookupError('Docker Hub did not give an anonymous pull token. Try again.', 'unavailable');
    return token;
  }

  /** Null when the platforms could not be read (they are then not known, and not kept). */
  private async readPlatforms(name: string, digest: string, mediaType: string, token: string, shown: string,
    path: DockerHubImagePath, signal?: AbortSignal): Promise<string[] | null> {
    const manifest = await this.send(`${DOCKER_HUB_REGISTRY}/v2/${name}/manifests/${digest}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    }, signal);
    this.refuse(manifest, shown, path);
    const body = await this.readJson(manifest, `the manifest of ${shown}`);
    if (INDEX_MEDIA_TYPES.has(mediaType)) {
      const platforms = indexPlatforms(body);
      if (!platforms) throw new ImageLookupError(`Docker Hub answered the image list of ${shown} in an unexpected form. Try again.`, 'unavailable');
      return platforms;
    }
    const config = configDigestOf(body);
    if (!config) return null;
    try {
      // Docker Hub answers a blob with a redirect to its download service, which is followed.
      const blob = await this.send(`${DOCKER_HUB_REGISTRY}/v2/${name}/blobs/${config}`, {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'follow',
      }, signal);
      if (!blob.ok) {
        await blob.body?.cancel().catch(() => {});
        return null;
      }
      const platform = platformName(await this.readJson(blob, `the settings of ${shown}`) as ManifestPlatform);
      return platform ? [platform] : null;
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  }

  /** Throws the plain refusal for a failed answer; returns for a success. */
  private refuse(response: Response, shown: string, path: DockerHubImagePath | null): void {
    if (response.ok) return;
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) {
      throw new ImageLookupError('Docker Hub is limiting requests from this computer right now (it allows a set number per hour '
        + 'without an account). Wait a while and try again, or copy the image into Artifact Registry.', 'rate_limited');
    }
    if (response.status === 404) {
      throw new ImageLookupError(`Docker Hub has no ${shown}. Check the name and the tag.`, 'not_found');
    }
    if (response.status === 401 || response.status === 403) {
      // Docker Hub answers a private repository and one that does not exist alike: 401, insufficient_scope.
      throw new ImageLookupError(`Docker Hub has no public image ${path ? shownName(path) : shown}, or it is private. `
        + 'Soldeck deploys only public Docker Hub images; copy a private image into Artifact Registry to deploy it.', 'private');
    }
    throw new ImageLookupError(`Docker Hub answered HTTP ${response.status} for ${shown}. Try again in a minute.`, 'unavailable');
  }

  private async readJson(response: Response, what: string): Promise<unknown> {
    let text: string;
    try {
      text = await readBodyText(response, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) throw new ImageLookupError(`Docker Hub sent more than Soldeck reads for ${what}.`, 'unavailable');
      throw new ImageLookupError(`Docker Hub stopped answering while sending ${what}. Try again.`, 'timeout');
    }
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object') return value;
    } catch { /* answered below */ }
    throw new ImageLookupError(`Docker Hub answered ${what} with something that is not JSON. A proxy may have answered instead. Try again.`, 'unavailable');
  }

  private async send(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        redirect: 'error', cache: 'no-store', ...init,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) {
        throw new ImageLookupError('Docker Hub did not answer in time. Check the internet connection of this computer and try again.', 'timeout');
      }
      throw new ImageLookupError('Soldeck could not reach Docker Hub. Check the internet connection of this computer and try again.', 'unavailable');
    }
  }
}

/** How a Docker Hub image is named in messages: `nginx` for an official image, `n8nio/n8n` otherwise. */
function shownName(path: DockerHubImagePath): string {
  return path.namespace === 'library' ? path.name : `${path.namespace}/${path.name}`;
}

class BodyTooLarge extends Error {}

/**
 * The body of `response` as text, read as a stream and stopped once it passes `limit` bytes. A
 * declared `Content-Length` over the limit is refused before reading; an answer sent in chunks or
 * compressed (no usable length) is counted as it arrives, so it never fills memory either.
 */
export async function readBodyText(response: Response, limit: number): Promise<string> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > limit) {
    await response.body?.cancel().catch(() => {});
    throw new BodyTooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
