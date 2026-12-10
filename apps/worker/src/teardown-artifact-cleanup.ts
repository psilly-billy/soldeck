import {
  buildTeardownStateObjectsTarget,
  formatArtifactRegistryDigestRef,
  formatArtifactRegistryPackageRef,
  formatArtifactRegistryTagRef,
  isUnusedImageTag,
  parseArtifactRegistryDigestRef,
  runtimeIamLedgerObjectKey,
  type CloudAuditItem,
  type TeardownArtifactCleanupContext,
  type TeardownArtifactCleanupResult,
  type TeardownImageArtifact,
} from '@soldeck/core';
import { GcpApiError, type GcpUserTokenProvider } from './gcp-ops-adapter';

const ARTIFACT_REGISTRY_API = 'https://artifactregistry.googleapis.com/v1';
const STORAGE_API = 'https://storage.googleapis.com/storage/v1';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 60;
const MAX_TAG_LIST_PAGES = 50;
const MAX_STATE_LIST_PAGES = 100;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const GENERATION_PATTERN = /^[1-9]\d*$/;
const OPERATION_NAME_PATTERN = /^projects\/([^/]+)\/locations\/([^/]+)\/operations\/([\w-]+)$/;

export interface TeardownArtifactCleanupOptions {
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  stateBucket?: string;
}

export type TeardownCleanupTokenProvider = Pick<GcpUserTokenProvider, 'requestJson'>;

interface ArtifactRegistryTag {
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

interface ArtifactRegistryOperation {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string };
}

interface StorageObjectList {
  items?: Array<{ name?: string; generation?: string }>;
  nextPageToken?: string;
}

interface VersionCandidate {
  projectId: string;
  region: string;
  repository: string;
  packageName: string;
  digest: string;
  resourceType: 'service' | 'job';
  blockedByTagError: boolean;
}

interface PackageCandidate {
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

function buildPackagePath(
  target: Pick<TeardownImageArtifact, 'projectId' | 'region' | 'repository' | 'packageName'>,
): string {
  return (
    `projects/${encodeURIComponent(target.projectId)}` +
    `/locations/${encodeURIComponent(target.region)}` +
    `/repositories/${encodeURIComponent(target.repository)}` +
    `/packages/${encodeURIComponent(target.packageName)}`
  );
}

function extractVersionDigest(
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

function formatCleanupError(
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

function formatStateCleanupError(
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

function isNotFound(error: unknown): boolean {
  return error instanceof GcpApiError && error.status === 404;
}

async function listRemainingTagsForVersion(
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

async function checkPackageVersionsEmpty(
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

async function checkPackageTagsEmpty(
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

async function waitForDeleteOperation(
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

/**
 * Deletes only the exact Artifact Registry tags/versions/empty packages, GCS staged source archives,
 * and per-environment tfstate bucket objects belonging to the torn-down Environment.
 */
export async function cleanupGcpEnvironmentArtifacts(
  tokenProvider: TeardownCleanupTokenProvider,
  context: Readonly<TeardownArtifactCleanupContext>,
  options: TeardownArtifactCleanupOptions = {},
): Promise<TeardownArtifactCleanupResult> {
  const { signal } = context;
  signal?.throwIfAborted();

  const stateBucket = options.stateBucket?.trim() || undefined;
  const hasStateCleanup = Boolean(
    stateBucket &&
    context.stateObjects &&
    (context.stateObjects.exactObjects.length > 0 || context.stateObjects.prefixes.length > 0),
  );

  if (context.images.length === 0 && context.sourceArchives.length === 0 && !hasStateCleanup) {
    return { removedCount: 0, leftoverItems: [] };
  }

  const referencedDigests = new Set(context.referencedImageDigests);
  const referencedPackages = new Set<string>();
  for (const digestRef of context.referencedImageDigests) {
    const parsed = parseArtifactRegistryDigestRef(digestRef);
    if (parsed) {
      referencedPackages.add(formatArtifactRegistryPackageRef(parsed));
    }
  }

  const leftoverItems: CloudAuditItem[] = [];
  const candidates = new Map<string, VersionCandidate>();
  const packages = new Map<string, PackageCandidate>();
  let removedCount = 0;

  for (const image of context.images) {
    const packageRef = formatArtifactRegistryPackageRef(image);
    if (!packages.has(packageRef)) {
      packages.set(packageRef, {
        projectId: image.projectId,
        region: image.region,
        repository: image.repository,
        packageName: image.packageName,
        resourceType: image.resourceType,
        skip: referencedPackages.has(packageRef),
      });
    }
  }

  const markPackageSkipped = (
    target: Pick<TeardownImageArtifact, 'projectId' | 'region' | 'repository' | 'packageName'>,
  ) => {
    const pkg = packages.get(formatArtifactRegistryPackageRef(target));
    if (pkg) pkg.skip = true;
  };

  const recordCandidate = (image: TeardownImageArtifact, digest: string, blockedByTagError: boolean) => {
    const digestRef = formatArtifactRegistryDigestRef({ ...image, digest });
    const existing = candidates.get(digestRef);
    if (existing) {
      existing.blockedByTagError = existing.blockedByTagError || blockedByTagError;
      return;
    }
    candidates.set(digestRef, {
      projectId: image.projectId,
      region: image.region,
      repository: image.repository,
      packageName: image.packageName,
      digest,
      resourceType: image.resourceType,
      blockedByTagError,
    });
  };

  // Pass 1: Resolve and delete every deployment tag belonging to this Environment.
  for (const image of context.images) {
    signal?.throwIfAborted();
    const packagePath = buildPackagePath(image);
    const tagUrl = `${ARTIFACT_REGISTRY_API}/${packagePath}/tags/${encodeURIComponent(image.tag)}`;
    const tagRef = formatArtifactRegistryTagRef(image);

    let resolvedDigest: string | null = null;
    let tagExists = false;

    try {
      const tag = await tokenProvider.requestJson<ArtifactRegistryTag>(
        image.projectId,
        tagUrl,
        signal ? { signal } : {},
      );
      tagExists = true;
      resolvedDigest = extractVersionDigest(tag.version, image);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) {
        removedCount += 1;
        if (image.digest && DIGEST_PATTERN.test(image.digest)) {
          recordCandidate(image, image.digest, false);
        }
        continue;
      }
      if (image.digest && DIGEST_PATTERN.test(image.digest)) {
        recordCandidate(image, image.digest, true);
      }
      markPackageSkipped(image);
      leftoverItems.push({
        resourceType: image.resourceType,
        artifactKind: 'image',
        nativeName: tagRef,
        region: image.region,
        ownership: 'managed',
        billable: true,
        driftOrOrphan: true,
        environmentId: context.environmentId,
        notes: formatCleanupError(
          'Could not inspect Artifact Registry image tag during teardown',
          error,
          'artifactregistry.tags.get',
          image.projectId,
        ),
      });
      continue;
    }

    if (tagExists) {
      let tagDeleted = false;
      try {
        await tokenProvider.requestJson<Record<string, unknown>>(
          image.projectId,
          tagUrl,
          { method: 'DELETE', ...(signal ? { signal } : {}) },
        );
        tagDeleted = true;
        removedCount += 1;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (isNotFound(error)) {
          tagDeleted = true;
          removedCount += 1;
        } else {
          markPackageSkipped(image);
          leftoverItems.push({
            resourceType: image.resourceType,
            artifactKind: 'image',
            nativeName: tagRef,
            region: image.region,
            ownership: 'managed',
            billable: true,
            driftOrOrphan: true,
            environmentId: context.environmentId,
            notes: formatCleanupError(
              'Could not delete Artifact Registry image tag during teardown',
              error,
              'artifactregistry.tags.delete',
              image.projectId,
            ),
          });
        }
      }

      if (resolvedDigest) {
        recordCandidate(image, resolvedDigest, !tagDeleted);
      }
      if (image.digest && DIGEST_PATTERN.test(image.digest) && image.digest !== resolvedDigest) {
        recordCandidate(image, image.digest, !tagDeleted);
      }
    }
  }

  // Pass 2: Evaluate each unique digest after all Environment tags have been removed.
  for (const [digestRef, candidate] of candidates) {
    signal?.throwIfAborted();
    if (candidate.blockedByTagError) {
      markPackageSkipped(candidate);
      continue;
    }

    if (referencedDigests.has(digestRef)) {
      markPackageSkipped(candidate);
      leftoverItems.push({
        resourceType: candidate.resourceType,
        artifactKind: 'image',
        nativeName: digestRef,
        region: candidate.region,
        ownership: 'managed',
        billable: false,
        driftOrOrphan: false,
        environmentId: context.environmentId,
        notes: 'Kept: Artifact Registry image digest is still referenced by another Environment deployment.',
      });
      continue;
    }

    const packagePath = buildPackagePath(candidate);

    let tagCheck: { missing: true } | { missing: false; tags: string[] };
    try {
      tagCheck = await listRemainingTagsForVersion(tokenProvider, candidate, packagePath, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      markPackageSkipped(candidate);
      leftoverItems.push({
        resourceType: candidate.resourceType,
        artifactKind: 'image',
        nativeName: digestRef,
        region: candidate.region,
        ownership: 'managed',
        billable: true,
        driftOrOrphan: true,
        environmentId: context.environmentId,
        notes: formatCleanupError(
          'Could not check remaining Artifact Registry tags before deleting image version',
          error,
          'artifactregistry.tags.list',
          candidate.projectId,
        ),
      });
      continue;
    }

    if (tagCheck.missing) {
      removedCount += 1;
      continue;
    }

    const otherTags = tagCheck.tags.filter(tag => !isUnusedImageTag(tag));
    if (otherTags.length > 0) {
      markPackageSkipped(candidate);
      const preview = otherTags.slice(0, 5).join(', ') + (otherTags.length > 5 ? ', ...' : '');
      leftoverItems.push({
        resourceType: candidate.resourceType,
        artifactKind: 'image',
        nativeName: digestRef,
        region: candidate.region,
        ownership: 'managed',
        billable: false,
        driftOrOrphan: false,
        environmentId: context.environmentId,
        notes: `Kept: Artifact Registry image digest still has other tag(s): ${preview}.`,
      });
      continue;
    }

    // Only Soldeck's unused mark is left: it goes first, because a tagged version is not deleted.
    let markRemoved = true;
    for (const mark of tagCheck.tags) {
      try {
        await tokenProvider.requestJson<Record<string, unknown>>(candidate.projectId,
          `${ARTIFACT_REGISTRY_API}/${packagePath}/tags/${encodeURIComponent(mark)}`, { method: 'DELETE', ...(signal ? { signal } : {}) });
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (isNotFound(error)) continue;
        markRemoved = false;
        markPackageSkipped(candidate);
        leftoverItems.push({
          resourceType: candidate.resourceType,
          artifactKind: 'image',
          nativeName: digestRef,
          region: candidate.region,
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: context.environmentId,
          notes: formatCleanupError('Could not remove the image cleanup mark before deleting the image version during teardown',
            error, 'artifactregistry.tags.delete', candidate.projectId),
        });
        break;
      }
    }
    if (!markRemoved) continue;

    const versionUrl = `${ARTIFACT_REGISTRY_API}/${packagePath}/versions/${encodeURIComponent(candidate.digest)}`;
    try {
      const operation = await tokenProvider.requestJson<ArtifactRegistryOperation>(
        candidate.projectId,
        versionUrl,
        { method: 'DELETE', ...(signal ? { signal } : {}) },
      );
      const outcome = await waitForDeleteOperation(
        tokenProvider,
        candidate,
        operation,
        options,
        { permission: 'artifactregistry.versions.delete', resourceLabel: 'image version' },
        signal,
      );
      if (outcome.status === 'removed') {
        removedCount += 1;
      } else {
        markPackageSkipped(candidate);
        leftoverItems.push({
          resourceType: candidate.resourceType,
          artifactKind: 'image',
          nativeName: digestRef,
          region: candidate.region,
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: context.environmentId,
          notes: `Could not delete Artifact Registry image version during teardown: ${outcome.reason}`,
        });
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) {
        removedCount += 1;
      } else {
        markPackageSkipped(candidate);
        leftoverItems.push({
          resourceType: candidate.resourceType,
          artifactKind: 'image',
          nativeName: digestRef,
          region: candidate.region,
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: context.environmentId,
          notes: formatCleanupError(
            'Could not delete Artifact Registry image version during teardown',
            error,
            'artifactregistry.versions.delete',
            candidate.projectId,
          ),
        });
      }
    }
  }

  // Pass 2b: Delete each distinct Artifact Registry package from context.images only when completely empty.
  for (const [packageRef, pkg] of packages) {
    signal?.throwIfAborted();
    if (pkg.skip) {
      continue;
    }

    const packagePath = buildPackagePath(pkg);

    let versionsState: 'missing' | 'empty' | 'non_empty';
    try {
      versionsState = await checkPackageVersionsEmpty(tokenProvider, pkg, packagePath, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      leftoverItems.push({
        resourceType: pkg.resourceType,
        artifactKind: 'image_package',
        nativeName: packageRef,
        region: pkg.region,
        ownership: 'managed',
        billable: true,
        driftOrOrphan: true,
        environmentId: context.environmentId,
        notes: formatCleanupError(
          'Could not inspect Artifact Registry package versions during teardown',
          error,
          'artifactregistry.versions.list',
          pkg.projectId,
        ),
      });
      continue;
    }

    if (versionsState === 'missing') {
      removedCount += 1;
      continue;
    }

    if (versionsState === 'non_empty') {
      leftoverItems.push({
        resourceType: pkg.resourceType,
        artifactKind: 'image_package',
        nativeName: packageRef,
        region: pkg.region,
        ownership: 'managed',
        billable: false,
        driftOrOrphan: false,
        environmentId: context.environmentId,
        notes: 'Kept: Artifact Registry package still has other versions.',
      });
      continue;
    }

    let tagsState: 'missing' | 'empty' | 'non_empty';
    try {
      tagsState = await checkPackageTagsEmpty(tokenProvider, pkg, packagePath, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      leftoverItems.push({
        resourceType: pkg.resourceType,
        artifactKind: 'image_package',
        nativeName: packageRef,
        region: pkg.region,
        ownership: 'managed',
        billable: true,
        driftOrOrphan: true,
        environmentId: context.environmentId,
        notes: formatCleanupError(
          'Could not inspect Artifact Registry package tags during teardown',
          error,
          'artifactregistry.tags.list',
          pkg.projectId,
        ),
      });
      continue;
    }

    if (tagsState === 'missing') {
      removedCount += 1;
      continue;
    }

    if (tagsState === 'non_empty') {
      leftoverItems.push({
        resourceType: pkg.resourceType,
        artifactKind: 'image_package',
        nativeName: packageRef,
        region: pkg.region,
        ownership: 'managed',
        billable: false,
        driftOrOrphan: false,
        environmentId: context.environmentId,
        notes: 'Kept: Artifact Registry package still has other tags.',
      });
      continue;
    }

    const packageUrl = `${ARTIFACT_REGISTRY_API}/${packagePath}`;
    try {
      const operation = await tokenProvider.requestJson<ArtifactRegistryOperation>(
        pkg.projectId,
        packageUrl,
        { method: 'DELETE', ...(signal ? { signal } : {}) },
      );
      const outcome = await waitForDeleteOperation(
        tokenProvider,
        pkg,
        operation,
        options,
        { permission: 'artifactregistry.packages.delete', resourceLabel: 'package' },
        signal,
      );
      if (outcome.status === 'removed') {
        removedCount += 1;
      } else {
        leftoverItems.push({
          resourceType: pkg.resourceType,
          artifactKind: 'image_package',
          nativeName: packageRef,
          region: pkg.region,
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: context.environmentId,
          notes: `Could not delete Artifact Registry package during teardown: ${outcome.reason}`,
        });
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) {
        removedCount += 1;
      } else {
        leftoverItems.push({
          resourceType: pkg.resourceType,
          artifactKind: 'image_package',
          nativeName: packageRef,
          region: pkg.region,
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: context.environmentId,
          notes: formatCleanupError(
            'Could not delete Artifact Registry package during teardown',
            error,
            'artifactregistry.packages.delete',
            pkg.projectId,
          ),
        });
      }
    }
  }

  // Pass 3: Delete each exact staged GitHub App source archive object (and generation when recorded).
  for (const archive of context.sourceArchives) {
    signal?.throwIfAborted();
    const url = new URL(
      `${STORAGE_API}/b/${encodeURIComponent(archive.bucket)}/o/${encodeURIComponent(archive.object)}`,
    );
    if (archive.generation) {
      url.searchParams.set('generation', archive.generation);
    }
    const artifactName = archive.generation
      ? `gs://${archive.bucket}/${archive.object}#${archive.generation}`
      : `gs://${archive.bucket}/${archive.object}`;

    try {
      await tokenProvider.requestJson<Record<string, unknown>>(
        context.projectId,
        url.toString(),
        { method: 'DELETE', ...(signal ? { signal } : {}) },
      );
      removedCount += 1;
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (isNotFound(error)) {
        removedCount += 1;
      } else {
        leftoverItems.push({
          resourceType: 'bucket',
          artifactKind: 'source_archive',
          nativeName: artifactName,
          region: context.region,
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: context.environmentId,
          notes: formatCleanupError(
            'Could not delete staged GitHub source archive during teardown',
            error,
            'storage.objects.delete',
            context.projectId,
          ),
        });
      }
    }
  }

  // Pass 4: Delete this Environment's OpenTofu state, lock, IAM ledger, and saved plan objects from the state bucket.
  // The bucket keeps object versions, so every generation is listed and deleted by name + generation.
  if (hasStateCleanup && stateBucket && context.stateObjects) {
    const requestStateJson = <T>(url: string, init?: RequestInit) => tokenProvider.requestJson<T>(context.projectId, url, init);

    const scope = {
      organizationId: context.organizationId,
      environmentId: context.environmentId,
      projectId: context.projectId,
    };
    // Everything this Environment may own in the bucket, including the records of services added from Google Cloud.
    const expectedState = buildTeardownStateObjectsTarget(scope, { adoptedServices: true });
    const ledgerKey = runtimeIamLedgerObjectKey(scope);
    const allowedExact = new Set(expectedState.exactObjects);
    const allowedPrefixes = new Set(expectedState.prefixes);
    const encodedBucket = encodeURIComponent(stateBucket);

    // Refuse the whole pass before any delete if a requested path is not this Environment's.
    for (const objectName of context.stateObjects.exactObjects) {
      if (!allowedExact.has(objectName)) {
        throw new Error(`Refused to delete unexpected tfstate object outside Environment scope: ${objectName}`);
      }
    }
    for (const prefix of context.stateObjects.prefixes) {
      if (!prefix.endsWith('/') || !allowedPrefixes.has(prefix)) {
        throw new Error(`Refused to list unexpected tfstate prefix outside Environment scope: ${prefix}`);
      }
    }

    const stateLeftover = (nativeName: string, notes: string, kept = false): CloudAuditItem => ({
      resourceType: 'bucket',
      artifactKind: 'state_object',
      nativeName,
      region: context.region,
      ownership: 'managed',
      billable: !kept,
      driftOrOrphan: true,
      environmentId: context.environmentId,
      notes,
    });

    /** Lists every generation under `listPrefix`, deleting those whose name passes `belongs`. */
    const purgeGenerations = async (listPrefix: string, belongs: (name: string) => boolean) => {
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_STATE_LIST_PAGES; page += 1) {
        signal?.throwIfAborted();
        const listUrl = new URL(`${STORAGE_API}/b/${encodedBucket}/o`);
        listUrl.searchParams.set('prefix', listPrefix);
        listUrl.searchParams.set('versions', 'true');
        listUrl.searchParams.set('fields', 'items(name,generation),nextPageToken');
        if (pageToken) {
          listUrl.searchParams.set('pageToken', pageToken);
        }

        let listed: StorageObjectList;
        try {
          listed = await requestStateJson<StorageObjectList>(listUrl.toString(), signal ? { signal } : {});
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
          if (isNotFound(error)) return;
          leftoverItems.push(stateLeftover(
            `gs://${stateBucket}/${listPrefix}`,
            formatStateCleanupError(
              'Could not list OpenTofu plan/state objects during teardown',
              error,
              'storage.objects.list',
              stateBucket,
            ),
          ));
          return;
        }

        for (const item of listed.items ?? []) {
          signal?.throwIfAborted();
          if (!item.name || !belongs(item.name)) continue;
          const validGen = item.generation && GENERATION_PATTERN.test(item.generation) ? item.generation : undefined;
          const deleteUrl = new URL(`${STORAGE_API}/b/${encodedBucket}/o/${encodeURIComponent(item.name)}`);
          if (validGen) {
            deleteUrl.searchParams.set('generation', validGen);
          }
          try {
            await requestStateJson<Record<string, unknown>>(deleteUrl.toString(), {
              method: 'DELETE',
              ...(signal ? { signal } : {}),
            });
            removedCount += 1;
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
            if (isNotFound(error)) {
              removedCount += 1;
            } else {
              leftoverItems.push(stateLeftover(
                validGen ? `gs://${stateBucket}/${item.name}#${validGen}` : `gs://${stateBucket}/${item.name}`,
                formatStateCleanupError(
                  'Could not delete OpenTofu plan/state object during teardown',
                  error,
                  'storage.objects.delete',
                  stateBucket,
                ),
              ));
            }
          }
        }

        if (!listed.nextPageToken) return;
        pageToken = listed.nextPageToken;
      }
      leftoverItems.push(stateLeftover(
        `gs://${stateBucket}/${listPrefix}`,
        'Could not finish listing OpenTofu plan/state objects during teardown: pagination limit reached.',
      ));
    };

    for (const objectName of context.stateObjects.exactObjects) {
      signal?.throwIfAborted();
      if (objectName === ledgerKey) {
        // The ledger tracks IAM bindings Soldeck granted. Keep it unless the destroy emptied it.
        let ledger: { bindings?: unknown } | null = null;
        let unreadable: unknown = null;
        try {
          ledger = await requestStateJson<{ bindings?: unknown }>(
            `${STORAGE_API}/b/${encodedBucket}/o/${encodeURIComponent(objectName)}?alt=media`,
            signal ? { signal } : {},
          );
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
          if (!isNotFound(error)) unreadable = error;
        }
        if (unreadable) {
          leftoverItems.push(stateLeftover(
            `gs://${stateBucket}/${objectName}`,
            formatStateCleanupError(
              'Kept: could not read the runtime IAM ledger before deleting it',
              unreadable,
              'storage.objects.get',
              stateBucket,
            ),
            true,
          ));
          continue;
        }
        if (ledger && (!Array.isArray(ledger.bindings) || ledger.bindings.length > 0)) {
          const count = Array.isArray(ledger.bindings) ? ledger.bindings.length : 'unknown';
          leftoverItems.push(stateLeftover(
            `gs://${stateBucket}/${objectName}`,
            `Kept: the runtime IAM ledger still tracks IAM bindings (${count}). Review them in Google Cloud IAM before removing it.`,
            true,
          ));
          continue;
        }
      }
      await purgeGenerations(objectName, name => name === objectName);
    }

    for (const prefix of context.stateObjects.prefixes) {
      signal?.throwIfAborted();
      await purgeGenerations(prefix, name => name.startsWith(prefix));
    }
  }

  return { removedCount, leftoverItems };
}
