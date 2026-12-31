import { teardownPreviewText } from './teardown-preview';
import type { ProtectionTier } from './applications';
import type { CloudSqlInstanceDeletion } from './database-deletion';
import { InvalidConfirmationError, type ManagedResourceType } from './managed-resources';
import type { ManageableResourceType, ResourceOwnership } from './external-resources';

export type CloudAuditStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type EnvironmentTeardownStatus =
  | 'planning'
  | 'recovery_required'
  | 'awaiting_confirmation'
  | 'destroying'
  | 'auditing'
  | 'destroyed'
  | 'failed'
  | 'discarded';

export type CloudAuditArtifactKind = 'image' | 'image_package' | 'source_archive' | 'state_object';

export interface CloudAuditItem {
  resourceType: ManageableResourceType;
  artifactKind?: CloudAuditArtifactKind;
  nativeName: string;
  region: string;
  ownership: ResourceOwnership;
  billable: boolean;
  driftOrOrphan: boolean;
  estimatedMonthlyUsd?: number;
  environmentId?: string | null;
  notes?: string;
}

export interface CloudAuditReport {
  id: string;
  organizationId: string;
  cloudTargetId: string;
  status: CloudAuditStatus;
  items: CloudAuditItem[];
  billableCount: number;
  orphanCount: number;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface EnvironmentTeardownRun {
  id: string;
  organizationId: string;
  environmentId: string;
  status: EnvironmentTeardownStatus;
  planRef?: string | null;
  planDigest?: string | null;
  confirmedPlanDigest?: string | null;
  recoveryReason?: string | null;
  destroyPreview: string | null;
  postAuditItems: CloudAuditItem[];
  /**
   * Billable resources the check after the teardown found still there. Null while no such check ran
   * (the teardown has not reached it, stopped before it, or the check itself failed): then nothing is
   * known about what is left, which is never the same as 0.
   */
  remainingBillableCount: number | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface CloudAuditManagedResourceInput {
  id: string;
  environmentId: string;
  resourceType: ManagedResourceType;
  name: string;
  status: string;
}

export interface CloudAuditExternalResourceInput {
  id: string;
  resourceType: ManageableResourceType;
  nativeName: string;
  region: string;
  status: string;
}

export interface CloudAuditContext {
  organizationId: string;
  cloudTargetId: string;
  projectId: string;
  defaultRegion: string;
  managedResources: readonly CloudAuditManagedResourceInput[];
  externalResources: readonly CloudAuditExternalResourceInput[];
  signal?: AbortSignal;
}

export interface PostTeardownAuditContext {
  organizationId: string;
  environmentId: string;
  environmentName: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  destroyedResources: readonly {
    id: string;
    resourceType: ManagedResourceType;
    name: string;
  }[];
  signal?: AbortSignal;
}

export interface TeardownImageArtifact {
  deploymentId: string;
  resourceType: 'service' | 'job';
  projectId: string;
  region: string;
  repository: string;
  packageName: string;
  tag: string;
  digest?: string;
}

export interface TeardownSourceArchiveArtifact {
  deploymentId: string;
  bucket: string;
  object: string;
  generation?: string;
}

export interface EnvironmentStateArtifactScope {
  organizationId: string;
  environmentId: string;
  projectId: string;
}

export function environmentStatePrefix(
  target: Pick<EnvironmentStateArtifactScope, 'organizationId' | 'environmentId'>,
): string {
  if (![target.organizationId, target.environmentId].every(id => /^[a-zA-Z0-9_-]+$/.test(id))) {
    throw new Error('Invalid Soldeck record scope or Environment ID.');
  }
  return `soldeck/${target.organizationId}/${target.environmentId}`;
}

export function environmentBackendStateKey(backendPrefix: string): string {
  return `${backendPrefix}/default.tfstate`;
}

export function environmentBackendLockKey(backendPrefix: string): string {
  return `${backendPrefix}/default.tflock`;
}

export function structuralArtifactSegment(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid structural artifact scope.');
  return value;
}

function structuralArtifactScope(scope: EnvironmentStateArtifactScope): string {
  return [scope.organizationId, scope.environmentId, scope.projectId].map(structuralArtifactSegment).join('/');
}

export function structuralPlanScopePrefix(scope: EnvironmentStateArtifactScope): string {
  return `soldeck-artifacts/plans/${structuralArtifactScope(scope)}/`;
}

export function structuralPlanObjectKey(scope: EnvironmentStateArtifactScope, planRef: string): string {
  return `${structuralPlanScopePrefix(scope)}${structuralArtifactSegment(planRef)}`;
}

export function runtimeIamLedgerObjectKey(scope: EnvironmentStateArtifactScope): string {
  return `soldeck-artifacts/iam-ledger/${structuralArtifactScope(scope)}.json`;
}

export interface TeardownStateObjectsTarget {
  /** Exact object paths in the tfstate bucket belonging exclusively to this Environment. */
  exactObjects: readonly string[];
  /** Per-environment prefixes (each ending with `/`) in the tfstate bucket whose objects belong exclusively to this Environment. */
  prefixes: readonly string[];
}

/** Where the records of the services added from Google Cloud to one Environment live in the state bucket. */
export function adoptedServicesStatePrefix(
  target: Pick<EnvironmentStateArtifactScope, 'organizationId' | 'environmentId'>,
): string {
  return `${environmentStatePrefix(target)}/adopted-services/`;
}

/**
 * `adoptedServices`: also remove the records of services added from Google Cloud. Only for an
 * Environment whose own record is being removed (an Application deletion); a plain teardown keeps
 * them, because those services stay in the Environment.
 */
export function buildTeardownStateObjectsTarget(
  scope: EnvironmentStateArtifactScope,
  options: { adoptedServices?: boolean } = {},
): TeardownStateObjectsTarget {
  const backendPrefix = environmentStatePrefix(scope);
  return {
    exactObjects: [
      environmentBackendStateKey(backendPrefix),
      // The lock goes with the records it protects, whoever took it: this runs only after the teardown
      // has finished, when no resource of the Environment is managed any more, and the records
      // themselves are deleted in the same step (SECURITY.md says so).
      environmentBackendLockKey(backendPrefix),
      runtimeIamLedgerObjectKey(scope),
      // The install marker (see install-identity.ts) goes with the state it describes.
      `${backendPrefix}/install.json`,
      // The records copy (see project-records.ts) lives and dies with the state too.
      `${backendPrefix}/records.json`,
    ],
    prefixes: [
      structuralPlanScopePrefix(scope),
      ...(options.adoptedServices ? [adoptedServicesStatePrefix(scope)] : []),
    ],
  };
}

export interface TeardownArtifactCleanupContext {
  organizationId: string;
  environmentId: string;
  environmentName: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  images: readonly TeardownImageArtifact[];
  sourceArchives: readonly TeardownSourceArchiveArtifact[];
  referencedImageDigests: readonly string[];
  stateObjects?: TeardownStateObjectsTarget;
  signal?: AbortSignal;
}

export interface TeardownArtifactCleanupResult {
  removedCount: number;
  leftoverItems: CloudAuditItem[];
}

export function formatArtifactRegistryPackageRef(artifact: Pick<
  TeardownImageArtifact,
  'region' | 'projectId' | 'repository' | 'packageName'
>): string {
  return `${artifact.region}-docker.pkg.dev/${artifact.projectId}/${artifact.repository}/${artifact.packageName}`;
}

export function formatArtifactRegistryTagRef(artifact: Pick<
  TeardownImageArtifact,
  'region' | 'projectId' | 'repository' | 'packageName' | 'tag'
>): string {
  return `${formatArtifactRegistryPackageRef(artifact)}:${artifact.tag}`;
}

export function formatArtifactRegistryDigestRef(artifact: Pick<
  TeardownImageArtifact,
  'region' | 'projectId' | 'repository' | 'packageName'
> & { digest: string }): string {
  return `${formatArtifactRegistryPackageRef(artifact)}@${artifact.digest}`;
}

export function parseArtifactRegistryDigestRef(value: string): {
  region: string;
  projectId: string;
  repository: string;
  packageName: string;
  digest: string;
} | null {
  const match = /^([a-z0-9-]+)-docker\.pkg\.dev\/([a-z0-9-]+)\/([a-z0-9-]+)\/([a-z0-9][a-z0-9._/-]*)@(sha256:[a-f0-9]{64})$/.exec(value);
  if (!match) return null;
  const [, region, projectId, repository, packageName, digest] = match;
  if (packageName.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return { region, projectId, repository, packageName, digest };
}

export interface CloudAuditPort {
  auditCloudTarget(context: Readonly<CloudAuditContext>): Promise<CloudAuditItem[]>;
  auditEnvironmentPostTeardown(context: Readonly<PostTeardownAuditContext>): Promise<CloudAuditItem[]>;
  cleanupEnvironmentArtifacts(context: Readonly<TeardownArtifactCleanupContext>): Promise<TeardownArtifactCleanupResult>;
}

export interface EnvironmentDestroyResourceInput {
  id: string;
  resourceType: ManagedResourceType;
  name: string;
  spec: Record<string, unknown>;
  /** False for a database Soldeck never recorded as applied (an apply that created it did not finish). */
  applied?: boolean;
}

export interface EnvironmentDestroyContext {
  teardownId: string;
  protectionTier?: ProtectionTier;
  organizationId: string;
  environmentId: string;
  environmentName: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  managedResources: readonly EnvironmentDestroyResourceInput[];
  signal?: AbortSignal;
  /** This install's id: the runner refuses to destroy when the state marker names another install. */
  installId?: string;
  ownPreviousInstallIds?: string[];
  /**
   * This database's instance of the install and since when objects another database of this
   * install wrote may be replaced. With it the runner refuses when another running copy of this
   * install (same install id, another database) wrote the state marker since. Not part of the
   * saved plan's scope.
   */
  instance?: { instanceId: string; replaceOthersBefore: Date | null };
  /**
   * Warnings the user accepted for this work (migration 051). With `copied_database` the runner
   * goes ahead although the state marker names another install. Not part of the saved plan's scope.
   */
  confirmedOverrides?: readonly string[];
  /** The backup choice confirmed for each Cloud SQL instance; the runner refuses to delete one without it. */
  databaseDeletions?: CloudSqlInstanceDeletion[];
  /**
   * Planning may create Soldeck's records bucket when it is missing. False for a destroy preview
   * that waits for approval: it then changes nothing in Google Cloud. Missing means true.
   */
  mayCreateRecordsBucket?: boolean;
}

export interface EnvironmentDestroyResult {
  destroyedResourceIds: string[];
  output: string;
}

export interface TeardownSavedPlan {
  planRef: string;
  planDigest: string;
  preview: string;
}

export interface TeardownRecoveryRequest {
  action: 'reverify_and_resume' | 'replan';
  confirmationText?: string;
  /**
   * The lock ID of OpenTofu's lock on the records that the user confirmed nothing else works under:
   * released first, by exactly that ID (`releaseStateLockByHand`), then the chosen action runs.
   */
  releaseLockId?: string;
  /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
}

export type TeardownPlanIdentity = Readonly<Pick<TeardownSavedPlan, 'planRef' | 'planDigest'>>;

export interface EnvironmentDestroyPort {
  planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>): Promise<TeardownSavedPlan>;
  verifyEnvironmentDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity): Promise<void>;
  destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: TeardownPlanIdentity): Promise<EnvironmentDestroyResult>;
  /** Releases OpenTofu's lock on this environment's records, only while its lock ID is still `lockId`. */
  releaseRecordsLock?(context: Readonly<EnvironmentDestroyContext>, lockId: string): Promise<void>;
  reconcileEnvironmentDestroy?(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity):
    Promise<{ outcome: 'applied' } | { outcome: 'recovery_required'; reason: string }>;
  /**
   * Finishes a teardown that stopped only because Google still held its network: deletes what is
   * left of the approved plan when that is only free network pieces the plan named, then checks as
   * `reconcileEnvironmentDestroy` does. Throws a finishable `TeardownNetworkDelayError` while Google
   * still holds the network; anything else left answers `recovery_required`.
   */
  finishEnvironmentDestroy?(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity):
    Promise<{ outcome: 'applied' } | { outcome: 'recovery_required'; reason: string }>;
}

export class CloudAuditNotFound extends Error {}
export class TeardownNotFound extends Error {}
export class TeardownInvalidStateError extends Error {}
export class TeardownInvalidPlanConfirmationError extends InvalidConfirmationError {}

/**
 * A teardown step Google was too busy to answer (a per-minute quota, HTTP 429, or a brief 5xx), also after
 * the request's own short retries, waits this long and tries the step again, this many times, before the
 * teardown stops and asks the user. The same budget as a plan Google was too busy for.
 */
export const TEARDOWN_GOOGLE_BUSY_RETRIES = 3;
export const TEARDOWN_GOOGLE_BUSY_WAIT_MS = 60_000;

export class TeardownNetworkDelayError extends Error {
  readonly retryAfterSeconds: number;
  /**
   * Only Cloud Run's serverless address held the subnet (no other network refusal), so Google
   * releases it by itself within about two hours.
   */
  readonly serverlessAddress: boolean;
  /**
   * What is left of the approved teardown is only free network pieces it named, so Soldeck may finish
   * it by itself (`TEARDOWN_NETWORK_WAIT_LIMIT_MS`). Set by the destroy runner after reading the records.
   */
  readonly finishable: boolean;

  constructor(message: string, retryAfterSeconds = 20 * 60,
    options?: ErrorOptions & { serverlessAddress?: boolean; finishable?: boolean }) {
    super(message, options);
    this.name = 'TeardownNetworkDelayError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.serverlessAddress = options?.serverlessAddress === true;
    this.finishable = options?.finishable === true;
  }
}

/** True for a `TeardownNetworkDelayError`, also when it crossed a package boundary. */
export function isTeardownNetworkDelay(error: unknown): error is TeardownNetworkDelayError {
  return error instanceof TeardownNetworkDelayError
    || (error instanceof Error && error.name === 'TeardownNetworkDelayError' && 'finishable' in error);
}

/**
 * After the Cloud Run services of an environment are deleted, Google keeps their serverless
 * address in its subnet for one to two hours ("wait 1-2 hours for Cloud Run to release the IP
 * addresses before you delete the subnet",
 * https://cloud.google.com/run/docs/configuring/vpc-direct-vpc, "Troubleshooting: Cannot delete
 * subnet"). A teardown whose
 * remaining pieces are only that free network tries again this often, for at most this long after
 * the first refusal, as part of the same approved teardown; then it falls back to the user.
 */
export const TEARDOWN_NETWORK_RETRY_MS = 10 * 60_000;
export const TEARDOWN_NETWORK_WAIT_LIMIT_MS = 3 * 60 * 60_000;

/** How a teardown that finishes by itself starts its reason (`isTeardownFinishing`). */
export const TEARDOWN_FINISHING_LEAD = 'Everything in this teardown that costs money is deleted.';

/** "14:05 UTC" */
function utcTime(at: Date): string {
  return `${at.toISOString().slice(11, 16)} UTC`;
}

/** What a teardown that waits for Google to release its network says while Soldeck finishes it by itself. */
export function teardownFinishingReason(until: Date): string {
  return `${TEARDOWN_FINISHING_LEAD} Only its private network is left, which is free: Google Cloud keeps an address of the `
    + 'deleted Cloud Run service in it for up to about two hours. Soldeck deletes the network by itself once Google lets go of it, '
    + `trying again every ${TEARDOWN_NETWORK_RETRY_MS / 60_000} minutes until about ${utcTime(until)} while Soldeck runs. `
    + 'You do not need to do anything.';
}

/** The reason when the network was still held at the end of `TEARDOWN_NETWORK_WAIT_LIMIT_MS`. */
export function teardownNetworkGaveUpReason(): string {
  return `Google Cloud still held an address in this environment's private network after ${TEARDOWN_NETWORK_WAIT_LIMIT_MS / 3_600_000} `
    + 'hours, so Soldeck stopped trying by itself. Everything that costs money was already deleted; only the free network is left. '
    + 'Choose "Prepare teardown again" to delete what is left.';
}

/** A teardown in `recovery_required` that Soldeck is finishing by itself: not a failure that needs the user. */
export function isTeardownFinishing(run: Pick<EnvironmentTeardownRun, 'status' | 'recoveryReason'>): boolean {
  return run.status === 'recovery_required' && !!run.recoveryReason?.startsWith(TEARDOWN_FINISHING_LEAD);
}

const PREVIEW_LABELS: Record<ManagedResourceType, string> = {
  service: 'Service', job: 'Job', database: 'Database', secret: 'Secret', bucket: 'Bucket', topic: 'Topic', alert: 'Alert',
};

/**
 * The fake cloud mode's teardown preview: the same wording as the real one (teardown-preview.ts),
 * with no counts it could only have made up.
 */
export function buildDestroyPreview(
  environmentName: string,
  resources: readonly { resourceType: ManagedResourceType; name: string }[],
): string {
  return teardownPreviewText({
    environmentName,
    items: resources.map(resource => ({ label: PREVIEW_LABELS[resource.resourceType], name: resource.name })),
    supporting: null,
  });
}

export class UnconfiguredCloudAuditAdapter implements CloudAuditPort {
  async auditCloudTarget(): Promise<CloudAuditItem[]> {
    throw new Error(
      'GCP project cost scan adapter is not configured yet. Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.',
    );
  }

  async auditEnvironmentPostTeardown(): Promise<CloudAuditItem[]> {
    throw new Error(
      'GCP post-teardown audit adapter is not configured yet. Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.',
    );
  }

  async cleanupEnvironmentArtifacts(): Promise<TeardownArtifactCleanupResult> {
    throw new Error(
      'GCP teardown artifact cleanup adapter is not configured yet. Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.',
    );
  }
}

export class UnconfiguredEnvironmentDestroyAdapter implements EnvironmentDestroyPort {
  async planEnvironmentDestroy(): Promise<TeardownSavedPlan> {
    return this.unconfigured();
  }

  async verifyEnvironmentDestroyPlan(): Promise<void> {
    this.unconfigured();
  }

  async destroyEnvironment(): Promise<EnvironmentDestroyResult> {
    return this.unconfigured();
  }

  private unconfigured(): never {
    throw new Error(
      'OpenTofu Environment destroy adapter is not configured yet. Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.',
    );
  }
}
