import { isUuid, type ProtectionTier } from './applications';
import type { OverridableWarning } from './overrides';
import type { SystemResource } from './system-resources';

export type BucketOrigin = 'managed' | 'external';

export interface BucketIdentity {
  projectId: string;
  projectNumber: string;
  bucketName: string;
  timeCreated: string;
}

export interface BucketObjectSummary {
  hasObjects: boolean | null;
  hasNoncurrentVersions: boolean | null;
  sampledObjectCount: number;
  sampledBytes: string;
  truncated: boolean;
  status: 'complete' | 'sampled' | 'unavailable';
  errorCode: string | null;
}

export interface BucketTarget {
  projectId: string;
  bucketName: string;
}

export interface BucketObservation {
  identity: BucketIdentity;
  observedAt: string;
  metageneration: string;
  location: string;
  locationType: string | null;
  storageClass: string | null;
  uniformBucketLevelAccess: { enabled: boolean; lockedTime: string | null } | null;
  publicAccessPrevention: string | null;
  versioning: { enabled: boolean };
  softDeletePolicy: { retentionDurationSeconds: string; effectiveTime: string | null } | null;
  retentionPolicy: { retentionPeriod: string; effectiveTime: string | null; isLocked: boolean } | null;
  autoclass: { enabled: boolean; toggleTime: string | null; terminalStorageClass: string | null; terminalStorageClassUpdateTime: string | null } | null;
  lifecycle: { ruleCount: number; rules: Array<{ action: Record<string, unknown>; condition: Record<string, unknown>; summary: string }> };
  labels: Record<string, string>;
  timeCreated: string;
  updated: string | null;
  objects: BucketObjectSummary;
}

/**
 * How long Cloud Storage keeps a deleted bucket and its deleted files restorable (soft delete), in
 * seconds; 0 when soft delete is off. Google answers a policy of 0 seconds for "off", and older
 * buckets may have no policy at all.
 */
export function softDeleteRetentionSeconds(policy: BucketObservation['softDeletePolicy']): number {
  const seconds = Number(policy?.retentionDurationSeconds ?? 0);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

export interface BucketEnvironment {
  id: string;
  name: string;
  protectionTier: ProtectionTier;
}

export interface BucketDetail {
  origin: BucketOrigin;
  resourceId: string;
  bucketName: string;
  lastKnownStatus: string;
  provisioned: boolean;
  disconnected: boolean;
  target: { id: string; projectId: string; displayName: string };
  environment: (BucketEnvironment & { applicationName: string }) | null;
  protectedEnvironments: Array<{ id: string; name: string }>;
  /** Set when the bucket is one of Soldeck's own (state, GitHub source): deleting it asks for confirmation. */
  system?: SystemResource | null;
  capability: {
    /** False only for a hard blocker (disconnected project, another change running, wrong origin). */
    canDelete: boolean;
    reason: string | null;
    code: string | null;
    /** What deleting will ask the user to confirm ("Are you sure?"), known before the request. */
    warnings: OverridableWarning[];
    mode: 'opentofu' | 'external_operation';
    requiresExternalWriteConfirmation: boolean;
  };
  consoleUrls: ReturnType<typeof bucketConsoleUrls>;
}

export interface ManagedBucketDeleteRequest {
  bucketNameConfirmation: string;
}

export interface ExternalBucketDeleteRequest extends ManagedBucketDeleteRequest {
  requestId: string;
  expectedIdentity: BucketIdentity;
  expectedMetageneration: string;
  externalWriteConfirmed: true;
  emptyBeforeDelete: boolean;
  protectedEnvironmentConfirmations: Array<{ environmentId: string; confirmationText: string }>;
}

export interface BucketDeleteProgress {
  phase: 'validating' | 'emptying' | 'deleting_bucket' | 'verifying';
  deletedGenerationCount: number;
  deletedBytes: string;
  partialDeletion: boolean;
  errorCode: string | null;
}

export interface BucketObjectVersion {
  name: string;
  generation: string;
  metageneration: string;
  size: string;
  timeDeleted: string | null;
  temporaryHold: boolean;
  eventBasedHold: boolean;
  retentionExpirationTime: string | null;
}

export interface BucketsPort {
  readBucket(target: BucketTarget, signal?: AbortSignal): Promise<Omit<BucketObservation, 'observedAt' | 'objects'>>;
  /**
   * Whether the project itself holds a bucket of this name, asked as a list of the project's own
   * buckets. Bucket names are shared by all of Google Cloud, so a name can be taken by a bucket of
   * another project, which `readBucket` cannot tell from one of this project it may not read.
   */
  projectHasBucket(target: BucketTarget, signal?: AbortSignal): Promise<boolean>;
  /** Every object version (noncurrent included), optionally under one name `prefix`. */
  listObjectVersions(target: BucketTarget, options: { maxResults: number; pageToken?: string; prefix?: string; signal?: AbortSignal }): Promise<{ items: BucketObjectVersion[]; nextPageToken: string | null }>;
  deleteObjectVersion(target: BucketTarget, object: BucketObjectVersion, signal?: AbortSignal): Promise<void>;
  deleteBucket(target: BucketTarget, expectedMetageneration: string, signal?: AbortSignal): Promise<void>;
}

export interface BucketErrorResponse {
  error: string;
  code: string;
  correlationId?: string;
}

export class BucketError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
    this.name = 'BucketError';
  }
}

export function bucketConsoleUrls(projectId: string, bucketName: string) {
  const name = encodeURIComponent(bucketName);
  const query = new URLSearchParams({ project: projectId });
  const base = 'https://console.cloud.google.com/storage/browser';
  return {
    browser: `${base}/${name}?${query}`,
    permissions: `${base}/${name}?${query}&tab=permissions`,
    lifecycle: `${base}/${name}?${query}&tab=lifecycle`,
  };
}

function object(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>;
  return {};
}

/**
 * Why Soldeck refuses to delete a bucket with a locked retention policy. Google Cloud refuses to
 * delete a file that is still under retention, so a deletion would stop halfway with part of the
 * files gone. Every way in (the page menu, the Resources row menu, the Settings tab, a teardown)
 * meets this refusal on the server and in the worker, before any file is deleted.
 */
export const RETENTION_LOCKED_DELETE_MESSAGE = 'This bucket has a locked retention policy. Google Cloud does not delete files '
  + 'that are still under retention, so the deletion would stop halfway with part of the files gone. Nothing was deleted. '
  + 'Delete the bucket in the Google Cloud console once every file is past its retention time.';

export function parseManagedBucketDeleteRequest(input: unknown, bucketName: string): ManagedBucketDeleteRequest {
  const body = object(input);
  if (Object.keys(body).length !== 1 || body.bucketNameConfirmation !== bucketName) {
    throw new BucketError('bucket_name_confirmation_required', `Enter "${bucketName}" exactly to remove this bucket.`, 400);
  }
  return { bucketNameConfirmation: bucketName };
}

export function parseExternalBucketDeleteRequest(input: unknown): ExternalBucketDeleteRequest {
  const body = object(input);
  const identity = object(body.expectedIdentity);
  const confirmations = body.protectedEnvironmentConfirmations;
  if (Object.keys(body).length !== 7 ||
      typeof body.bucketNameConfirmation !== 'string' ||
      typeof body.requestId !== 'string' || !isUuid(body.requestId) ||
      typeof body.expectedMetageneration !== 'string' || !/^[1-9][0-9]*$/.test(body.expectedMetageneration) ||
      typeof body.externalWriteConfirmed !== 'boolean' || typeof body.emptyBeforeDelete !== 'boolean' ||
      !Array.isArray(confirmations) ||
      Object.keys(identity).length !== 4 ||
      typeof identity.projectId !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(identity.projectId) ||
      typeof identity.projectNumber !== 'string' || !/^[1-9][0-9]*$/.test(identity.projectNumber) ||
      typeof identity.bucketName !== 'string' || !identity.bucketName ||
      typeof identity.timeCreated !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(identity.timeCreated) || !Number.isFinite(Date.parse(identity.timeCreated))) {
    throw new BucketError('invalid_request', 'Provide a complete bucket deletion request.', 400);
  }
  if (!body.externalWriteConfirmed) {
    throw new BucketError('external_write_confirmation_required', 'Confirm that Soldeck may modify this external bucket.', 403);
  }
  const protectedEnvironmentConfirmations = confirmations.map(value => {
    const entry = object(value);
    if (Object.keys(entry).length !== 2 || !isUuid(entry.environmentId) || typeof entry.confirmationText !== 'string') {
      throw new BucketError('invalid_request', 'Provide valid Protected Environment confirmations.', 400);
    }
    return { environmentId: entry.environmentId.toLowerCase(), confirmationText: entry.confirmationText };
  });
  if (new Set(protectedEnvironmentConfirmations.map(entry => entry.environmentId)).size !== confirmations.length) {
    throw new BucketError('invalid_request', 'Provide one confirmation per Protected Environment.', 400);
  }
  return {
    requestId: body.requestId.toLowerCase(), bucketNameConfirmation: body.bucketNameConfirmation,
    expectedIdentity: {
      projectId: identity.projectId, projectNumber: identity.projectNumber,
      bucketName: identity.bucketName, timeCreated: identity.timeCreated,
    },
    expectedMetageneration: body.expectedMetageneration, externalWriteConfirmed: true,
    emptyBeforeDelete: body.emptyBeforeDelete,
    protectedEnvironmentConfirmations,
  };
}


/** "1 file", "124 files", "at least 10,000 files" (`more`: the count stopped before the end). */
export function bucketFilesPhrase(files: { count: number; more: boolean }): string {
  const number = files.count.toLocaleString('en-US');
  return `${files.more ? 'at least ' : ''}${number} ${files.count === 1 && !files.more ? 'file' : 'files'}`;
}
