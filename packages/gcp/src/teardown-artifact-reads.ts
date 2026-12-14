// What the teardown cleanup reads and waits for: Artifact Registry tags, versions and delete operations,
// and the plain messages for what it could not clean up.
import { isUnusedImageTag, type TeardownImageArtifact } from '@soldeck/core';
import { GcpApiError } from './gcp-api-error';
import type { GcpUserTokenProvider } from './gcp-token-provider';
import type { TeardownArtifactCleanupOptions } from './teardown-artifact-cleanup';

export const ARTIFACT_REGISTRY_API = 'https://artifactregistry.googleapis.com/v1';
export const STORAGE_API = 'https://storage.googleapis.com/storage/v1';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 60;
const MAX_TAG_LIST_PAGES = 50;
export const MAX_STATE_LIST_PAGES = 100;
export const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
export const GENERATION_PATTERN = /^[1-9]\d*$/;
const OPERATION_NAME_PATTERN = /^projects\/([^/]+)\/locations\/([^/]+)\/operations\/([\w-]+)$/;

export type TeardownCleanupTokenProvider = Pick<GcpUserTokenProvider, 'requestJson'>;

export interface ArtifactRegistryTag {
  name?: string;
  version?: string;
}

interface ArtifactRegistryTagList {
  tags?: ArtifactRegistryTag[];
  nextPageToken?: string;
}

interface ArtifactRegistryVersionList {
  versions?: Array<{ name?: string }>;
  nextPageToken?: string;
}

export interface ArtifactRegistryOperation {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string };
}

export interface StorageObjectList {
  items?: Array<{ name?: string; generation?: string }>;
  nextPageToken?: string;
}

export interface VersionCandidate {
  projectId: string;
  region: string;
  repository: string;
  packageName: string;
  digest: string;
  resourceType: 'service' | 'job';
  blockedByTagError: boolean;
}

export interface PackageCandidate {
  projectId: string;
  region: string;
  repository: string;
  packageName: string;
  resourceType: 'service' | 'job';
  skip: boolean;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Request aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildPackagePath(
  target: Pick<TeardownImageArtifact, 'projectId' | 'region' | 'repository' | 'packageName'>,
): string {
  return (
    `projects/${encodeURIComponent(target.projectId)}` +
    `/locations/${encodeURIComponent(target.region)}` +
    `/repositories/${encodeURIComponent(target.repository)}` +
    `/packages/${encodeURIComponent(target.packageName)}`
  );
}

export function extractVersionDigest(
  versionName: string | undefined,
  expected: Pick<TeardownImageArtifact, 'region' | 'repository' | 'packageName'>,
): string | null {
  if (!versionName) return null;
  const parts = versionName.split('/');
  if (parts.length !== 10) return null;
  if (
    parts[0] !== 'projects' ||
    !parts[1] ||
    parts[2] !== 'locations' ||
    parts[3] !== expected.region ||
    parts[4] !== 'repositories' ||
    parts[5] !== expected.repository ||
    parts[6] !== 'packages' ||
    (parts[7] !== expected.packageName && parts[7] !== encodeURIComponent(expected.packageName)) ||
    parts[8] !== 'versions'
  ) {
    return null;
  }
  return DIGEST_PATTERN.test(parts[9]) ? parts[9] : null;
}

function shortTagName(fullName: string | undefined): string | null {
  if (!fullName) return null;
  const idx = fullName.lastIndexOf('/tags/');
  if (idx === -1) return null;
  const tag = fullName.slice(idx + '/tags/'.length);
  return tag || null;
}

export function formatCleanupError(
  action: string,
  error: unknown,
  permission: string,
  projectId: string,
): string {
  const detail = error instanceof Error && error.message ? error.message : 'Unexpected API error.';
  if (error instanceof GcpApiError && error.status === 403) {
    return `${action}: ${detail} This needs ${permission} in ${projectId}.`;
  }
  return `${action}: ${detail}`;
}

export function formatStateCleanupError(
  action: string,
  error: unknown,
  permission: string,
  stateBucket: string,
): string {
  const detail = error instanceof Error && error.message ? error.message : 'Unexpected API error.';
  if (error instanceof GcpApiError && error.status === 403) {
    return `${action}: ${detail} This needs ${permission} on the bucket "${stateBucket}".`;
  }
  return `${action}: ${detail}`;
}

export function isNotFound(error: unknown): boolean {
  return error instanceof GcpApiError && error.status === 404;
}

export async function listRemainingTagsForVersion(
  tokenProvider: Pick<GcpUserTokenProvider, 'requestJson'>,
  candidate: VersionCandidate,
  packagePath: string,
  signal?: AbortSignal,
): Promise<{ missing: true } | { missing: false; tags: string[] }> {
  const versionResourceName =
    `projects/${candidate.projectId}/locations/${candidate.region}` +
    `/repositories/${candidate.repository}/packages/${candidate.packageName}/versions/${candidate.digest}`;
  const filter = `version="${versionResourceName}"`;
  const found: string[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_TAG_LIST_PAGES; page += 1) {
    signal?.throwIfAborted();
    const url = new URL(`${ARTIFACT_REGISTRY_API}/${packagePath}/tags`);
    url.searchParams.set('filter', filter);
    url.searchParams.set('pageSize', '20');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    let response: ArtifactRegistryTagList;
    try {
      response = await tokenProvider.requestJson<ArtifactRegistryTagList>(
        candidate.projectId,
        url.toString(),
        signal ? { signal } : {},
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) return { missing: true };
      throw error;
    }

    for (const tag of response.tags ?? []) {
      if (extractVersionDigest(tag.version, candidate) === candidate.digest) {
        const name = shortTagName(tag.name);
        if (name) found.push(name);
      }
    }
    // Soldeck's own "unused" mark (image cleanup) does not keep an image: look further for other tags.
    if (found.some(tag => !isUnusedImageTag(tag)) || !response.nextPageToken) {
      return { missing: false, tags: found };
    }
    pageToken = response.nextPageToken;
  }

  return { missing: false, tags: found };
}

export async function checkPackageVersionsEmpty(
  tokenProvider: Pick<GcpUserTokenProvider, 'requestJson'>,
  pkg: PackageCandidate,
  packagePath: string,
  signal?: AbortSignal,
): Promise<'missing' | 'empty' | 'non_empty'> {
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_TAG_LIST_PAGES; page += 1) {
    signal?.throwIfAborted();
    const url = new URL(`${ARTIFACT_REGISTRY_API}/${packagePath}/versions`);
    url.searchParams.set('pageSize', '1');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    let response: ArtifactRegistryVersionList;
    try {
      response = await tokenProvider.requestJson<ArtifactRegistryVersionList>(
        pkg.projectId,
        url.toString(),
        signal ? { signal } : {},
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) return 'missing';
      throw error;
    }

    if ((response.versions?.length ?? 0) > 0) {
      return 'non_empty';
    }
    if (!response.nextPageToken) {
      return 'empty';
    }
    pageToken = response.nextPageToken;
  }
  return 'non_empty';
}

export async function checkPackageTagsEmpty(
  tokenProvider: Pick<GcpUserTokenProvider, 'requestJson'>,
  pkg: PackageCandidate,
  packagePath: string,
  signal?: AbortSignal,
): Promise<'missing' | 'empty' | 'non_empty'> {
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_TAG_LIST_PAGES; page += 1) {
    signal?.throwIfAborted();
    const url = new URL(`${ARTIFACT_REGISTRY_API}/${packagePath}/tags`);
    url.searchParams.set('pageSize', '1');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    let response: ArtifactRegistryTagList;
    try {
      response = await tokenProvider.requestJson<ArtifactRegistryTagList>(
        pkg.projectId,
        url.toString(),
        signal ? { signal } : {},
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) return 'missing';
      throw error;
    }

    if ((response.tags?.length ?? 0) > 0) {
      return 'non_empty';
    }
    if (!response.nextPageToken) {
      return 'empty';
    }
    pageToken = response.nextPageToken;
  }
  return 'non_empty';
}

export async function waitForDeleteOperation(
  tokenProvider: Pick<GcpUserTokenProvider, 'requestJson'>,
  target: { projectId: string; region: string },
  initial: ArtifactRegistryOperation,
  options: TeardownArtifactCleanupOptions,
  meta: { permission: 'artifactregistry.versions.delete' | 'artifactregistry.packages.delete'; resourceLabel: string },
  signal?: AbortSignal,
): Promise<{ status: 'removed' } | { status: 'failed'; reason: string }> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollAttempts = options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  let op = initial;

  for (let attempt = 0; op.name && op.done !== true && !op.error && attempt < maxPollAttempts; attempt += 1) {
    signal?.throwIfAborted();
    const match = OPERATION_NAME_PATTERN.exec(op.name);
    if (!match || match[2] !== target.region) {
      return { status: 'failed', reason: 'Artifact Registry returned an invalid delete operation reference.' };
    }
    await abortableSleep(pollIntervalMs, signal);
    op = await tokenProvider.requestJson<ArtifactRegistryOperation>(
      target.projectId,
      `${ARTIFACT_REGISTRY_API}/${op.name}`,
      signal ? { signal } : {},
    );
  }

  if (op.error) {
    // gRPC code 5 = NOT_FOUND
    if (op.error.code === 5) return { status: 'removed' };
    const message = op.error.message || `Artifact Registry operation failed (code ${op.error.code ?? 'unknown'}).`;
    if (op.error.code === 7) {
      return {
        status: 'failed',
        reason: `${message} Your Google account may not have ${meta.permission} in ${target.projectId}.`,
      };
    }
    return { status: 'failed', reason: message };
  }

  if (op.name && op.done !== true) {
    return { status: 'failed', reason: `Timed out waiting for Artifact Registry ${meta.resourceLabel} deletion to finish.` };
  }

  return { status: 'removed' };
}
