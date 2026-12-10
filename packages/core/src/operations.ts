import { isValidCloudRunRevisionName, type ObservedServiceTrafficAllocation } from './external-resources';
import type { StartedBy } from './started-by';
import { DEFAULT_DISK_GROWTH_LIMIT_FLOOR_GB, defaultDiskGrowthLimitGb } from './managed-extras';

export const DATABASE_OPERATION_TYPES = [
  'db_start',
  'db_stop',
  'db_restart',
  'db_failover',
  'db_promote_replica',
  'db_export',
  'db_import',
] as const;

export type DatabaseOperationType = (typeof DATABASE_OPERATION_TYPES)[number];

export function isDatabaseOperation(operationType: OperationType): operationType is DatabaseOperationType {
  return DATABASE_OPERATION_TYPES.some(type => type === operationType);
}

export function requiresDatabaseConfirmation(operationType: OperationType): boolean {
  return operationType === 'db_restore' ||
    operationType === 'db_backup_delete' ||
    operationType === 'db_clone' ||
    operationType === 'db_stop' ||
    operationType === 'db_restart' ||
    operationType === 'db_failover' ||
    operationType === 'db_promote_replica' ||
    operationType === 'db_import';
}

export const OPERATION_TYPES = [
  'job_run',
  'db_backup',
  'db_restore',
  'db_clone',
  ...DATABASE_OPERATION_TYPES,
  'service_traffic_update',
  'service_rollback',
  'external_revision_rollback',
  'external_secret_rotate',
  'bucket_delete',
  'bucket_empty_and_delete',
  'db_backup_delete',
  /** "Move state to this project": copies a target's OpenTofu state off the shared legacy bucket. */
  'state_bucket_move',
  /** Deletes a resource Soldeck did not create (service, job, database, secret) straight from Google Cloud. */
  'external_resource_delete',
] as const;

export type OperationType = (typeof OPERATION_TYPES)[number];

export const OPERATION_STATUSES = [
  'awaiting_confirmation',
  'queued',
  'running',
  'succeeded',
  'failed',
] as const;

export type OperationStatus = (typeof OPERATION_STATUSES)[number];

export const OPERATION_OWNERSHIPS = ['managed', 'external'] as const;
export type OperationOwnership = (typeof OPERATION_OWNERSHIPS)[number];

export interface TemporaryBucketGrant {
  projectId: string;
  bucket: string;
  member: string;
  role: 'roles/storage.objectCreator' | 'roles/storage.objectViewer';
}

export interface TransferIamCleanupSummary {
  status: 'not_required' | 'pending' | 'complete' | 'failed';
  pendingGrantCount: number;
  nextAttemptAt: string | null;
  warning?: string;
}

export interface OperationRecord {
  transferIamCleanup?: TransferIamCleanupSummary;
  reconciliation?: {
    state: 'polling' | 'postprocessing' | 'submission_unknown';
    nextAttemptAt: string | null;
    message: string;
    providerOperation?: CloudSqlOperationHandle;
    trafficReadFailures?: number;
    trafficHandleNotFoundCount?: number;
  } | null;
  id: string;
  organizationId: string;
  operationType: OperationType;
  ownership: OperationOwnership;
  resourceId: string;
  resourceName: string;
  cloudTargetId: string;
  applicationId: string | null;
  environmentId: string | null;
  targetEnvironmentName: string | null;
  status: OperationStatus;
  previewSummary: string | null;
  parameters: Record<string, unknown>;
  logs: string[];
  exitCode: number | null;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  confirmedAt: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Who started it; null when it was recorded before Soldeck stored that. */
  startedBy?: StartedBy | null;
}

export interface DatabaseBackupRecord {
  id: string;
  organizationId: string;
  ownership: OperationOwnership;
  databaseId: string;
  databaseName: string;
  sourceProjectId: string | null;
  cloudTargetId: string;
  environmentId: string | null;
  operationId: string | null;
  externalBackupId: string;
  status: 'pending' | 'succeeded' | 'failed';
  sizeBytes: number | null;
  createdAt: string;
  completedAt: string | null;
}

export interface CloudSqlBackupSummary {
  id: string;
  status: string;
  type: string;
  description?: string;
  startTime?: string;
  endTime?: string;
}

export interface LiveDatabaseBackupSelector {
  sourceOwnership: OperationOwnership;
  sourceDatabaseId: string;
  externalBackupId: string;
}

export interface LiveDatabaseBackup extends LiveDatabaseBackupSelector {
  sourceProjectId: string;
  sourceNativeName: string;
  status: string; // Provider status, e.g. SUCCESSFUL
  type: string;   // AUTOMATED or ON_DEMAND
  description?: string;
  startTime?: string;
  endTime?: string;
}

export interface OperationFilter {
  operationType?: OperationType;
  ownership?: OperationOwnership;
  resourceId?: string;
  environmentId?: string;
  status?: OperationStatus;
  limit?: number;
}

export interface RunJobExecutionInput {
  operationId: string;
  organizationId: string;
  ownership: OperationOwnership;
  resourceId: string;
  nativeName: string;
  projectId: string;
  region: string;
  args: string[];
}

export interface RunJobExecutionResult {
  exitCode: number;
  logs: string[];
  executionName?: string;
}

export interface DatabaseBackupExecutionInput {
  operationId: string;
  organizationId: string;
  ownership: OperationOwnership;
  databaseId: string;
  nativeName: string;
  projectId: string;
  region: string;
}

export interface DatabaseBackupExecutionResult {
  externalBackupId: string;
  sizeBytes: number;
  logs: string[];
}

export interface DatabaseBackupDeleteExecutionInput {
  operationId: string;
  organizationId: string;
  ownership: OperationOwnership;
  databaseId: string;
  nativeName: string;
  projectId: string;
  externalBackupId: string;
}

export interface DatabaseBackupDeleteExecutionResult {
  /** True when Cloud SQL no longer had the backup run, so nothing was deleted. */
  alreadyDeleted: boolean;
  logs: string[];
}

/** Only on-demand Cloud SQL backup runs may be deleted from Soldeck. */
export function isDeletableBackupType(type: unknown): boolean {
  return type === 'ON_DEMAND';
}

export function buildDatabaseBackupDeletePreview(
  databaseName: string,
  projectId: string,
  externalBackupId: string,
  environmentName: string | null,
): string {
  return [
    `Delete on-demand backup ${externalBackupId} of Cloud SQL instance "${databaseName}" (${projectId}).`,
    ...(environmentName ? [`Environment: ${environmentName}`] : []),
    'Impact: The backup is permanently deleted from Cloud SQL and can no longer be restored.',
  ].join('\n');
}

export interface DatabaseRestoreExecutionInput {
  operationId: string;
  organizationId: string;
  targetEnvironmentId: string;
  targetEnvironmentName: string;
  targetDatabaseId: string;
  targetNativeName: string;
  sourceProjectId: string;
  sourceNativeName: string;
  projectId: string;
  region: string;
  backupId: string;
  externalBackupId: string;
}

export interface DatabaseRestoreExecutionResult {
  logs: string[];
  restoredAt?: string;
}

export interface DatabaseCloneExecutionInput {
  pointInTime?: string;
  operationId: string;
  organizationId: string;
  sourceOwnership: OperationOwnership;
  sourceDatabaseId: string;
  sourceNativeName: string;
  sourceProjectId: string;
  sourceRegion: string;
  sourceEnvironmentId: string | null;
  targetEnvironmentId: string;
  targetEnvironmentName: string;
  targetDatabaseId?: string;
  targetNativeName: string;
  targetProjectId: string;
  targetRegion: string;
  /**
   * How far the clone's storage may grow by itself, in GB; 0 is no limit. Absent: the default for
   * its size (defaultDiskGrowthLimitGb). Cloud SQL copies the source's setting, so Soldeck sets it after the clone.
   */
  storageGrowthLimitGb?: number;
}

export interface DatabaseCloneExecutionResult {
  pointInTime?: string;
  logs: string[];
  /** The storage growth limit the clone was given, in GB (0 is no limit); absent when its disk does not grow by itself. */
  storageGrowthLimitGb?: number;
  created: true;
  clonedAt: string;
  ownershipLabelCleanup: 'pending' | 'not_needed' | 'succeeded' | 'failed';
  warnings: Array<{ code: 'CLONE_OWNERSHIP_LABEL_CLEANUP_FAILED'; message: string }>;
  sourceOwnership?: OperationOwnership;
  sourceDatabaseId?: string;
  sourceDatabaseName?: string;
  sourceEnvironmentId?: string | null;
  targetEnvironmentId?: string;
  targetInstanceName?: string;
  targetProjectId?: string;
}

export interface ExternalSecretRotateInput {
  organizationId: string;
  externalResourceId: string;
  nativeName: string;
  projectId: string;
  secretValue: string;
}

export interface ExternalSecretRotateResult {
  version: string;
}

export type DatabaseTransferParameters = {
  gsUri: string;
  databaseName: string;
} & ({ fileType: 'SQL' } | { fileType: 'CSV'; tableName: string });

export type DatabaseOperationAction =
  | { operationType: Exclude<DatabaseOperationType, 'db_export' | 'db_import' | 'db_promote_replica'> }
  | { operationType: 'db_promote_replica'; masterInstanceName: string }
  | ({ operationType: 'db_export' | 'db_import' } & DatabaseTransferParameters);

export type DatabaseOperationExecutionInput = DatabaseBackupExecutionInput & DatabaseOperationAction;

export interface DatabaseOperationExecutionResult {
  logs: string[];
}

export interface CloudSqlOperationHandle {
  projectId: string;
  operationName: string;
}

export type CloudSqlOperationSnapshot =
  | {
      status: 'PENDING' | 'RUNNING';
      handle: CloudSqlOperationHandle;
    }
  | {
      status: 'DONE';
      handle: CloudSqlOperationHandle;
      endTime?: string;
      errors: Array<{ code: string; message: string }>;
    };

export type CloudSqlStepKey = 'primary' | 'clone_label_cleanup';

export interface CloudSqlStepSubmission {
  // Only runs for a step that has never started submission.
  prepare?: () => Promise<void>;
  // Exactly one HTTP mutation. No internal polling or mutation retries.
  submit: () => Promise<CloudSqlOperationHandle>;
}

export interface DurableDatabaseExecutionContext {
  ensureTemporaryBucketGrant(grant: TemporaryBucketGrant): Promise<void>;
  runCloudSqlStep(
    key: CloudSqlStepKey,
    submission: CloudSqlStepSubmission,
  ): Promise<Extract<CloudSqlOperationSnapshot, { status: 'DONE' }>>;

  recordProgress(
    resultPatch: Record<string, unknown>,
    logs: readonly string[],
  ): Promise<void>;
}

export class OperationDeferredError extends Error {
  readonly state?: 'polling' | 'postprocessing';
  readonly retryAfterSeconds?: number;
  readonly providerOperation?: CloudSqlOperationHandle;
  readonly trafficReadFailure?: 'unavailable' | 'not_found';

  constructor(message: string, options?: {
    state?: 'polling' | 'postprocessing';
    retryAfterSeconds?: number;
    providerOperation?: CloudSqlOperationHandle;
    trafficReadFailure?: 'unavailable' | 'not_found';
  }) {
    super(message);
    this.name = 'OperationDeferredError';
    this.state = options?.state;
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.providerOperation = options?.providerOperation;
    this.trafficReadFailure = options?.trafficReadFailure;
  }
}

export class OperationSubmissionUnknownError extends Error {
  readonly providerOperation?: CloudSqlOperationHandle;

  constructor(message: string, options?: { providerOperation?: CloudSqlOperationHandle }) {
    super(message);
    this.name = 'OperationSubmissionUnknownError';
    this.providerOperation = options?.providerOperation;
  }
}

export class CloudRunOperationNotFoundError extends Error {}

export class CloudSqlTerminalOperationError extends Error {
  constructor(
    message: string,
    readonly errors: Array<{ code: string; message: string }> = [],
    readonly handle?: CloudSqlOperationHandle,
  ) {
    super(message);
    this.name = 'CloudSqlTerminalOperationError';
  }
}

export class CloudSqlSubmissionRejectedError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = 'CloudSqlSubmissionRejectedError';
  }
}

export interface ServiceTrafficTarget {
  type: 'revision';
  revision: string;
  percent: number;
  tag?: string;
}

export interface ServiceTrafficControlState {
  projectId: string;
  region: string;
  nativeName: string;
  externalWritesEnabled: boolean;
  externalWritesUpdatedBy: string | null;
  externalWritesUpdatedAt: string | null;
  autoPromotePaused: boolean;
  promotionGeneration: number;
  pausedReason: string | null;
  pausedAt: string | null;
  lastVerifiedTraffic: ObservedServiceTrafficAllocation[] | null;
  previousTraffic: ObservedServiceTrafficAllocation[] | null;
  lastOperationId: string | null;
}

export interface ServiceTrafficExecutionInput {
  operationId: string;
  organizationId: string;
  ownership: OperationOwnership;
  operationType: 'service_traffic_update' | 'service_rollback' | 'external_revision_rollback';
  resourceId: string;
  nativeName: string;
  projectId: string;
  region: string;
  desiredTraffic: ServiceTrafficTarget[];
  expectedTraffic?: ObservedServiceTrafficAllocation[];
  expectedDesiredTraffic?: ObservedServiceTrafficAllocation[];
  expectedEtag?: string;
  preserveUnrelatedTags?: boolean;
}

export interface ServiceTrafficExecutionResult {
  previousTraffic: ObservedServiceTrafficAllocation[];
  effectiveTraffic: ObservedServiceTrafficAllocation[];
  desiredTraffic: ObservedServiceTrafficAllocation[];
  etag?: string;
  logs: string[];
}

export interface CloudRunOperationHandle {
  projectId: string;
  operationName: string;
}

export interface LiveServiceTrafficSnapshot {
  etag?: string;
  reconciling?: boolean;
  latestReadyRevision?: string;
  readyRevisions: string[];
  desiredTraffic: ObservedServiceTrafficAllocation[];
  effectiveTraffic: ObservedServiceTrafficAllocation[];
}

export interface DurableServiceTrafficExecutionContext {
  runCloudRunTrafficStep(
    stepKey: string,
    step: {
      prepare: () => Promise<{
        expectedTraffic: ObservedServiceTrafficAllocation[];
        finalTraffic: ServiceTrafficTarget[];
        preMutationTraffic: ObservedServiceTrafficAllocation[];
        preMutationDesiredTraffic?: ObservedServiceTrafficAllocation[];
        etag?: string;
      }>;
      submit: (prepared: {
        finalTraffic: ServiceTrafficTarget[];
        etag?: string;
      }) => Promise<CloudRunOperationHandle>;
      verifySettled: (prepared: {
        finalTraffic: ServiceTrafficTarget[];
      }) => Promise<LiveServiceTrafficSnapshot>;
    },
  ): Promise<{
    previousTraffic: ObservedServiceTrafficAllocation[];
    snapshot: LiveServiceTrafficSnapshot;
  }>;
}

export function parseExpectedTrafficSnapshot(input: unknown): ObservedServiceTrafficAllocation[] {
  if (!Array.isArray(input)) throw new InvalidOperationError('Expected traffic must be an array.');
  return Array.from(input, entry => {
    if (!entry || !['latest', 'revision', 'unknown'].includes(entry.type) ||
        !Number.isInteger(entry.percent) || entry.percent < 0 || entry.percent > 100 ||
        (entry.revision !== undefined && (typeof entry.revision !== 'string' || !isValidCloudRunRevisionName(entry.revision))) ||
        (entry.tag !== undefined && (typeof entry.tag !== 'string' || !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(entry.tag)))) {
      throw new InvalidOperationError('Invalid traffic allocation.');
    }
    return { type: entry.type, revision: entry.revision, percent: entry.percent, tag: entry.tag };
  });
}

export function parseServiceTrafficTargets(input: unknown): ServiceTrafficTarget[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 10) {
    throw new InvalidOperationError('Specify between 1 and 10 traffic targets.');
  }
  const entries = parseExpectedTrafficSnapshot(input);
  const tags = new Set<string>();
  const targets = new Set<string>();
  const parsed = entries.map(({ type, revision, percent, tag }): ServiceTrafficTarget => {
    const key = JSON.stringify([revision, tag]);
    if (type !== 'revision' || !revision || targets.has(key) || (tag && tags.has(tag))) {
      throw new InvalidOperationError('Traffic targets must pin revisions and use unique allocations and tags.');
    }
    targets.add(key);
    if (tag) tags.add(tag);
    return { type, revision, percent, ...(tag ? { tag } : {}) };
  });
  if (parsed.reduce((sum, target) => sum + target.percent, 0) !== 100) {
    throw new InvalidOperationError('Traffic percentages must total 100.');
  }
  return parsed;
}

export function pinnedTrafficMapsMatch(
  reviewed: readonly ServiceTrafficTarget[],
  current: readonly ServiceTrafficTarget[],
): boolean {
  const keys = (targets: readonly ServiceTrafficTarget[]) => targets
    .map(({ revision, percent, tag }) => JSON.stringify([revision, percent, tag ?? null])).sort();
  return JSON.stringify(keys(reviewed)) === JSON.stringify(keys(current));
}

export function trafficAllocationsMatch(
  expected: readonly ObservedServiceTrafficAllocation[],
  live: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
): boolean {
  const normalize = (entries: readonly ObservedServiceTrafficAllocation[]) => {
    const weights = new Map<string, number>();
    for (const entry of entries) {
      if (entry.percent === 0 && !entry.tag) continue;
      const revision = entry.revision ?? (entry.type === 'latest' ? latestReadyRevision : undefined) ?? entry.type;
      const key = JSON.stringify([revision, entry.tag ?? '']);
      weights.set(key, (weights.get(key) ?? 0) + entry.percent);
    }
    return [...weights.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  return JSON.stringify(normalize(expected)) === JSON.stringify(normalize(live));
}

export function desiredTrafficConfigurationsMatch(
  expected: readonly ObservedServiceTrafficAllocation[],
  live: readonly ObservedServiceTrafficAllocation[],
): boolean {
  const keys = (entries: readonly ObservedServiceTrafficAllocation[]) => entries
    .map(({ type, revision, percent, tag }) => JSON.stringify([type, revision ?? null, percent, tag ?? null])).sort();
  return JSON.stringify(keys(expected)) === JSON.stringify(keys(live));
}

export function summarizeEffectiveTraffic(
  entries: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
) {
  const tags = new Map<string, string>();
  const weights = new Map<string, number>();
  const seenPercents = new Map<string, Set<number>>();
  const duplicatedStatus = entries.reduce((sum, entry) => sum + entry.percent, 0) > 100;
  for (const entry of entries) {
    if (entry.percent === 0 && !entry.tag) continue;
    const revision = entry.revision ?? (entry.type === 'latest' ? latestReadyRevision : undefined);
    if (!revision) return null;
    if (entry.tag) {
      const binding = tags.get(entry.tag);
      if (binding && binding !== revision) return null;
      tags.set(entry.tag, revision);
    }
    if (entry.percent === 0) continue;
    const seen = seenPercents.get(revision) ?? new Set<number>();
    // A revision percentage can appear on several reported tag targets.
    if (duplicatedStatus && seen.has(entry.percent)) continue;
    seen.add(entry.percent);
    seenPercents.set(revision, seen);
    weights.set(revision, (weights.get(revision) ?? 0) + entry.percent);
  }
  if (duplicatedStatus && [...weights.values()].reduce((sum, weight) => sum + weight, 0) !== 100) return null;
  return { weights, tags };
}

export function effectiveTrafficMatches(
  expected: readonly ObservedServiceTrafficAllocation[],
  live: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
): boolean {
  const normalize = (entries: readonly ObservedServiceTrafficAllocation[]) => {
    const summary = summarizeEffectiveTraffic(entries, latestReadyRevision);
    return summary ? JSON.stringify([Array.from(summary.weights).sort(), Array.from(summary.tags).sort()]) : null;
  };
  const expectedConfig = normalize(expected);
  return expectedConfig !== null && expectedConfig === normalize(live);
}

export function mergePreservedTrafficTags(
  desired: readonly ServiceTrafficTarget[],
  liveTraffic: readonly ObservedServiceTrafficAllocation[],
): ServiceTrafficTarget[] {
  const tags = new Set(desired.map(target => target.tag));
  const result = [...desired];
  for (const { revision, tag } of liveTraffic) {
    if (revision && tag && !tags.has(tag)) {
      result.push({ type: 'revision', revision, percent: 0, tag });
      tags.add(tag);
    }
  }
  return result;
}

export function settledServiceTrafficMatches(
  finalTraffic: readonly ServiceTrafficTarget[],
  live: LiveServiceTrafficSnapshot,
): boolean {
  return !live.reconciling &&
    live.desiredTraffic.every(entry => entry.type === 'revision' && !!entry.revision) &&
    desiredTrafficConfigurationsMatch(finalTraffic, live.desiredTraffic) &&
    effectiveTrafficMatches(finalTraffic, live.effectiveTraffic, live.latestReadyRevision);
}

export function prepareServiceTraffic(
  input: ServiceTrafficExecutionInput,
  live: LiveServiceTrafficSnapshot,
) {
  if ((input.expectedEtag !== undefined && input.expectedEtag !== live.etag) ||
      (input.expectedTraffic && !effectiveTrafficMatches(input.expectedTraffic, live.effectiveTraffic, live.latestReadyRevision)) ||
      (input.expectedDesiredTraffic && !desiredTrafficConfigurationsMatch(input.expectedDesiredTraffic, live.desiredTraffic))) {
    throw new InvalidOperationError(`Service traffic changed. Refresh before retrying. Live traffic: ${JSON.stringify(live.effectiveTraffic)}`);
  }
  for (const target of input.desiredTraffic) {
    if (!live.readyRevisions.includes(target.revision)) {
      throw new InvalidOperationError(`Revision "${target.revision}" is not Ready on this Service.`);
    }
  }
  const pinned = new Map<string, ObservedServiceTrafficAllocation>();
  const effective = summarizeEffectiveTraffic(live.effectiveTraffic, live.latestReadyRevision);
  if (!effective) throw new InvalidOperationError('Cloud Run did not identify unambiguous live revision weights and tag bindings.');
  const desiredMatches = live.desiredTraffic.length && effectiveTrafficMatches(
    live.desiredTraffic, live.effectiveTraffic, live.latestReadyRevision,
  );
  // Preserve the exact configured targets where the observed routing confirms them.
  const baseline: readonly ObservedServiceTrafficAllocation[] = desiredMatches ? live.desiredTraffic
    : live.effectiveTraffic.reduce((sum, entry) => sum + entry.percent, 0) <= 100 ? live.effectiveTraffic
      : [
        ...[...effective.weights].map(([revision, percent]) => ({ type: 'revision' as const, revision, percent })),
        ...[...effective.tags].map(([tag, revision]) => ({ type: 'revision' as const, revision, percent: 0, tag })),
      ];
  for (const allocation of baseline) {
    const entry = { ...allocation };
    const revision = entry.revision ?? (entry.type === 'latest' ? live.latestReadyRevision : undefined);
    if (!revision && entry.percent === 0 && !entry.tag) continue;
    if (!revision) throw new InvalidOperationError('Cloud Run did not identify the revision receiving latest traffic.');
    entry.type = 'revision';
    entry.revision = revision;
    const key = JSON.stringify([entry.type, entry.revision, entry.tag]);
    const previous = pinned.get(key);
    if (previous) previous.percent += entry.percent;
    else pinned.set(key, entry);
  }
  const preMutationTraffic = [...pinned.values()];
  return {
    expectedTraffic: live.effectiveTraffic,
    preMutationTraffic,
    preMutationDesiredTraffic: live.desiredTraffic,
    finalTraffic: input.preserveUnrelatedTags === false ? input.desiredTraffic :
      parseServiceTrafficTargets(mergePreservedTrafficTags(
        input.desiredTraffic,
        live.effectiveTraffic.map(entry => ({
          ...entry, revision: entry.revision ?? (entry.type === 'latest' ? live.latestReadyRevision : undefined),
        })),
      )),
    etag: live.etag,
  };
}

export interface Day2OperationsPort {
  updateServiceTraffic?(input: ServiceTrafficExecutionInput, context: DurableServiceTrafficExecutionContext): Promise<ServiceTrafficExecutionResult>;
  pollCloudRunOperation?(handle: CloudRunOperationHandle): Promise<{ done: boolean; error?: string; response?: Record<string, unknown> }>;
  readServiceTrafficState?(projectId: string, region: string, nativeName: string): Promise<LiveServiceTrafficSnapshot>;
  inspectExternalReplica(projectId: string, instanceName: string): Promise<string>;
  inspectBucketTransferGrant(grant: TemporaryBucketGrant): Promise<{ hasUnconditionalGrant: boolean; uniformBucketLevelAccess: boolean }>;
  ensureOwnedBucketTransferGrant(grant: TemporaryBucketGrant, conditionTitle: string, conditionExpression: string): Promise<void>;
  removeOwnedBucketTransferGrant(grant: TemporaryBucketGrant, conditionTitle: string, conditionExpression: string): Promise<void>;
  getCloudSqlOperation(
    handle: CloudSqlOperationHandle,
  ): Promise<CloudSqlOperationSnapshot>;

  executeDatabaseOperation(
    input: DatabaseOperationExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseOperationExecutionResult>;

  createDatabaseBackup(
    input: DatabaseBackupExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupExecutionResult>;

  restoreDatabaseBackup(
    input: DatabaseRestoreExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseRestoreExecutionResult>;

  /**
   * Deletes one on-demand Cloud SQL backup run. Implementations read the backup run immediately
   * before submitting and refuse anything whose type is not ON_DEMAND.
   */
  deleteDatabaseBackup(
    input: DatabaseBackupDeleteExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupDeleteExecutionResult>;

  cloneDatabase(
    input: DatabaseCloneExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseCloneExecutionResult>;

  runJob(input: RunJobExecutionInput): Promise<RunJobExecutionResult>;
  listDatabaseBackups(projectId: string, instanceName: string): Promise<CloudSqlBackupSummary[]>;
  addExternalSecretVersion(input: ExternalSecretRotateInput): Promise<ExternalSecretRotateResult>;
}

export class InvalidOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidOperationError';
  }
}

export class OperationNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationNotFound';
  }
}

export class OperationConfirmationError extends Error {
  readonly reason: 'mismatch' | 'invalid_state';

  constructor(message: string, reason: 'mismatch' | 'invalid_state' = 'mismatch') {
    super(message);
    this.name = 'OperationConfirmationError';
    this.reason = reason;
  }
}

export function assertDeletableBackupType(externalBackupId: string, type: unknown): void {
  if (!isDeletableBackupType(type)) {
    const label = typeof type === 'string' && type && type !== 'UNKNOWN' ? type : 'of an unknown type';
    throw new InvalidOperationError(
      `Cloud SQL backup ${externalBackupId} is ${label}, not on-demand. Only on-demand backups can be deleted.`,
    );
  }
}

/** The backup run no longer exists in Cloud SQL. A delete treats this as already done. */
export class DatabaseBackupNotFoundError extends InvalidOperationError {
  constructor(externalBackupId: string) {
    super(`Cloud SQL backup ${externalBackupId} was not found.`);
    this.name = 'DatabaseBackupNotFoundError';
  }
}

export function backupAlreadyDeletedLog(input: Pick<DatabaseBackupDeleteExecutionInput, 'externalBackupId' | 'projectId' | 'nativeName'>): string {
  return `Cloud SQL backup ${input.externalBackupId} on ${input.projectId}/${input.nativeName} no longer exists; nothing to delete.`;
}

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const revisionNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?$/;

export function parseOperationOwnership(value: unknown): OperationOwnership {
  if (value === 'managed' || value === 'external') {
    return value;
  }
  throw new InvalidOperationError('Ownership must be "managed" or "external".');
}

export function parseOperationType(value: unknown): OperationType {
  switch (value) {
    case 'start_database': return 'db_start';
    case 'stop_database': return 'db_stop';
    case 'restart_database': return 'db_restart';
    case 'failover_database': return 'db_failover';
    case 'export_database': return 'db_export';
    case 'import_database': return 'db_import';
  }
  if (typeof value === 'string' && (OPERATION_TYPES as readonly string[]).includes(value)) {
    return value as OperationType;
  }
  throw new InvalidOperationError('Choose a supported Operation type.');
}

export function parseOperationStatus(value: unknown): OperationStatus {
  if (typeof value === 'string' && (OPERATION_STATUSES as readonly string[]).includes(value)) {
    return value as OperationStatus;
  }
  throw new InvalidOperationError('Choose a supported Operation status.');
}

export function parseJobRunArgs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new InvalidOperationError('Job arguments must be an array of strings.');
  }
  if (value.length > 64) {
    throw new InvalidOperationError('Provide at most 64 Job arguments.');
  }
  const args: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0') || item.length > 1024) {
      throw new InvalidOperationError('Each Job argument must be a string up to 1024 characters without null bytes.');
    }
    args.push(item);
  }
  return args;
}

export function parseRevisionName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new InvalidOperationError('Enter a valid Cloud Run revision name.');
  }
  const trimmed = value.trim();
  if (!revisionNamePattern.test(trimmed)) {
    throw new InvalidOperationError(
      'Enter a valid Cloud Run revision name (lowercase letters, numbers, and hyphens).',
    );
  }
  return trimmed;
}

export function parseSecretRotationValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidOperationError('Enter a non-empty Secret value.');
  }
  if (new TextEncoder().encode(value).length > 65536) {
    throw new InvalidOperationError('Secret value must not exceed 64 KiB.');
  }
  return value;
}

export function parseOperationFilters(
  input: OperationFilter | Record<string, unknown> | URLSearchParams = {},
): OperationFilter {
  const get = (key: string): unknown => {
    if (input instanceof URLSearchParams) {
      const value = input.get(key);
      return value === null || value === '' ? undefined : value;
    }
    const raw = (input as Record<string, unknown>)[key];
    return raw === null || raw === '' ? undefined : raw;
  };

  const filter: OperationFilter = {};

  const operationType = get('operationType');
  if (operationType !== undefined) {
    filter.operationType = parseOperationType(operationType);
  }

  const ownership = get('ownership');
  if (ownership !== undefined) {
    filter.ownership = parseOperationOwnership(ownership);
  }

  const resourceId = get('resourceId');
  if (resourceId !== undefined) {
    if (typeof resourceId !== 'string' || !uuidPattern.test(resourceId)) {
      throw new InvalidOperationError('Filter resourceId must be a valid UUID.');
    }
    filter.resourceId = resourceId;
  }

  const environmentId = get('environmentId');
  if (environmentId !== undefined) {
    if (typeof environmentId !== 'string' || !uuidPattern.test(environmentId)) {
      throw new InvalidOperationError('Filter environmentId must be a valid UUID.');
    }
    filter.environmentId = environmentId;
  }

  const status = get('status');
  if (status !== undefined) {
    filter.status = parseOperationStatus(status);
  }

  const rawLimit = get('limit');
  if (rawLimit !== undefined) {
    const parsed = typeof rawLimit === 'number' ? rawLimit : Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      throw new InvalidOperationError('Filter limit must be a whole number between 1 and 200.');
    }
    filter.limit = parsed;
  }

  return filter;
}

export function buildDatabaseRestorePreview(
  environmentName: string,
  databaseName: string,
  backupId: string,
  externalBackupId: string,
  source?: { projectId: string; nativeName: string },
  targetProjectId?: string,
): string {
  return [
    `Restore Database "${databaseName}" in Environment "${environmentName}"`,
    ...(source && targetProjectId ? [`${source.projectId}/${source.nativeName} → ${targetProjectId}/${databaseName}`] : []),
    `Backup ID: ${backupId} (Cloud SQL backup ${externalBackupId})`,
    'Impact: Current database state will be overwritten by the selected backup snapshot.',
  ].join('\n');
}

export function parseDatabaseInstanceName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) {
    throw new InvalidOperationError('Enter a Cloud SQL instance name beginning with a lowercase letter and containing only lowercase letters, digits, and hyphens.');
  }
  return value;
}

export function parseDatabaseTransferParameters(input: {
  gsUri?: unknown;
  databaseName?: unknown;
  fileType?: unknown;
  tableName?: unknown;
}): DatabaseTransferParameters {
  const { gsUri, databaseName, fileType, tableName } = input;
  if (typeof gsUri !== 'string' ||
      !/^gs:\/\/[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]\/[A-Za-z0-9._/-]+$/.test(gsUri) ||
      gsUri.length > 1200 || gsUri.endsWith('/')) {
    throw new InvalidOperationError('Enter a gs://bucket/object path without credentials or URL parameters.');
  }
  const [bucket, ...segments] = gsUri.slice('gs://'.length).split('/');
  if (bucket.split('.').some(label => !/^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(label)) ||
      segments.some(segment => segment === '.' || segment === '..')) {
    throw new InvalidOperationError('Enter a valid Cloud Storage bucket and object path.');
  }
  if (typeof databaseName !== 'string' || !/^[A-Za-z0-9_-]{1,63}$/.test(databaseName)) {
    throw new InvalidOperationError('Enter a valid database name.');
  }
  if (fileType === 'SQL') {
    if (tableName !== undefined) throw new InvalidOperationError('Table names are only supported for CSV.');
    return { gsUri, databaseName, fileType };
  }
  if (fileType !== 'CSV') {
    throw new InvalidOperationError('Choose SQL or CSV.');
  }
  if (typeof tableName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}(?:\.[A-Za-z_][A-Za-z0-9_]{0,62})?$/.test(tableName)) {
    throw new InvalidOperationError('Enter a valid table name for CSV.');
  }
  return { gsUri, databaseName, fileType, tableName };
}

export function buildDatabaseClonePreview(
  sourceDatabaseName: string,
  sourceOwnership: OperationOwnership,
  targetEnvironmentName: string,
  targetDatabaseName: string,
  storageGrowthLimitGb?: number,
): string {
  return [
    `Clone ${sourceOwnership === 'managed' ? 'Managed' : 'External'} Database "${sourceDatabaseName}" into "${targetDatabaseName}"`,
    `Target Environment: ${targetEnvironmentName}`,
    'Impact: Cloud SQL will create a new instance from the source snapshot.',
    describeCloneStorageGrowth(storageGrowthLimitGb),
  ].join('\n');
}

/** The preview line for the clone's storage growth limit. */
export function describeCloneStorageGrowth(storageGrowthLimitGb?: number): string {
  if (storageGrowthLimitGb === 0) return 'Storage growth limit of the clone: no limit. Its storage increases on its own and can never be made smaller.';
  if (storageGrowthLimitGb !== undefined) {
    return `Storage growth limit of the clone: ${storageGrowthLimitGb} GB (or its disk size, if that is larger).`;
  }
  return `Storage growth limit of the clone: twice its disk size, at least ${DEFAULT_DISK_GROWTH_LIMIT_FLOOR_GB} GB. `
    + "Cloud SQL would copy the source's setting; Soldeck sets this one after the clone.";
}

/** Reads the optional storage growth limit of a clone request: a whole number of GB up to 65536, 0 for no limit. */
export function parseCloneStorageGrowthLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65536) {
    throw new InvalidOperationError('Storage growth limit must be a whole number of GB from 0 (no limit) to 65536.');
  }
  return value;
}

export class FakeDay2OperationsAdapter implements Day2OperationsPort {
  readonly externalReplicaMasters = new Map<string, string>();

  async inspectExternalReplica(projectId: string, instanceName: string): Promise<string> {
    const master = this.externalReplicaMasters.get(projectId + '/' + instanceName);
    if (!master) throw new InvalidOperationError('Select an external Cloud SQL read replica.');
    return master;
  }

  async inspectBucketTransferGrant(_grant: TemporaryBucketGrant) {
    return { hasUnconditionalGrant: false, uniformBucketLevelAccess: true };
  }
  async ensureOwnedBucketTransferGrant(_grant: TemporaryBucketGrant, _title: string, _expression: string) {}
  async removeOwnedBucketTransferGrant(_grant: TemporaryBucketGrant, _title: string, _expression: string) {}

  readonly jobRuns: RunJobExecutionInput[] = [];
  private readonly successfulBackups: { projectId: string; nativeName: string; id: string; type: string }[] = [];
  readonly databaseBackupDeletes: DatabaseBackupDeleteExecutionInput[] = [];
  readonly databaseBackups: DatabaseBackupExecutionInput[] = [];
  readonly databaseRestores: DatabaseRestoreExecutionInput[] = [];
  readonly databaseOperations: DatabaseOperationExecutionInput[] = [];
  readonly databaseClones: DatabaseCloneExecutionInput[] = [];
  readonly secretRotations: Array<Omit<ExternalSecretRotateInput, 'secretValue'> & { version: string }> = [];

  private readonly jobResults = new Map<string, RunJobExecutionResult>();
  private readonly failures = new Map<string, string>();
  private backupCounter = 0;
  private readonly backupIds = new Map<string, number>();
  private secretCounters = new Map<string, number>();

  setJobResult(nativeName: string, result: RunJobExecutionResult): void {
    this.jobResults.set(nativeName, structuredClone(result));
  }

  setFailure(key: string, message: string): void {
    this.failures.set(key, message);
  }

  clearFailure(key: string): void {
    this.failures.delete(key);
  }

  readonly submissionErrors = new Map<string, Error>();
  readonly snapshots = new Map<string, CloudSqlOperationSnapshot | Error>();

  async getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot> {
    const snapshot = this.snapshots.get(handle.operationName);
    if (snapshot instanceof Error) throw snapshot;
    return snapshot ?? { status: 'DONE', handle, errors: [] };
  }

  private async runFakeStep(
    context: DurableDatabaseExecutionContext,
    input: { operationId: string },
    projectId: string,
    submit: () => void,
    failure?: string,
  ) {
    return context.runCloudSqlStep('primary', {
      submit: async () => {
        submit();
        if (failure) throw new CloudSqlSubmissionRejectedError(failure);
        const submissionError = this.submissionErrors.get(input.operationId);
        if (submissionError) throw submissionError;
        return { projectId, operationName: input.operationId };
      },
    });
  }

  async executeDatabaseOperation(input: DatabaseOperationExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseOperationExecutionResult> {
    const failure = this.failures.get(`${input.operationType}:${input.nativeName}`) ??
      this.failures.get(input.operationType);
    await this.runFakeStep(context, input, input.projectId, () => {
      this.databaseOperations.push(structuredClone(input));
    }, failure);

    return { logs: [`Completed ${input.operationType.slice(3)} for Cloud SQL instance "${input.nativeName}".`] };
  }

  async runJob(input: RunJobExecutionInput): Promise<RunJobExecutionResult> {
    this.jobRuns.push(structuredClone(input));
    const failure = this.failures.get(`job_run:${input.nativeName}`) ?? this.failures.get('job_run');
    if (failure) throw new Error(failure);

    const override = this.jobResults.get(input.nativeName);
    if (override) {
      return structuredClone(override);
    }

    const argsSummary = input.args.length > 0 ? ` with args [${input.args.join(', ')}]` : '';
    const executionName = `${input.nativeName}-exec-${this.jobRuns.length}`;
    return {
      exitCode: 0,
      executionName,
      logs: [
        `[${executionName}] Starting ${input.ownership} Job "${input.nativeName}" in ${input.projectId}/${input.region}${argsSummary}`,
        `[${executionName}] Execution completed with exit code 0.`,
      ],
    };
  }

  async listDatabaseBackups(projectId: string, instanceName: string): Promise<CloudSqlBackupSummary[]> {
    return this.successfulBackups
      .filter(backup => backup.projectId === projectId && backup.nativeName === instanceName)
      .map(({ id, type }) => ({ id, status: 'SUCCESSFUL', type }));
  }

  /** Test helper: seeds a Cloud SQL backup run that Soldeck did not create (for example an AUTOMATED one). */
  addDatabaseBackup(projectId: string, nativeName: string, id: string, type: 'ON_DEMAND' | 'AUTOMATED' = 'ON_DEMAND'): void {
    this.successfulBackups.push({ projectId, nativeName, id, type });
  }

  async deleteDatabaseBackup(
    input: DatabaseBackupDeleteExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupDeleteExecutionResult> {
    const find = () => this.successfulBackups.findIndex(backup =>
      backup.projectId === input.projectId && backup.nativeName === input.nativeName && backup.id === input.externalBackupId);
    const failure = this.failures.get(`db_backup_delete:${input.nativeName}`) ?? this.failures.get('db_backup_delete');
    try {
      await context.runCloudSqlStep('primary', {
        prepare: async () => {
          const index = find();
          if (index < 0) throw new DatabaseBackupNotFoundError(input.externalBackupId);
          assertDeletableBackupType(input.externalBackupId, this.successfulBackups[index].type);
        },
        submit: async () => {
          this.databaseBackupDeletes.push(structuredClone(input));
          if (failure) throw new CloudSqlSubmissionRejectedError(failure);
          const submissionError = this.submissionErrors.get(input.operationId);
          if (submissionError) throw submissionError;
          const index = find();
          if (index < 0) throw new DatabaseBackupNotFoundError(input.externalBackupId);
          this.successfulBackups.splice(index, 1);
          return { projectId: input.projectId, operationName: input.operationId };
        },
      });
    } catch (error) {
      if (error instanceof DatabaseBackupNotFoundError) {
        return { alreadyDeleted: true, logs: [backupAlreadyDeletedLog(input)] };
      }
      throw error;
    }
    return {
      alreadyDeleted: false,
      logs: [`Deleted on-demand Cloud SQL backup ${input.externalBackupId} on ${input.projectId}/${input.nativeName}.`],
    };
  }

  async createDatabaseBackup(input: DatabaseBackupExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseBackupExecutionResult> {
    const failure = this.failures.get(`db_backup:${input.nativeName}`) ?? this.failures.get('db_backup');
    await this.runFakeStep(context, input, input.projectId, () => {
      this.databaseBackups.push(structuredClone(input));
    }, failure);

    let backupId = this.backupIds.get(input.operationId);
    if (!backupId) {
      backupId = ++this.backupCounter;
      this.backupIds.set(input.operationId, backupId);
      this.successfulBackups.push({ projectId: input.projectId, nativeName: input.nativeName, id: String(backupId), type: 'ON_DEMAND' });
    }
    const externalBackupId = String(backupId);
    const sizeBytes = 1024 * 1024 * (128 + backupId);
    return {
      externalBackupId,
      sizeBytes,
      logs: [
        `Requested Cloud SQL backup for ${input.ownership} Database "${input.nativeName}" in ${input.projectId}/${input.region}.`,
        `Backup "${externalBackupId}" completed (${sizeBytes} bytes).`,
      ],
    };
  }

  async restoreDatabaseBackup(input: DatabaseRestoreExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseRestoreExecutionResult> {
    const failure =
      this.failures.get(`db_restore:${input.targetNativeName}`) ?? this.failures.get('db_restore');
    await this.runFakeStep(context, input, input.projectId, () => {
      this.databaseRestores.push(structuredClone(input));
    }, failure);

    return {
      restoredAt: new Date().toISOString(),
      logs: [
        `Restoring Database "${input.targetNativeName}" in Environment "${input.targetEnvironmentName}" from backup "${input.externalBackupId}".`,
        `Database "${input.targetNativeName}" restore completed successfully.`,
      ],
    };
  }

  async cloneDatabase(input: DatabaseCloneExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseCloneExecutionResult> {
    const failure =
      this.failures.get(`db_clone:${input.targetNativeName}`) ?? this.failures.get('db_clone');
    await this.runFakeStep(context, input, input.sourceProjectId, () => {
      this.databaseClones.push(structuredClone(input));
    }, failure);

    const progress = {
      ...(input.pointInTime ? { pointInTime: input.pointInTime } : {}),
      created: true as const,
      clonedAt: new Date().toISOString(),
      ownershipLabelCleanup: 'not_needed' as const,
      warnings: [],
      storageGrowthLimitGb: input.storageGrowthLimitGb ?? defaultDiskGrowthLimitGb(10),
    };
    await context.recordProgress(progress, []);
    return {
      ...progress,
      logs: [
        `Cloning ${input.sourceOwnership} Database "${input.sourceNativeName}" (${input.sourceProjectId}/${input.sourceRegion}) into "${input.targetNativeName}" (${input.targetProjectId}/${input.targetRegion}).`,
        `Database clone into Environment "${input.targetEnvironmentName}" completed successfully.`,
      ],
    };
  }

  private readonly serviceTraffic = new Map<string, LiveServiceTrafficSnapshot>();
  private readonly trafficOperations = new Map<string, number>();
  trafficPollDeferrals = 0;
  trafficLoseSubmission = false;
  trafficSkipMutation = false;
  trafficEtagConflict = false;

  seedServiceTraffic(projectId: string, region: string, nativeName: string, snapshot: LiveServiceTrafficSnapshot) {
    this.serviceTraffic.set(JSON.stringify([projectId, region, nativeName]), structuredClone(snapshot));
  }

  async readServiceTrafficState(projectId: string, region: string, nativeName: string): Promise<LiveServiceTrafficSnapshot> {
    const snapshot = this.serviceTraffic.get(JSON.stringify([projectId, region, nativeName]));
    if (!snapshot) throw new InvalidOperationError('Cloud Run Service not found.');
    return structuredClone(snapshot);
  }

  async pollCloudRunOperation(handle: CloudRunOperationHandle) {
    const remaining = this.trafficOperations.get(handle.operationName);
    if (remaining === undefined) return { done: true, error: 'Cloud Run operation not found.' };
    if (remaining === 0) return { done: true };
    this.trafficOperations.set(handle.operationName, remaining - 1);
    return { done: false };
  }

  async updateServiceTraffic(input: ServiceTrafficExecutionInput, context: DurableServiceTrafficExecutionContext): Promise<ServiceTrafficExecutionResult> {
    const { projectId, region, nativeName } = input;
    const read = () => this.readServiceTrafficState(projectId, region, nativeName);
    const { previousTraffic, snapshot } = await context.runCloudRunTrafficStep('service-traffic', {
      prepare: async () => prepareServiceTraffic(input, await read()),
      submit: async ({ finalTraffic, etag }) => {
        const live = await read();
        const failure = this.failures.get(`${input.operationType}:${nativeName}`) ?? this.failures.get(input.operationType);
        if (failure) throw new InvalidOperationError(failure);
        if (this.trafficEtagConflict || live.etag !== etag) throw new InvalidOperationError('Cloud Run Service etag changed.');
        if (!this.trafficSkipMutation) {
          this.seedServiceTraffic(projectId, region, nativeName, {
            ...live, etag: `updated-${input.operationId}`, reconciling: false, desiredTraffic: finalTraffic, effectiveTraffic: finalTraffic,
          });
        }
        if (this.trafficLoseSubmission) throw new OperationSubmissionUnknownError('Cloud Run submission outcome is unknown.');
        this.trafficOperations.set(input.operationId, this.trafficPollDeferrals);
        return { projectId, operationName: input.operationId };
      },
      verifySettled: async ({ finalTraffic }) => {
        const live = await read();
        if (live.reconciling) throw new OperationDeferredError('Cloud Run Service is still reconciling.', { state: 'postprocessing' });
        if (!settledServiceTrafficMatches(finalTraffic, live)) {
          throw new InvalidOperationError('Cloud Run traffic did not settle at the requested allocations.');
        }
        return live;
      },
    });
    return { previousTraffic, effectiveTraffic: snapshot.effectiveTraffic, desiredTraffic: snapshot.desiredTraffic,
      etag: snapshot.etag, logs: [`Verified traffic on "${nativeName}".`] };
  }

  async addExternalSecretVersion(input: ExternalSecretRotateInput): Promise<ExternalSecretRotateResult> {
    const failure =
      this.failures.get(`external_secret_rotate:${input.nativeName}`) ??
      this.failures.get('external_secret_rotate');
    if (failure) throw new Error(failure);

    const key = `${input.organizationId}/${input.projectId}/${input.nativeName}`;
    const next = (this.secretCounters.get(key) ?? 0) + 1;
    this.secretCounters.set(key, next);
    const version = String(next);
    this.secretRotations.push({
      organizationId: input.organizationId,
      externalResourceId: input.externalResourceId,
      nativeName: input.nativeName,
      projectId: input.projectId,
      version,
    });
    return { version };
  }
}

export class UnconfiguredDay2OperationsAdapter implements Day2OperationsPort {
  async inspectExternalReplica(): Promise<string> {
    return this.unconfigured('inspectExternalReplica');
  }

  async inspectBucketTransferGrant(_grant: TemporaryBucketGrant) {
    return { hasUnconditionalGrant: false, uniformBucketLevelAccess: true };
  }
  async ensureOwnedBucketTransferGrant(_grant: TemporaryBucketGrant, _title: string, _expression: string) {}
  async removeOwnedBucketTransferGrant(_grant: TemporaryBucketGrant, _title: string, _expression: string) {}

  private unconfigured(action: string): never {
    throw new Error(
      `GCP Day-2 Operations adapter (${action}) is not configured yet (scheduled in Ticket 11). Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.`,
    );
  }

  async getCloudSqlOperation(): Promise<CloudSqlOperationSnapshot> {
    this.unconfigured('getCloudSqlOperation');
  }

  async executeDatabaseOperation(_input: DatabaseOperationExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseOperationExecutionResult> {
    await context.runCloudSqlStep('primary', { submit: async () => {
      throw new CloudSqlSubmissionRejectedError('Cloud SQL adapter is not configured.');
    } });
    return this.unconfigured('executeDatabaseOperation');
  }

  async runJob(): Promise<RunJobExecutionResult> {
    this.unconfigured('runJob');
  }

  async listDatabaseBackups(): Promise<CloudSqlBackupSummary[]> {
    this.unconfigured('listDatabaseBackups');
  }

  async createDatabaseBackup(_input: DatabaseBackupExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseBackupExecutionResult> {
    await context.runCloudSqlStep('primary', { submit: async () => {
      throw new CloudSqlSubmissionRejectedError('Cloud SQL adapter is not configured.');
    } });
    return this.unconfigured('createDatabaseBackup');
  }

  async restoreDatabaseBackup(_input: DatabaseRestoreExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseRestoreExecutionResult> {
    await context.runCloudSqlStep('primary', { submit: async () => {
      throw new CloudSqlSubmissionRejectedError('Cloud SQL adapter is not configured.');
    } });
    return this.unconfigured('restoreDatabaseBackup');
  }

  async deleteDatabaseBackup(_input: DatabaseBackupDeleteExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseBackupDeleteExecutionResult> {
    await context.runCloudSqlStep('primary', { submit: async () => {
      throw new CloudSqlSubmissionRejectedError('Cloud SQL adapter is not configured.');
    } });
    return this.unconfigured('deleteDatabaseBackup');
  }

  async cloneDatabase(_input: DatabaseCloneExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseCloneExecutionResult> {
    await context.runCloudSqlStep('primary', { submit: async () => {
      throw new CloudSqlSubmissionRejectedError('Cloud SQL adapter is not configured.');
    } });
    return this.unconfigured('cloneDatabase');
  }

  async addExternalSecretVersion(): Promise<ExternalSecretRotateResult> {
    this.unconfigured('addExternalSecretVersion');
  }
}
