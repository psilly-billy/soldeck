/** The fake adapters of ../audit-teardown.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { CloudAuditContext, CloudAuditItem, CloudAuditPort, EnvironmentDestroyContext, EnvironmentDestroyPort, EnvironmentDestroyResult, PostTeardownAuditContext, TeardownArtifactCleanupContext, TeardownArtifactCleanupResult, TeardownPlanIdentity, TeardownSavedPlan } from '../audit-teardown';
import { buildDestroyPreview, formatArtifactRegistryDigestRef } from '../audit-teardown';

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

    // The project scan lists no topics or alerts, as the real one does not.
    const managedItems: CloudAuditItem[] = context.managedResources.flatMap(resource => resource.resourceType === 'topic' || resource.resourceType === 'alert' ? [] : [{
      resourceType: resource.resourceType,
      nativeName: resource.name,
      region: context.defaultRegion,
      ownership: 'managed',
      billable: resource.resourceType !== 'secret',
      driftOrOrphan: resource.status === 'failed',
      estimatedMonthlyUsd: resource.resourceType === 'database' ? 45 : resource.resourceType === 'service' ? 12 : 2,
      environmentId: resource.environmentId,
      notes: resource.status === 'failed' ? 'Managed Resource is in failed state and may have partial drift.' : undefined,
    }]);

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
      preview: buildDestroyPreview(context.environmentName, context.managedResources),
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

  /** Lock IDs the user released through teardown recovery, in order. */
  readonly releasedLocks: string[] = [];

  async releaseRecordsLock(context: Readonly<EnvironmentDestroyContext>, lockId: string) {
    context.signal?.throwIfAborted();
    this.releasedLocks.push(lockId);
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
