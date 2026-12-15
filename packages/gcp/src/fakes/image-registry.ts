/**
 * A fake of the registries the image resolver reads, at the HTTP level, so the real adapters
 * (image-resolver.ts, docker-hub-registry.ts) run against it unchanged. For the fake cloud
 * (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS
 * (eslint.config.mjs) may import it.
 *
 * Every answer is modelled on what the real services answered when measured by hand:
 * - Docker Hub token: `GET auth.docker.io/token?service=registry.docker.io&scope=repository:<name>:pull`
 *   → 200 `{ token, access_token, expires_in: 300, issued_at }`, also for a repository that does
 *   not exist or is private.
 * - Docker Hub manifest: `HEAD registry-1.docker.io/v2/<name>/manifests/<tag>` → 200 with
 *   `Content-Type` (`application/vnd.oci.image.index.v1+json` for nginx:1.27,
 *   `application/vnd.docker.distribution.manifest.list.v2+json`, `...manifest.v2+json` for a single
 *   image, `...manifest.v1+prettyjws` for an old schema 1 image) and `Docker-Content-Digest`;
 *   404 `MANIFEST_UNKNOWN` for a tag that does not exist; 401 with
 *   `www-authenticate: ... error="insufficient_scope"` for a private repository and for one that does
 *   not exist (Docker Hub does not tell them apart); 429 `TOOMANYREQUESTS` over the pull limit.
 * - The index body (`GET .../manifests/<digest>`): `manifests[]` with `platform { os, architecture,
 *   variant? }`, each image followed by its attestation (`unknown/unknown`).
 * - A single image's settings: `GET .../blobs/<config digest>` → 307 to the registry's download service
 *   (Docker Hub: a CDN host; ghcr.io: `https://pkg-containers.githubusercontent.com/...`, as measured),
 *   then the settings JSON with `os` and `architecture`. The download service takes a signed address
 *   and no `Authorization` header (the fake refuses one with 400, as a signed storage address does).
 * - Docker Hub tags: `GET hub.docker.com/v2/repositories/<ns>/<name>/tags?page_size=100&ordering=last_updated`
 *   → `{ count, next, previous, results: [{ name, digest, last_updated, media_type, images, ... }] }`,
 *   404 `{"message":"object not found","errinfo":{}}` for an unknown repository.
 * - Artifact Registry (`us-docker.pkg.dev/cloudrun/container/hello`, read as a signed-in account):
 *   `GET .../packages/<image>/tags/<tag>` → `{ name, version: ".../versions/sha256:..." }`, 404
 *   `{ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }` for an
 *   unknown tag or image; `GET .../versions/<digest>?view=FULL` → `{ name, createTime, updateTime,
 *   relatedTags, metadata: { mediaType, imageSizeBytes, buildTime } }`; `GET .../versions?view=FULL&
 *   orderBy=update_time desc` → `{ versions, nextPageToken }`, newest first; the registry API
 *   (`<location>-docker.pkg.dev/v2/...`) answers manifests and settings with the user's access token.
 * - ghcr.io and quay.io: as measured by hand and described at the top of public-registries.ts (token
 *   services, 403 `DENIED` from ghcr.io's token service for a private or missing repository, 401
 *   `UNAUTHORIZED` from quay.io's manifest, ghcr.io's tag list oldest first with signature tags and a
 *   `Link` header, quay.io's tag API with `manifest_digest`, `start_ts` and `last_modified`). The
 *   measured images: `ghcr.io/stefanprodan/podinfo:6.7.1` (an OCI index of linux/amd64, linux/arm/v7,
 *   linux/arm64), `ghcr.io/github/super-linter:slim-v5` (a single Docker image) and
 *   `quay.io/prometheus/node-exporter:v1.8.2` (a Docker manifest list of five platforms).
 * - Artifact Registry repositories (`GET .../repositories/<id>`): 404 `NOT_FOUND` as measured for one
 *   that does not exist; a remote repository and the creation's long-running operation as the REST
 *   reference describes them (`POST .../repositories?repositoryId=` answers an operation
 *   `projects/<p>/locations/<r>/operations/<id>`, done when read again, its `response` the repository).
 */
import { createHash } from 'node:crypto';
import { RegistryImageResolver } from '../image-resolver';

export interface FakeImage {
  digest: string;
  mediaType: string;
  /** The platforms of an index, or the one platform of a single image (`os/architecture[/variant]`). */
  platforms: string[];
  updatedAt: string;
}

export interface FakeRepository {
  /** Docker Hub: answered 401 like a private repository. Artifact Registry: answered 403. */
  private?: boolean;
  tags: Record<string, FakeImage>;
}

export type FakeFailure = number | 'timeout' | 'network';

export const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
export const DOCKER_LIST = 'application/vnd.docker.distribution.manifest.list.v2+json';
export const DOCKER_IMAGE = 'application/vnd.docker.distribution.manifest.v2+json';
export const SCHEMA1 = 'application/vnd.docker.distribution.manifest.v1+prettyjws';

/** A digest made from a text, for images the fake invents. */
export function fakeDigest(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});
const RATE_HEADERS = { 'ratelimit-limit': '100;w=3600', 'ratelimit-remaining': '99;w=3600', 'docker-distribution-api-version': 'registry/2.0' };
const NOT_FOUND_GOOGLE = { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } };

function platformObject(platform: string) {
  const [os, architecture, variant] = platform.split('/');
  return { os, architecture, ...(variant ? { variant } : {}) };
}

/** The body of a manifest, as the registries answer it. */
function manifestBody(image: FakeImage) {
  if (image.mediaType === OCI_INDEX || image.mediaType === DOCKER_LIST) {
    const child = image.mediaType === OCI_INDEX ? 'application/vnd.oci.image.manifest.v1+json' : DOCKER_IMAGE;
    return {
      schemaVersion: 2, mediaType: image.mediaType,
      manifests: image.platforms.flatMap(platform => [
        { mediaType: child, digest: fakeDigest(`${image.digest}/${platform}`), size: 2290, platform: platformObject(platform) },
        ...(image.mediaType === OCI_INDEX ? [{
          mediaType: child, digest: fakeDigest(`${image.digest}/${platform}/attestation`), size: 841,
          annotations: { 'vnd.docker.reference.digest': fakeDigest(`${image.digest}/${platform}`), 'vnd.docker.reference.type': 'attestation-manifest' },
          platform: { architecture: 'unknown', os: 'unknown' },
        }] : []),
      ]),
    };
  }
  return {
    schemaVersion: 2, mediaType: image.mediaType,
    config: { mediaType: 'application/vnd.docker.container.image.v1+json', size: 2351, digest: fakeDigest(`${image.digest}/config`) },
    layers: [{ mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip', size: 1234, digest: fakeDigest(`${image.digest}/layer`) }],
  };
}

export class FakeImageRegistry {
  /** Keyed `namespace/name`. */
  readonly dockerHub = new Map<string, FakeRepository>();
  /** Keyed `<location>-docker.pkg.dev/<project>/<repository>/<image>`. */
  readonly artifactRegistry = new Map<string, FakeRepository>();
  /** Keyed `owner/name` (ghcr.io) and `org/name` (quay.io). */
  readonly ghcr = new Map<string, FakeRepository>();
  readonly quay = new Map<string, FakeRepository>();
  /** Artifact Registry repositories, keyed `<project>/<location>/<id>`: what `GET .../repositories/<id>` answers. */
  readonly repositories = new Map<string, Record<string, unknown>>();
  /** Bodies of every repository creation asked (`POST .../repositories?repositoryId=`), in order. */
  readonly createdRepositories: { key: string; body: Record<string, unknown> }[] = [];
  private readonly operations = new Map<string, string>();
  /** Every request the fake answered, in order (`HEAD https://...`). */
  readonly requests: string[] = [];
  /**
   * When set, a repository creation is accepted (an operation) but the operation ends with this error and
   * nothing is created, as a `google.longrunning.Operation` with `done: true` and a `google.rpc.Status`
   * `error` (`{ code: 9, message: 'Precondition check failed.' }` for a refusal that is final).
   */
  creationError: { code: number; message: string } | null = null;
  /** The first rule whose text is part of a URL answers instead (an HTTP status, a timeout or a lost connection). */
  readonly failures: { match: string; answer: FakeFailure }[] = [];

  /** `anyImage`: an image the fake does not know is answered as a public linux/amd64 image (the fake cloud). */
  constructor(private readonly options: { anyImage?: boolean } = {}) {}

  /** Adds the images measured by hand (see the top of this file). */
  withMeasuredImages(): this {
    this.dockerHub.set('library/nginx', { tags: {
      '1.27': { digest: 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d', mediaType: OCI_INDEX,
        platforms: ['linux/amd64', 'linux/arm/v5', 'linux/arm/v7', 'linux/arm64/v8', 'linux/386', 'linux/mips64le', 'linux/ppc64le', 'linux/s390x'],
        updatedAt: '2025-06-11T02:51:15.256329Z' },
    } });
    this.dockerHub.set('n8nio/n8n', { tags: {
      latest: { digest: 'sha256:c2539249dee5873adad75a8e4ffb9fbe58e1de9a1ddb92991e50e7fd405c47a0', mediaType: OCI_INDEX,
        platforms: ['linux/amd64', 'linux/arm64'], updatedAt: '2026-12-15T09:04:15.8022Z' },
    } });
    this.dockerHub.set('arm64v8/nginx', { tags: {
      latest: { digest: 'sha256:c67387184b917a589073a02b1867ed5396d4248a415f3c60cf3e6c26fd3d836f', mediaType: OCI_INDEX,
        platforms: ['linux/arm64/v8'], updatedAt: '2026-12-10T00:00:00Z' },
    } });
    this.dockerHub.set('containous/whoami', { tags: {
      latest: { digest: 'sha256:7d6a3c8f91470a23ef380320609ee6e69ac68d20bc804f3a1c6065fb56cfa34e', mediaType: DOCKER_LIST,
        platforms: ['linux/amd64', 'linux/arm64'], updatedAt: '2020-01-01T00:00:00Z' },
    } });
    this.dockerHub.set('jwilder/whoami', { tags: {
      latest: { digest: 'sha256:c621c699e1becc851a27716df9773fa9a3f6bccb331e6702330057a688fd1d5a', mediaType: DOCKER_IMAGE,
        platforms: ['linux/amd64'], updatedAt: '2018-01-01T00:00:00Z' },
    } });
    this.dockerHub.set('tutum/hello-world', { tags: {
      latest: { digest: 'sha256:0d57def8055178aafb4c7669cbc25ec17f0acdab97cc587f30150802da8f8d85', mediaType: SCHEMA1,
        platforms: ['linux/amd64'], updatedAt: '2016-01-01T00:00:00Z' },
    } });
    this.ghcr.set('stefanprodan/podinfo', { tags: {
      '6.7.1': { digest: 'sha256:862ca45e61b32392f7941a1bdfdbe5ff8b6899070135f1bdca1c287d0057fc94', mediaType: OCI_INDEX,
        platforms: ['linux/amd64', 'linux/arm/v7', 'linux/arm64'], updatedAt: '2024-11-01T00:00:00Z' },
    } });
    this.ghcr.set('github/super-linter', { tags: {
      'slim-v5': { digest: 'sha256:25586f44c22b01c465fe00f939fd4d9c5222c71f647dee5f9d07413690067d3e', mediaType: DOCKER_IMAGE,
        platforms: ['linux/amd64'], updatedAt: '2023-06-01T00:00:00Z' },
    } });
    this.quay.set('prometheus/node-exporter', { tags: {
      'v1.8.2': { digest: 'sha256:4032c6d5bfd752342c3e631c2f1de93ba6b86c41db6b167b9a35372c139e7706', mediaType: DOCKER_LIST,
        platforms: ['linux/amd64', 'linux/arm64/v8', 'linux/arm/v7', 'linux/ppc64le', 'linux/s390x'], updatedAt: '2024-07-14T11:59:43.000Z' },
    } });
    this.artifactRegistry.set('us-docker.pkg.dev/cloudrun/container/hello', { tags: {
      latest: { digest: 'sha256:44bfcbb0d45a7e7354093bf16c66c8c3bc955151b5c7c6f52e1c19f008c4c8f6', mediaType: DOCKER_IMAGE,
        platforms: ['linux/amd64'], updatedAt: '2026-12-14T17:25:04.970351Z' },
    } });
    return this;
  }

  /** The resolver the real code uses, over this fake (`fetch`), with a fixed access token for Artifact Registry. */
  resolver(): RegistryImageResolver {
    return new RegistryImageResolver({ fetchImpl: this.fetch, accessToken: 'fake-access-token', account: 'fake@example.com',
      readRetry: { delaysMs: [] } });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    this.requests.push(`${method} ${url}`);
    const failure = this.failures.find(rule => url.includes(rule.match))?.answer;
    if (failure === 'timeout') {
      // As a real timeout: the request's own signal ends it.
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (failure === 'network') throw new TypeError('fetch failed');
    if (typeof failure === 'number') {
      if (url.includes('googleapis.com') || url.includes('-docker.pkg.dev')) {
        return json(failure, { error: { code: failure, message: `HTTP ${failure}`, status: failure === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE' } });
      }
      return json(failure, failure === 429
        ? { errors: [{ code: 'TOOMANYREQUESTS', message: 'You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit' }] }
        : { errors: [{ code: 'UNKNOWN', message: `HTTP ${failure}` }] });
    }
    const parsed = new URL(url);
    if (parsed.host === 'auth.docker.io') return this.token();
    if (parsed.host === 'registry-1.docker.io') return this.dockerRegistry(parsed, method);
    if (parsed.host === 'hub.docker.com') return this.hubTags(parsed);
    if (parsed.host === 'ghcr.io') return this.ghcrRegistry(parsed, method, init);
    if (parsed.host === 'production.cloudfront.docker.com' || parsed.host === 'pkg-containers.githubusercontent.com') {
      return this.downloadService(parsed, init);
    }
    if (parsed.host === 'quay.io') return this.quayRegistry(parsed, method, init);
    if (parsed.host === 'artifactregistry.googleapis.com' && /\/repositories(?:\/[^/]+)?$|\/operations\/[^/]+$/.test(parsed.pathname)) {
      return this.repositoryApi(parsed, method, init);
    }
    if (parsed.host === 'artifactregistry.googleapis.com') return this.artifactRegistryApi(parsed);
    if (parsed.host.endsWith('-docker.pkg.dev')) return this.artifactRegistryV2(parsed);
    return json(404, { error: 'unknown host in the fake registry' });
  };

  private hubRepository(name: string): FakeRepository | undefined {
    return this.dockerHub.get(name) ?? (this.options.anyImage && !/private/.test(name) ? { tags: {} } : undefined);
  }

  private image(repository: FakeRepository, key: string, tag: string): FakeImage | undefined {
    if (repository.tags[tag]) return repository.tags[tag];
    if (/^sha256:/.test(tag)) return Object.values(repository.tags).find(image => image.digest === tag) ?? this.invented(key, tag);
    return this.invented(key, tag);
  }

  /** An image the fake cloud makes up for an unknown reference (never for the tag `missing`). */
  private invented(key: string, tag: string): FakeImage | undefined {
    if (!this.options.anyImage || tag === 'missing') return undefined;
    const digest = /^sha256:[a-f0-9]{64}$/.test(tag) ? tag : fakeDigest(`${key}:${tag}`);
    return { digest, mediaType: OCI_INDEX, platforms: ['linux/amd64', 'linux/arm64'], updatedAt: '2026-01-01T00:00:00Z' };
  }

  private token() {
    return json(200, { token: 'anonymous-pull-token', access_token: 'anonymous-pull-token', expires_in: 300, issued_at: new Date().toISOString() });
  }

  private dockerRegistry(url: URL, method: string) {
    const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(decodeURIComponent(url.pathname));
    if (!match) return json(404, { errors: [{ code: 'NAME_UNKNOWN' }] });
    const [, name, kind, ref] = match;
    const repository = this.hubRepository(name);
    if (!repository || repository.private) {
      return json(401, { errors: [{ code: 'UNAUTHORIZED', message: 'authentication required',
        detail: [{ Type: 'repository', Class: '', Name: name, Action: 'pull' }] }] },
      { 'www-authenticate': `Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:${name}:pull",error="insufficient_scope"` });
    }
    if (kind === 'blobs') {
      const image = Object.values(repository.tags).find(candidate => fakeDigest(`${candidate.digest}/config`) === ref);
      if (!image) return json(404, { errors: [{ code: 'BLOB_UNKNOWN', message: 'blob unknown to registry' }] });
      return new Response(null, { status: 307, headers: { location: `https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/${ref.slice(7, 9)}/${ref.slice(7)}/data` } });
    }
    const image = this.image(repository, name, ref);
    if (!image) {
      return json(404, { errors: [{ code: 'MANIFEST_UNKNOWN', message: 'manifest unknown', detail: `unknown manifest name=${name} revision=${ref}` }] }, RATE_HEADERS);
    }
    const headers = { 'content-type': image.mediaType, 'docker-content-digest': image.digest, etag: `"${image.digest}"`, ...RATE_HEADERS };
    if (method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(JSON.stringify(manifestBody(image)), { status: 200, headers });
  }

  private hubTags(url: URL) {
    const match = /^\/v2\/repositories\/([^/]+)\/([^/]+)\/tags\/?$/.exec(url.pathname);
    const repository = match ? this.hubRepository(`${match[1]}/${match[2]}`) : undefined;
    if (!match || !repository || repository.private) return json(404, { message: 'object not found', errinfo: {} });
    const results = Object.entries(repository.tags).map(([name, image], index) => ({
      creator: 1, id: index + 1, images: image.platforms.map(platform => ({ ...platformObject(platform), digest: fakeDigest(`${image.digest}/${platform}`),
        features: '', os_features: '', os_version: null, size: 1000, status: 'active' })),
      last_updated: image.updatedAt, last_updater: 1, last_updater_username: 'someone', name, repository: 1, full_size: 1000, v2: true,
      tag_status: 'active', tag_last_pulled: image.updatedAt, tag_last_pushed: image.updatedAt, media_type: image.mediaType,
      content_type: 'image', digest: image.mediaType === SCHEMA1 ? null : image.digest,
    })).sort((a, b) => Date.parse(b.last_updated) - Date.parse(a.last_updated));
    return json(200, { count: results.length, next: null, previous: null, results }, { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '179' });
  }

  /** Soldeck's remote repository as Google would answer it once created (for tests that start with one). */
  withPullThroughRepository(projectId: string, location: string, id: 'soldeck-ghcr' | 'soldeck-quay'): this {
    const uri = id === 'soldeck-ghcr' ? 'https://ghcr.io' : 'https://quay.io';
    this.repositories.set(`${projectId}/${location}/${id}`, remoteRepository(projectId, location, id, {
      format: 'DOCKER', mode: 'REMOTE_REPOSITORY', remoteRepositoryConfig: { dockerRepository: { customRepository: { uri } } },
    }));
    return this;
  }

  private publicRepository(map: Map<string, FakeRepository>, name: string): FakeRepository | undefined {
    return map.get(name) ?? (this.options.anyImage && !/private/.test(name) ? { tags: {} } : undefined);
  }

  /** A settings file from a registry's download service, by the signed address its redirect gave. */
  private downloadService(url: URL, init?: RequestInit) {
    if (new Headers(init?.headers).has('authorization')) {
      return new Response('<Error><Code>InvalidArgument</Code><Message>Only one auth mechanism allowed</Message></Error>', { status: 400 });
    }
    const hex = /([a-f0-9]{64})(?:\/data)?$/.exec(url.pathname)?.[1];
    const image = [...this.dockerHub.values(), ...this.ghcr.values()].flatMap(repository => Object.values(repository.tags))
      .find(candidate => fakeDigest(`${candidate.digest}/config`) === `sha256:${hex}`);
    if (!image) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    return json(200, { ...platformObject(image.platforms[0]), config: {}, rootfs: { type: 'layers', diff_ids: [] } }, { 'content-type': 'application/octet-stream' });
  }

  /** The manifest and blob answers ghcr.io and quay.io give, once access is allowed. */
  private ociManifest(repository: FakeRepository, name: string, kind: string, ref: string, method: string, host = 'quay.io') {
    if (kind === 'blobs') {
      const image = Object.values(repository.tags).find(candidate => fakeDigest(`${candidate.digest}/config`) === ref);
      if (!image) return json(404, { errors: [{ code: 'BLOB_UNKNOWN', message: 'blob unknown to registry' }] });
      if (host === 'ghcr.io') {
        return new Response(null, { status: 307, headers: { location: `https://pkg-containers.githubusercontent.com/ghcr1/blobs/${ref}?se=2026-12-15T10%3A00%3A00Z&sig=fake` } });
      }
      return json(200, { ...platformObject(image.platforms[0]), config: {}, rootfs: { type: 'layers', diff_ids: [] } }, { 'content-type': 'application/octet-stream' });
    }
    const image = this.image(repository, name, ref);
    if (!image) return json(404, { errors: [{ code: 'MANIFEST_UNKNOWN', message: 'manifest unknown' }] });
    const headers = { 'content-type': image.mediaType, 'docker-content-digest': image.digest, 'docker-distribution-api-version': 'registry/2.0' };
    if (method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(JSON.stringify(manifestBody(image)), { status: 200, headers });
  }

  private ghcrRegistry(url: URL, method: string, init?: RequestInit) {
    if (url.pathname === '/token') {
      const name = /^repository:(.+):pull$/.exec(url.searchParams.get('scope') ?? '')?.[1] ?? '';
      const repository = this.publicRepository(this.ghcr, name);
      if (!repository || repository.private) return json(403, { errors: [{ code: 'DENIED', message: 'requested access to the resource is denied' }] });
      return json(200, { token: `ghcr-anonymous-${name}` });
    }
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const tags = /^\/v2\/(.+)\/tags\/list$/.exec(url.pathname);
    const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(decodeURIComponent(url.pathname));
    const name = tags?.[1] ?? match?.[1] ?? '';
    if (auth !== `Bearer ghcr-anonymous-${name}`) {
      return json(401, { errors: [{ code: 'UNAUTHORIZED', message: 'authentication required' }] },
        { 'www-authenticate': `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:${name}:pull"` });
    }
    const repository = this.publicRepository(this.ghcr, name);
    if (!repository) return json(404, { errors: [{ code: 'NAME_UNKNOWN', message: 'repository name not known to registry' }] });
    if (tags) {
      // Oldest first, with the signature tags signing tools add, in pages with a `Link` header (as measured).
      const all = Object.entries(repository.tags).sort(([, a], [, b]) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
        .flatMap(([tag, image]) => [tag, `${image.digest.replace(':', '-')}.sig`]);
      const n = Number(url.searchParams.get('n') ?? 100);
      const last = url.searchParams.get('last');
      const start = last ? all.indexOf(last) + 1 : 0;
      const page = all.slice(start, start + n);
      const more = start + n < all.length;
      return json(200, { name, tags: page }, more ? { link: `</v2/${name}/tags/list?last=${encodeURIComponent(page.at(-1)!)}&n=${n}>; rel="next"` } : {});
    }
    if (!match) return json(404, { errors: [{ code: 'NAME_UNKNOWN' }] });
    return this.ociManifest(repository, name, match[2], match[3], method, 'ghcr.io');
  }

  private quayRegistry(url: URL, method: string, _init?: RequestInit) {
    if (url.pathname === '/v2/auth') return json(200, { token: 'quay-anonymous-token' });
    const unauthorized = () => json(401, { errors: [{ code: 'UNAUTHORIZED', detail: {}, message: 'access to the requested resource is not authorized' }] });
    const api = /^\/api\/v1\/repository\/([^/]+\/[^/]+)\/tag\/?$/.exec(url.pathname);
    if (api) {
      const repository = this.publicRepository(this.quay, api[1]);
      if (!repository || repository.private) {
        return json(401, { detail: 'Requires authentication', error_message: 'Requires authentication', error_type: 'invalid_token', title: 'invalid_token',
          type: 'https://quay.io/api/v1/error/invalid_token', status: 401 });
      }
      const listed = Object.entries(repository.tags).map(([name, image]) => ({
        name, reversion: false, start_ts: Math.floor(Date.parse(image.updatedAt) / 1000), manifest_digest: image.digest,
        is_manifest_list: image.mediaType === DOCKER_LIST || image.mediaType === OCI_INDEX, size: null,
        last_modified: new Date(image.updatedAt).toUTCString().replace('GMT', '-0000'),
      })).sort((a, b) => b.start_ts - a.start_ts);
      return json(200, { tags: listed, page: 1, has_additional: false });
    }
    const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(decodeURIComponent(url.pathname));
    if (!match) return json(404, { errors: [{ code: 'NAME_UNKNOWN' }] });
    const repository = this.publicRepository(this.quay, match[1]);
    if (!repository || repository.private) return unauthorized();
    return this.ociManifest(repository, match[1], match[2], match[3], method);
  }

  private repositoryApi(url: URL, method: string, init?: RequestInit) {
    const operation = /^\/v1\/(projects\/[^/]+\/locations\/[^/]+\/operations\/[^/]+)$/.exec(url.pathname);
    if (operation) {
      const key = this.operations.get(operation[1]);
      if (key?.startsWith('error:')) return json(200, { name: operation[1], done: true, error: JSON.parse(key.slice(6)) });
      return key ? json(200, { name: operation[1], done: true, response: this.repositories.get(key) }) : json(404, NOT_FOUND_GOOGLE);
    }
    const match = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/repositories(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) return json(404, NOT_FOUND_GOOGLE);
    const [, project, location, id] = match;
    if (method === 'POST' && !id) {
      const repositoryId = url.searchParams.get('repositoryId') ?? '';
      const key = `${decodeURIComponent(project)}/${location}/${repositoryId}`;
      if (this.repositories.has(key)) return json(409, { error: { code: 409, message: 'the repository already exists', status: 'ALREADY_EXISTS' } });
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (this.creationError) {
        const name = `projects/${decodeURIComponent(project)}/locations/${location}/operations/${fakeDigest(`${key}/failed`).slice(7, 43)}`;
        this.operations.set(name, `error:${JSON.stringify(this.creationError)}`);
        return json(200, { name, metadata: { '@type': 'type.googleapis.com/google.devtools.artifactregistry.v1.OperationMetadata' } });
      }
      this.createdRepositories.push({ key, body });
      this.repositories.set(key, remoteRepository(decodeURIComponent(project), location, repositoryId, body));
      const name = `projects/${decodeURIComponent(project)}/locations/${location}/operations/${fakeDigest(key).slice(7, 43)}`;
      this.operations.set(name, key);
      return json(200, { name, metadata: { '@type': 'type.googleapis.com/google.devtools.artifactregistry.v1.OperationMetadata' } });
    }
    const found = id ? this.repositories.get(`${decodeURIComponent(project)}/${location}/${id}`) : undefined;
    return found ? json(200, found) : json(404, NOT_FOUND_GOOGLE);
  }

  /**
   * A remote repository answers with its upstream's images (Artifact Registry's documented behaviour
   * of remote repositories: the first pull fetches from upstream, later ones come from the cache). Only
   * once the repository exists; before that the path is unknown like any other.
   */
  private mirrored(project: string, location: string, repo: string, packagePath: string): FakeRepository | undefined {
    if (repo !== 'soldeck-ghcr' && repo !== 'soldeck-quay') return undefined;
    if (!this.repositories.has(`${project}/${location}/${repo}`)) return undefined;
    const name = packagePath.split('/').map(decodeURIComponent).join('/');
    return (repo === 'soldeck-ghcr' ? this.ghcr : this.quay).get(name);
  }

  private arRepository(key: string): FakeRepository | undefined {
    return this.artifactRegistry.get(key) ?? (this.options.anyImage && !/private/.test(key) ? { tags: {} } : undefined);
  }

  private artifactRegistryApi(url: URL) {
    const match = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/repositories\/([^/]+)\/packages\/([^/]+)\/(tags|versions)(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) return json(404, NOT_FOUND_GOOGLE);
    const [, project, location, repo, packageEncoded, kind, itemEncoded] = match;
    const packageName = decodeURIComponent(packageEncoded);
    const key = `${location}-docker.pkg.dev/${decodeURIComponent(project)}/${repo}/${packageName}`;
    const repository = this.arRepository(key);
    if (repository?.private) {
      return json(403, { error: { code: 403, message: `Permission 'artifactregistry.tags.get' denied on resource (or it may not exist).`, status: 'PERMISSION_DENIED' } });
    }
    if (!repository) return json(404, NOT_FOUND_GOOGLE);
    const base = `projects/${decodeURIComponent(project)}/locations/${location}/repositories/${repo}/packages/${packageEncoded}`;
    const version = (image: FakeImage) => ({
      name: `${base}/versions/${image.digest}`, createTime: image.updatedAt, updateTime: image.updatedAt,
      relatedTags: Object.entries(repository.tags).filter(([, other]) => other.digest === image.digest)
        .map(([tag]) => ({ name: `${base}/tags/${tag}`, version: `${base}/versions/${image.digest}` })),
      metadata: { name: `projects/${decodeURIComponent(project)}/locations/${location}/repositories/${repo}/dockerImages/${packageEncoded}@${image.digest}`,
        imageSizeBytes: '5590885', mediaType: image.mediaType, buildTime: image.updatedAt },
    });
    const item = itemEncoded ? decodeURIComponent(itemEncoded) : undefined;
    if (kind === 'tags') {
      const image = item ? this.image(repository, key, item) : undefined;
      if (!image || /^sha256:/.test(item ?? '')) return json(404, NOT_FOUND_GOOGLE);
      return json(200, { name: `${base}/tags/${item}`, version: `${base}/versions/${image.digest}` });
    }
    if (item) {
      const image = Object.values(repository.tags).find(candidate => candidate.digest === item) ?? this.invented(key, item);
      return image ? json(200, version(image)) : json(404, NOT_FOUND_GOOGLE);
    }
    const unique = [...new Map(Object.values(repository.tags).map(image => [image.digest, image])).values()]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return json(200, unique.length ? { versions: unique.map(version) } : {});
  }

  private artifactRegistryV2(url: URL) {
    const match = /^\/v2\/([^/]+)\/([^/]+)\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
    if (!match) return json(404, { errors: [{ code: 'NAME_UNKNOWN' }] });
    const [, project, repo, packagePath, kind, ref] = match;
    const location = url.host.replace(/-docker\.pkg\.dev$/, '');
    const key = `${location}-docker.pkg.dev/${decodeURIComponent(project)}/${repo}/${packagePath.split('/').map(decodeURIComponent).join('/')}`;
    const repository = this.mirrored(decodeURIComponent(project), location, repo, packagePath) ?? this.arRepository(key);
    if (!repository) return json(404, { errors: [{ code: 'NAME_UNKNOWN', message: 'Repository not found.' }] });
    if (repository.private) return json(403, { errors: [{ code: 'DENIED', message: 'Permission denied.' }] });
    if (kind === 'blobs') {
      const image = Object.values(repository.tags).find(candidate => fakeDigest(`${candidate.digest}/config`) === ref);
      return image ? json(200, { ...platformObject(image.platforms[0]), config: {} }) : json(404, { errors: [{ code: 'BLOB_UNKNOWN' }] });
    }
    const image = Object.values(repository.tags).find(candidate => candidate.digest === ref) ?? this.invented(key, ref);
    if (!image) return json(404, { errors: [{ code: 'MANIFEST_UNKNOWN' }] });
    return new Response(JSON.stringify(manifestBody(image)), { status: 200,
      headers: { 'content-type': image.mediaType, 'docker-content-digest': image.digest } });
  }
}

/** A repository as `GET .../repositories/<id>` answers it: what was asked, with the fields Google adds. */
/**
 * A repository as Google reads it back after creation (measured on a real remote repository created with
 * Soldeck's body): `cleanupPolicyDryRun: false` is left out, and the scanning setting comes back with its
 * state (`enablementState`, `enablementStateReason`).
 */
function remoteRepository(projectId: string, location: string, id: string, body: Record<string, unknown>): Record<string, unknown> {
  const { cleanupPolicyDryRun: _dryRun, vulnerabilityScanningConfig, ...stored } = body;
  const disabled = (vulnerabilityScanningConfig as { enablementConfig?: string } | undefined)?.enablementConfig === 'DISABLED';
  return {
    name: `projects/${projectId}/locations/${location}/repositories/${id}`, ...stored,
    vulnerabilityScanningConfig: disabled
      ? { enablementConfig: 'DISABLED', enablementState: 'SCANNING_DISABLED', enablementStateReason: 'API containerscanning.googleapis.com is not enabled.' }
      : { enablementState: 'SCANNING_DISABLED', enablementStateReason: 'API containerscanning.googleapis.com is not enabled.' },
    registryUri: `${location}-docker.pkg.dev/${projectId}/${id}`,
    createTime: '2026-12-15T10:00:00.000000Z', updateTime: '2026-12-15T10:00:00.000000Z', sizeBytes: '0',
  };
}

/** The fake cloud's resolver: every public-looking image resolves, the measured ones as measured. */
export function fakeCloudImageResolver(): RegistryImageResolver {
  return new FakeImageRegistry({ anyImage: true }).withMeasuredImages().resolver();
}
