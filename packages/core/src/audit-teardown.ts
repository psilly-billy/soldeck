import type { ProtectionTier } from './applications';
import type { CloudSqlInstanceDeletion } from './database-deletion';
import { InvalidConfirmationError } from './managed-resources';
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
  remainingBillableCount: number;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface CloudAuditManagedResourceInput {
  id: string;
  environmentId: string;
  resourceType: ManageableResourceType;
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
    resourceType: ManageableResourceType;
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
    throw new Error('Invalid Soldeck Organization or Environment ID.');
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
  resourceType: ManageableResourceType;
  name: string;
  spec: Record<string, unknown>;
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
  /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
}

type TeardownPlanIdentity = Readonly<Pick<TeardownSavedPlan, 'planRef' | 'planDigest'>>;

export interface EnvironmentDestroyPort {
  planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>): Promise<TeardownSavedPlan>;
  verifyEnvironmentDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity): Promise<void>;
  destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: TeardownPlanIdentity): Promise<EnvironmentDestroyResult>;
  reconcileEnvironmentDestroy?(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity):
    Promise<{ outcome: 'applied' } | { outcome: 'recovery_required'; reason: string }>;
}

export class CloudAuditNotFound extends Error {}
export class TeardownNotFound extends Error {}
export class TeardownInvalidStateError extends Error {}
export class TeardownInvalidPlanConfirmationError extends InvalidConfirmationError {}

export class TeardownNetworkDelayError extends Error {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds = 20 * 60, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TeardownNetworkDelayError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function buildDestroyPreview(
  environmentName: string,
  resources: readonly { resourceType: ManageableResourceType; name: string; status: string }[],
): string {
  const header = `Environment teardown inventory summary for "${environmentName}"`;
  const lines = resources.map(
    resource => `- ${resource.resourceType} ${resource.name} (status: ${resource.status})`,
  );
  const summary = `Managed Resources listed: ${resources.length}. Teardown also destroys supporting infrastructure, including networking and service accounts. It empties and deletes Managed Cloud Storage buckets (force_destroy = true). Existing GCP resources in this project will not be touched.`;
  return [header, ...(lines.length > 0 ? lines : ['(No Managed Resources currently provisioned in this Environment.)']), summary].join('\n');
}

export class FakeCloudAuditAdapter implements CloudAuditPort {
  private readonly targetItems = new Map<string, CloudAuditItem[]>();
  private readonly targetFailures = new Map<string, string>();
  private readonly postTeardownItems = new Map<string, CloudAuditItem[]>();
  private readonly postTeardownFailures = new Map<string, string>();
  private readonly artifactCleanupResults = new Map<string, TeardownArtifactCleanupResult>();
  private readonly artifactCleanupFailures = new Map<string, string>();
  readonly targetAuditCalls: string[] = [];
  readonly postTeardownAuditCalls: string[] = [];
  readonly artifactCleanupCalls: Omit<TeardownArtifactCleanupContext, 'signal'>[] = [];

  setTargetAuditItems(
    target: { organizationId: string; id: string },
    items: readonly CloudAuditItem[],
  ): void {
    this.targetItems.set(this.key(target.organizationId, target.id), structuredClone([...items]));
  }

  setTargetFailure(
    target: { organizationId: string; id: string },
    message: string | null,
  ): void {
    const key = this.key(target.organizationId, target.id);
    if (message === null) {
      this.targetFailures.delete(key);
    } else {
      this.targetFailures.set(key, message);
    }
  }

  setPostTeardownItems(
    environment: { organizationId: string; id: string },
    items: readonly CloudAuditItem[],
  ): void {
    this.postTeardownItems.set(this.key(environment.organizationId, environment.id), structuredClone([...items]));
  }

  setPostTeardownFailure(
    environment: { organizationId: string; id: string },
    message: string | null,
  ): void {
    const key = this.key(environment.organizationId, environment.id);
    if (message === null) {
      this.postTeardownFailures.delete(key);
    } else {
      this.postTeardownFailures.set(key, message);
    }
  }

  setArtifactCleanupResult(
    environment: { organizationId: string; id: string },
    result: TeardownArtifactCleanupResult | null,
  ): void {
    const key = this.key(environment.organizationId, environment.id);
    if (result === null) {
      this.artifactCleanupResults.delete(key);
    } else {
      this.artifactCleanupResults.set(key, structuredClone(result));
    }
  }

  setArtifactCleanupFailure(
    environment: { organizationId: string; id: string },
    message: string | null,
  ): void {
    const key = this.key(environment.organizationId, environment.id);
    if (message === null) {
      this.artifactCleanupFailures.delete(key);
    } else {
      this.artifactCleanupFailures.set(key, message);
    }
  }

  async auditCloudTarget(context: Readonly<CloudAuditContext>): Promise<CloudAuditItem[]> {
    const key = this.key(context.organizationId, context.cloudTargetId);
    this.targetAuditCalls.push(key);
    const failure = this.targetFailures.get(key);
    if (failure) {
      throw new Error(failure);
    }
    const configured = this.targetItems.get(key);
    if (configured) {
      return structuredClone(configured);
    }

    const managedItems: CloudAuditItem[] = context.managedResources.map(resource => ({
      resourceType: resource.resourceType,
      nativeName: resource.name,
      region: context.defaultRegion,
      ownership: 'managed',
      billable: resource.resourceType !== 'secret',
      driftOrOrphan: resource.status === 'failed',
      estimatedMonthlyUsd: resource.resourceType === 'database' ? 45 : resource.resourceType === 'service' ? 12 : 2,
      environmentId: resource.environmentId,
      notes: resource.status === 'failed' ? 'Managed Resource is in failed state and may have partial drift.' : undefined,
    }));

    const externalItems: CloudAuditItem[] = context.externalResources.map(resource => ({
      resourceType: resource.resourceType,
      nativeName: resource.nativeName,
      region: resource.region,
      ownership: 'external',
      billable: resource.resourceType !== 'secret',
      driftOrOrphan: false,
      estimatedMonthlyUsd: resource.resourceType === 'database' ? 60 : resource.resourceType === 'service' ? 18 : 5,
      environmentId: null,
      notes: 'Exists in GCP and is not managed by Soldeck.',
    }));

    return [...managedItems, ...externalItems];
  }

  async auditEnvironmentPostTeardown(context: Readonly<PostTeardownAuditContext>): Promise<CloudAuditItem[]> {
    const key = this.key(context.organizationId, context.environmentId);
    this.postTeardownAuditCalls.push(key);
    const failure = this.postTeardownFailures.get(key);
    if (failure) {
      throw new Error(failure);
    }
    const configured = this.postTeardownItems.get(key);
    return structuredClone(configured ?? []);
  }

  async cleanupEnvironmentArtifacts(
    context: Readonly<TeardownArtifactCleanupContext>,
  ): Promise<TeardownArtifactCleanupResult> {
    context.signal?.throwIfAborted();
    const { signal: _signal, ...recorded } = context;
    this.artifactCleanupCalls.push(structuredClone(recorded));
    const key = this.key(context.organizationId, context.environmentId);
    const failure = this.artifactCleanupFailures.get(key);
    if (failure) {
      throw new Error(failure);
    }
    const configured = this.artifactCleanupResults.get(key);
    if (configured) {
      return structuredClone(configured);
    }

    const referenced = new Set(context.referencedImageDigests);
    const seenKept = new Set<string>();
    const leftoverItems: CloudAuditItem[] = [];
    let removedCount = context.sourceArchives.length + (context.stateObjects?.exactObjects.length ?? 0);

    for (const image of context.images) {
      removedCount += 1; // tag removed
      if (!image.digest) continue;
      const digestRef = formatArtifactRegistryDigestRef({ ...image, digest: image.digest });
      if (referenced.has(digestRef)) {
        if (!seenKept.has(digestRef)) {
          seenKept.add(digestRef);
          leftoverItems.push({
            resourceType: image.resourceType,
            artifactKind: 'image',
            nativeName: digestRef,
            region: image.region,
            ownership: 'managed',
            billable: false,
            driftOrOrphan: false,
            environmentId: context.environmentId,
            notes: 'Kept: Artifact Registry image digest is still referenced by another Environment deployment.',
          });
        }
      } else {
        removedCount += 1; // version removed
      }
    }

    return { removedCount, leftoverItems };
  }

  private key(organizationId: string, resourceId: string): string {
    return `${organizationId}/${resourceId}`;
  }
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

export class FakeEnvironmentDestroyAdapter implements EnvironmentDestroyPort {
  private readonly failures = new Map<string, { message: string; applied: boolean }>();
  private readonly plans = new Map<string, {
    teardownId: string;
    digest: string;
    phase: 'planned' | 'interrupted' | 'applied';
  }>();
  private sequence = 0;
  verificationFailure: string | null = null;
  readonly destroyCalls: EnvironmentDestroyContext[] = [];

  async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>): Promise<TeardownSavedPlan> {
    context.signal?.throwIfAborted();
    const suffix = (++this.sequence).toString(16).padStart(12, '0');
    const planRef = `00000000-0000-4000-8000-${suffix}`;
    const planDigest = `fake-destroy-${context.teardownId}-${suffix}`;
    this.plans.set(planRef, { teardownId: context.teardownId, digest: planDigest, phase: 'planned' });
    return {
      planRef,
      planDigest,
      preview: buildDestroyPreview(context.environmentName,
        context.managedResources.map(resource => ({ ...resource, status: 'planned for deletion' }))),
    };
  }

  private savedPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity) {
    context.signal?.throwIfAborted();
    const saved = this.plans.get(plan.planRef);
    if (saved?.teardownId !== context.teardownId || saved.digest !== plan.planDigest) {
      throw new Error('Saved destroy plan failed integrity verification.');
    }
    if (this.verificationFailure) throw new Error(this.verificationFailure);
    return saved;
  }

  async verifyEnvironmentDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity) {
    if (this.savedPlan(context, plan).phase !== 'planned') {
      throw new Error('Destruction already started with this saved plan. Recovery is required.');
    }
  }

  async reconcileEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlanIdentity) {
    return this.savedPlan(context, plan).phase === 'applied'
      ? { outcome: 'applied' as const }
      : { outcome: 'recovery_required' as const, reason: 'Destruction could not be verified. Create a fresh plan.' };
  }

  setFailure(
    environment: { organizationId: string; id: string },
    message: string | null,
    { applied = false } = {},
  ): void {
    const key = `${environment.organizationId}/${environment.id}`;
    if (message === null) {
      this.failures.delete(key);
    } else {
      this.failures.set(key, { message, applied });
    }
  }

  async destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: TeardownPlanIdentity): Promise<EnvironmentDestroyResult> {
    const saved = plan ? this.savedPlan(context, plan) : undefined;
    if (saved && saved.phase !== 'planned') {
      throw new Error('Destruction already started with this saved plan. Recovery is required.');
    }
    const { signal, ...details } = context;
    signal?.throwIfAborted();
    this.destroyCalls.push(structuredClone(details));
    const key = `${context.organizationId}/${context.environmentId}`;
    const failure = this.failures.get(key);
    if (saved) saved.phase = failure && !failure.applied ? 'interrupted' : 'applied';
    if (failure) throw new Error(failure.message);
    const destroyedResourceIds = context.managedResources.map(resource => resource.id);
    const output = `Destroy complete! Resources: ${destroyedResourceIds.length} destroyed in Environment "${context.environmentName}".`;
    return { destroyedResourceIds, output };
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
