// The project cost scan and the check after a teardown that nothing Soldeck made is left.
import {
  type CloudAuditContext,
  type CloudAuditItem,
  type CloudAuditPort,
  type PostTeardownAuditContext,
  estimateScannedCost,
} from '@soldeck/core';
import { type ScannedGcpResource, isSoldeckManaged, SOLDECK_ENV_LABEL } from './gcp-resource-shapes';
import { type GcpOpsAdapterOptions, GcpUserTokenProvider } from './gcp-token-provider';
import { scanCompleteProjectResources } from './gcp-project-inventory';

/** From the bundled price table (docs/adr/0011); undefined for what is charged only by use or has no list price. */
function estimateMonthlyUsd(resource: ScannedGcpResource): number | undefined {
  return estimateScannedCost(resource).monthlyUsd;
}

/** The item's note, followed by why it has no amount when it has a fixed charge Soldeck cannot price. */
function withCostNote(resource: ScannedGcpResource, notes?: string): { notes?: string } {
  const reason = estimateScannedCost(resource).unpricedReason;
  const text = [notes, reason].filter(Boolean).join(' ');
  return text ? { notes: text } : {};
}

export class GcpCloudAuditAdapter implements CloudAuditPort {
  private readonly tokenProvider: GcpUserTokenProvider;
  private readonly cleanupOptions: Pick<GcpOpsAdapterOptions, 'pollIntervalMs' | 'maxPollAttempts' | 'stateBucket'>;
  private readonly stateBucketFor?: GcpOpsAdapterOptions['stateBucketFor'];

  constructor(options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
    this.stateBucketFor = options.stateBucketFor;
    const resolvedStateBucket = options.stateBucket?.trim() || undefined;
    this.cleanupOptions = {
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.maxPollAttempts !== undefined ? { maxPollAttempts: options.maxPollAttempts } : {}),
      ...(resolvedStateBucket ? { stateBucket: resolvedStateBucket } : {}),
    };
  }

  async auditCloudTarget(context: Readonly<CloudAuditContext>): Promise<CloudAuditItem[]> {
    const scanned = await scanCompleteProjectResources(
      this.tokenProvider,
      context.projectId,
      context.defaultRegion,
      context.signal,
    );

    const managedIndex = new Map(
      context.managedResources.map(resource => [`${resource.resourceType}:${resource.name}`, resource]),
    );
    const seenManagedKeys = new Set<string>();

    const items: CloudAuditItem[] = [];

    for (const resource of scanned) {
      const managed = isSoldeckManaged(resource.labels);
      const billable = resource.resourceType !== 'secret' && resource.status !== 'suspended';

      if (managed) {
        const key = `${resource.resourceType}:${resource.nativeName}`;
        seenManagedKeys.add(key);
        const tracked = managedIndex.get(key);
        const envId = resource.labels[SOLDECK_ENV_LABEL] ?? tracked?.environmentId ?? null;
        const isOrphan = !tracked;
        const isFailed = tracked?.status === 'failed';

        items.push({
          resourceType: resource.resourceType,
          nativeName: resource.nativeName,
          region: resource.region,
          ownership: 'managed',
          billable,
          driftOrOrphan: isOrphan || isFailed,
          estimatedMonthlyUsd: estimateMonthlyUsd(resource),
          environmentId: envId,
          ...withCostNote(resource, isOrphan
            ? 'Labeled managed-by=soldeck in GCP but not tracked as an active Managed Resource in Soldeck (potential orphan).'
            : isFailed
              ? 'Managed Resource is in failed state and may have partial drift.'
              : undefined),
        });
      } else {
        items.push({
          resourceType: resource.resourceType,
          nativeName: resource.nativeName,
          region: resource.region,
          ownership: 'external',
          billable,
          driftOrOrphan: false,
          estimatedMonthlyUsd: estimateMonthlyUsd(resource),
          environmentId: null,
          ...withCostNote(resource),
        });
      }
    }

    for (const tracked of context.managedResources) {
      // The scan lists no topics or alerts, so neither is ever reported as missing from it.
      if (tracked.resourceType === 'topic' || tracked.resourceType === 'alert') continue;
      const key = `${tracked.resourceType}:${tracked.name}`;
      if (!seenManagedKeys.has(key) && tracked.status !== 'destroyed') {
        items.push({
          resourceType: tracked.resourceType,
          nativeName: tracked.name,
          region: context.defaultRegion,
          ownership: 'managed',
          billable: false,
          driftOrOrphan: true,
          estimatedMonthlyUsd: 0,
          environmentId: tracked.environmentId,
          notes: 'Tracked as a Managed Resource in Soldeck but not found in live GCP scan (drift).',
        });
      }
    }

    return items;
  }

  async auditEnvironmentPostTeardown(
    context: Readonly<PostTeardownAuditContext>,
  ): Promise<CloudAuditItem[]> {
    const scanned = await scanCompleteProjectResources(this.tokenProvider, context.projectId, context.region, context.signal);
    const destroyedKeys = new Set(
      context.destroyedResources.map(resource => `${resource.resourceType}:${resource.name}`),
    );

    const remaining: CloudAuditItem[] = [];
    for (const resource of scanned) {
      if (!isSoldeckManaged(resource.labels)) {
        continue;
      }
      const matchesEnvLabel = resource.labels[SOLDECK_ENV_LABEL] === context.environmentId;
      const matchesDestroyedManaged =
        destroyedKeys.has(`${resource.resourceType}:${resource.nativeName}`);

      if (!matchesEnvLabel && !matchesDestroyedManaged) {
        continue;
      }

      remaining.push({
        resourceType: resource.resourceType,
        nativeName: resource.nativeName,
        region: resource.region,
        ownership: 'managed',
        billable: resource.resourceType !== 'secret' && resource.status !== 'suspended',
        driftOrOrphan: true,
        estimatedMonthlyUsd: estimateMonthlyUsd(resource),
        environmentId: context.environmentId,
        ...withCostNote(resource, `Resource still exists in GCP after Environment "${context.environmentName}" teardown.`),
      });
    }

    return remaining;
  }

  async cleanupEnvironmentArtifacts(
    context: Parameters<CloudAuditPort['cleanupEnvironmentArtifacts']>[0],
  ): ReturnType<CloudAuditPort['cleanupEnvironmentArtifacts']> {
    const { cleanupGcpEnvironmentArtifacts } = await import('./teardown-artifact-cleanup');
    // The Environment's objects are removed from its own project's recorded state bucket. The bucket itself is never deleted.
    const stateBucket = this.cleanupOptions.stateBucket ?? (context.stateObjects && this.stateBucketFor
      ? await this.stateBucketFor(context).catch(() => null) ?? undefined
      : undefined);
    return cleanupGcpEnvironmentArtifacts(this.tokenProvider, context, {
      ...this.cleanupOptions, ...(stateBucket ? { stateBucket } : {}),
    });
  }
}
