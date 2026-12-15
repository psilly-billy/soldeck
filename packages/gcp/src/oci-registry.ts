/**
 * A public container registry read anonymously, through the registry API every OCI registry speaks
 * (docs/adr/0019-deploy-images-by-tag-pinned-to-a-digest.md, docs/adr/0020-pull-public-registries-through-a-remote-repository.md).
 * Soldeck holds no account on these registries and sends no credential of the user's: the Google
 * token never leaves for a host that is not Google's.
 *
 * - A tag is resolved with an anonymous pull token from the registry's token service, then
 *   `HEAD /v2/<name>/manifests/<tag>`, whose `Docker-Content-Digest` header is the digest and
 *   `Content-Type` the kind of manifest. A `HEAD` is the cheapest read a registry offers (Docker Hub
 *   does not count it against its pull limit).
 * - The platforms are read from the manifest by its digest (one `GET`) and, for a single-platform
 *   image, from its small settings file (a blob). They never change for a digest, so they are kept in
 *   memory and read once.
 * - Every request goes only to an `https:` address on the public internet: the host's resolved
 *   addresses are checked before each request, never loopback, link-local (the metadata address),
 *   private or unique-local ones (public-address.ts).
 * - Every request has a time limit, and every answer is read as a stream and stopped at 1 MB.
 *   Redirects are refused, except for the settings file, which a registry serves from its download
 *   service: that redirect is followed by hand, at most `MAX_REDIRECTS` hops, each to a checked public
 *   `https:` address, and without any credential (the anonymous token is not sent on a redirect).
 *
 * Docker Hub (docker-hub-registry.ts), ghcr.io and quay.io (public-registries.ts) are profiles of this
 * reader: what differs is where the token comes from, how tags are listed, and the words of a refusal.
 * Every answer becomes an `ImageLookupError` with a plain message; a raw error never reaches the user.
 */
import { ImageLookupError, type ImageInspection } from '@soldeck/core/image-reference';
import { refusedAddress, systemLookup, type HostLookup } from './public-address';

export const INDEX_MEDIA_TYPES = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']);
export const IMAGE_MEDIA_TYPES = new Set(['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']);
/** What Soldeck asks for: every manifest kind Cloud Run can run. Schema 1 manifests are not asked for and are refused. */
export const MANIFEST_ACCEPT = [...INDEX_MEDIA_TYPES, ...IMAGE_MEDIA_TYPES].join(', ');

const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** The largest manifest, settings file or tag list read (real manifests are a few kB; nginx's index is 10 kB). */
export const MAX_BODY_BYTES = 1024 * 1024;
/** The most redirects followed for a settings file (Docker Hub, ghcr.io and quay.io each use one). */
export const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface OciRegistryOptions {
  fetchImpl?: typeof fetch;
  /** Per request (default 10 s). */
  timeoutMs?: number;
  /**
   * Resolves a host's addresses, which must all be public. Default: the system resolver when requests go
   * through the global fetch; with another `fetchImpl` (a test's fake) and no `lookup`, only the
   * address as written is checked, so no test asks real DNS.
   */
  lookup?: HostLookup;
}

/** What tells one public registry from another. */
export interface OciRegistryProfile {
  /** How messages name the registry: `Docker Hub`, `ghcr.io`. */
  label: string;
  /** `https://registry-1.docker.io`: where `/v2/...` is asked. */
  registryBase: string;
  /** The anonymous pull token service for repository `name` (`library/nginx`). */
  tokenUrl(name: string): string;
  /**
   * True when the token service itself refuses a repository that is private or does not exist
   * (ghcr.io answers 403 `DENIED` there). False when it gives a token for anything (Docker Hub, quay.io).
   */
  tokenRefusesPrivate: boolean;
  /** The refusal for a private repository, or one that does not exist (registries answer both alike). */
  privateMessage(repository: string): string;
  /** The refusal for an image or tag that does not exist. */
  notFoundMessage(shown: string): string;
  /** The refusal for a rate limit (HTTP 429). */
  rateLimitedMessage: string;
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

/** What a manifest `HEAD` said: the digest and the kind of manifest. */
export interface ManifestHead {
  digest: string;
  mediaType: string;
}

/** An anonymous reader of one public registry (see the top of this file). */
export class OciRegistry {
  protected readonly fetchImpl: typeof fetch;
  protected readonly timeoutMs: number;
  private readonly lookupHost: HostLookup | undefined;
  private readonly platforms = new PlatformCache();

  constructor(protected readonly profile: OciRegistryProfile, options: OciRegistryOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.lookupHost = options.lookup ?? (this.fetchImpl === globalThis.fetch ? systemLookup : undefined);
  }

  /**
   * The digest `tagOrDigest` names now in repository `name` (`library/nginx`), and the platforms it
   * offers. `shownRepository` is how messages name the repository (`nginx`).
   */
  protected async inspectImage(name: string, shownRepository: string, tagOrDigest: string, signal?: AbortSignal): Promise<ImageInspection> {
    const shown = DIGEST.test(tagOrDigest) ? `${shownRepository}@${tagOrDigest}` : `${shownRepository}:${tagOrDigest}`;
    const token = await this.pullToken(name, shownRepository, signal);
    const { digest, mediaType } = await this.headManifest(name, token, tagOrDigest, shown, shownRepository, signal);
    const cached = this.platforms.get(digest);
    if (cached) return { digest, platforms: cached, mediaType };
    const platforms = await this.readPlatforms(name, digest, mediaType, token, shown, shownRepository, signal);
    if (platforms !== null) this.platforms.set(digest, platforms);
    return { digest, platforms: platforms ?? [], mediaType };
  }

  /** `HEAD` of a manifest: its digest and kind, refusing an old schema 1 image. */
  protected async headManifest(name: string, token: string, tagOrDigest: string, shown: string, shownRepository: string,
    signal?: AbortSignal): Promise<ManifestHead> {
    // A digest is sent as it is, like the other requests by digest (measured: ghcr.io and quay.io take both forms).
    const reference = DIGEST.test(tagOrDigest) ? tagOrDigest : encodeURIComponent(tagOrDigest);
    const head = await this.send(`${this.profile.registryBase}/v2/${name}/manifests/${reference}`, {
      method: 'HEAD', headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    }, signal);
    await head.body?.cancel().catch(() => {});
    this.refuse(head, shown, shownRepository);
    const digest = head.headers.get('docker-content-digest')?.trim() ?? '';
    const mediaType = head.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    if (!DIGEST.test(digest)) {
      throw new ImageLookupError(`${this.profile.label} did not say which digest ${shown} has. Try again.`, 'unavailable');
    }
    if (!INDEX_MEDIA_TYPES.has(mediaType) && !IMAGE_MEDIA_TYPES.has(mediaType)) {
      throw new ImageLookupError(`${shown} uses an old image format (${mediaType || 'unknown'}) that Cloud Run cannot run. `
        + 'Choose a newer tag of this image.', 'unsupported_manifest');
    }
    return { digest, mediaType };
  }

  /**
   * The digests Cloud Run may report for a revision of `digest`: the digest itself and, for an image
   * index, the digest of each linux/amd64 image in it (cloudRunDigestsOf). A digest never changes what it
   * names, so the answer is kept and the registry is asked once per digest.
   */
  protected async cloudRunDigestsOfImage(name: string, shownRepository: string, digest: string, signal?: AbortSignal): Promise<string[]> {
    const key = `cloud-run:${name}@${digest}`;
    const cached = this.platforms.get(key);
    if (cached) return cached;
    const shown = `${shownRepository}@${digest}`;
    const token = await this.pullToken(name, shownRepository, signal);
    const manifest = await this.send(`${this.profile.registryBase}/v2/${name}/manifests/${digest}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    }, signal);
    this.refuse(manifest, shown, shownRepository);
    const digests = cloudRunDigestsOf(digest, await this.readJson(manifest, `the manifest of ${shown}`));
    this.platforms.set(key, digests);
    return digests;
  }

  protected async pullToken(name: string, shownRepository: string, signal?: AbortSignal): Promise<string> {
    const response = await this.send(this.profile.tokenUrl(name), { headers: { Accept: 'application/json' } }, signal);
    if (response.status === 429) this.refuse(response, name, null);
    if (this.profile.tokenRefusesPrivate && (response.status === 401 || response.status === 403)) this.refuse(response, shownRepository, shownRepository);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ImageLookupError(`${this.profile.label}'s sign-in service answered HTTP ${response.status}. Try again in a minute.`, 'unavailable');
    }
    const body = await this.readJson(response, `an anonymous ${this.profile.label} pull token`);
    const token = (body as { token?: unknown; access_token?: unknown }).token ?? (body as { access_token?: unknown }).access_token;
    if (typeof token !== 'string' || !token) throw new ImageLookupError(`${this.profile.label} did not give an anonymous pull token. Try again.`, 'unavailable');
    return token;
  }

  /** Null when the platforms could not be read (they are then not known, and not kept). */
  private async readPlatforms(name: string, digest: string, mediaType: string, token: string, shown: string,
    shownRepository: string, signal?: AbortSignal): Promise<string[] | null> {
    const manifest = await this.send(`${this.profile.registryBase}/v2/${name}/manifests/${digest}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    }, signal);
    this.refuse(manifest, shown, shownRepository);
    const body = await this.readJson(manifest, `the manifest of ${shown}`);
    if (INDEX_MEDIA_TYPES.has(mediaType)) {
      const platforms = indexPlatforms(body);
      if (!platforms) throw new ImageLookupError(`${this.profile.label} answered the image list of ${shown} in an unexpected form. Try again.`, 'unavailable');
      return platforms;
    }
    const config = configDigestOf(body);
    if (!config) return null;
    try {
      // A registry answers a blob with a redirect to its download service, which is followed by hand (`send`).
      const blob = await this.send(`${this.profile.registryBase}/v2/${name}/blobs/${config}`, {
        headers: { Authorization: `Bearer ${token}` },
      }, signal, MAX_REDIRECTS);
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

  /**
   * Throws the plain refusal for a failed answer; returns for a success. `shownRepository` names the
   * repository in the private refusal (null: `shown` itself).
   */
  protected refuse(response: Response, shown: string, shownRepository: string | null): void {
    if (response.ok) return;
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new ImageLookupError(this.profile.rateLimitedMessage, 'rate_limited');
    if (response.status === 404) throw new ImageLookupError(this.profile.notFoundMessage(shown), 'not_found');
    if (response.status === 401 || response.status === 403) {
      throw new ImageLookupError(this.profile.privateMessage(shownRepository ?? shown), 'private');
    }
    throw new ImageLookupError(`${this.profile.label} answered HTTP ${response.status} for ${shown}. Try again in a minute.`, 'unavailable');
  }

  protected async readJson(response: Response, what: string): Promise<unknown> {
    let text: string;
    try {
      text = await readBodyText(response, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) throw new ImageLookupError(`${this.profile.label} sent more than Soldeck reads for ${what}.`, 'unavailable');
      throw new ImageLookupError(`${this.profile.label} stopped answering while sending ${what}. Try again.`, 'timeout');
    }
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object') return value;
    } catch { /* answered below */ }
    throw new ImageLookupError(`${this.profile.label} answered ${what} with something that is not JSON. A proxy may have answered instead. Try again.`, 'unavailable');
  }

  /**
   * Sends one request to a checked public `https:` address (public-address.ts), within the time limit.
   * Redirects are refused unless `redirects` allows some: each is then followed by hand to a checked
   * address, at most that many hops, and with no `Authorization` header (no credential on a redirect).
   */
  protected async send(url: string, init: RequestInit, signal?: AbortSignal, redirects = 0): Promise<Response> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let target = new URL(url);
    let request: RequestInit = init;
    for (let hop = 0; ; hop += 1) {
      const refused = await refusedAddress(target, this.lookupHost);
      signal?.throwIfAborted();
      if (refused) {
        throw new ImageLookupError(`Soldeck did not send a request to ${target.host || target.protocol} for ${this.profile.label}, because ${refused}.`,
          'unavailable');
      }
      let response: Response;
      try {
        response = await this.fetchImpl(target.href, {
          cache: 'no-store', ...request, redirect: redirects > 0 ? 'manual' : 'error', signal: combined,
        });
      } catch {
        signal?.throwIfAborted();
        if (timeout.aborted) {
          throw new ImageLookupError(`${this.profile.label} did not answer in time. Check the internet connection of this computer and try again.`, 'timeout');
        }
        throw new ImageLookupError(`Soldeck could not reach ${this.profile.label}. Check the internet connection of this computer and try again.`, 'unavailable');
      }
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
      if (redirects <= 0 || !location) return response;
      await response.body?.cancel().catch(() => {});
      if (hop >= redirects) {
        throw new ImageLookupError(`${this.profile.label} sent Soldeck through more than ${redirects} redirects. Try again.`, 'unavailable');
      }
      try {
        target = new URL(location, target);
      } catch {
        throw new ImageLookupError(`${this.profile.label} answered with a redirect Soldeck cannot read. Try again.`, 'unavailable');
      }
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      headers.delete('cookie');
      request = { ...request, headers };
    }
  }
}

export class BodyTooLarge extends Error {}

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
