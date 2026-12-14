/** The fake adapters of ../external-resources.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { DatabaseDeletionBackup } from '../database-deletion';
import type { CloudTarget } from '../index';
import type { DiscoveredExternalResource, ExternalResource, ExternalResourceDiscoveryPort, ExternalResourceObservation, ExternalResourceScan, GoogleResourceDeletion, GoogleResourceDeletionError, GoogleResourceDeletionOptions, GoogleResourceDeletionPort, GoogleResourceTarget, InventoryCoverage, ObserveResourceOptions } from '../external-resources';
import { EXTERNAL_RESOURCE_TYPES } from '../external-resources';

export type FakeObservationOverride = Partial<
  Pick<ExternalResourceObservation, 'liveStatus' | 'observedAt' | 'revisionsOrExecutions' | 'logs'
    | 'serviceUrl' | 'serviceOverview' | 'revisionsNextPageToken' | 'logFilterRevision' | 'logsUnavailableReason'>
>;

export class FakeExternalResourceDiscoveryAdapter implements ExternalResourceDiscoveryPort {
  private readonly jobRegionsByTarget = new Map<string, Set<string>>();
  private readonly discoveredByTarget = new Map<string, DiscoveredExternalResource[]>();
  private readonly observations = new Map<string, FakeObservationOverride>();
  readonly discoveryCalls: string[] = [];
  readonly observationCalls: string[] = [];

  setDiscoveredResources(
    target: Pick<CloudTarget, 'organizationId' | 'id'>,
    resources: DiscoveredExternalResource[],
  ): void {
    const key = this.targetKey(target);
    this.discoveredByTarget.set(key, structuredClone(resources));
    const knownRegions = this.jobRegionsByTarget.get(key) ?? new Set<string>();
    for (const resource of resources) {
      if (resource.resourceType === 'job') knownRegions.add(resource.region);
    }
    this.jobRegionsByTarget.set(key, knownRegions);
  }

  setObservation(
    target: Pick<CloudTarget, 'organizationId' | 'id'>,
    resource: Pick<DiscoveredExternalResource, 'resourceType' | 'nativeName'> & { region?: string },
    observation: FakeObservationOverride,
  ): void {
    this.observations.set(this.resourceKey(target, resource), structuredClone(observation));
  }

  async discoverExternalResources(target: Readonly<CloudTarget>): Promise<ExternalResourceScan> {
    const key = this.targetKey(target);
    this.discoveryCalls.push(key);
    const resources = structuredClone(this.discoveredByTarget.get(key) ?? []);
    const regions = new Set([target.defaultRegion, ...this.jobRegionsByTarget.get(key) ?? []]);
    // One `*` entry per kind (for `schedule` it stands for every Cloud Scheduler location).
    const coverage: InventoryCoverage[] = EXTERNAL_RESOURCE_TYPES.map(resourceType => ({
      resourceType, scope: '*', status: 'complete', message: null,
      count: resourceType === 'job' ? regions.size : resources.filter(item => item.resourceType === resourceType).length,
    }));
    for (const scope of regions) {
      coverage.push({ resourceType: 'job', scope, status: 'complete', message: null,
        count: resources.filter(item => item.resourceType === 'job' && item.region === scope).length });
    }
    return { resources, coverage };
  }

  async observeExternalResource(
    target: Readonly<CloudTarget>,
    resource: Readonly<ExternalResource>,
    options?: ObserveResourceOptions,
  ): Promise<ExternalResourceObservation> {
    const regionalKey = this.resourceKey(target, resource);
    const fallbackKey = this.resourceKey(target, { resourceType: resource.resourceType, nativeName: resource.nativeName });
    this.observationCalls.push(regionalKey);
    const override = this.observations.get(regionalKey) ?? this.observations.get(fallbackKey);
    const overrideCopy = structuredClone(override);
    const logFilterRevision = overrideCopy?.logFilterRevision ?? options?.logRevisionName;
    return {
      ...overrideCopy,
      ...(logFilterRevision !== undefined ? { logFilterRevision } : {}),
      resourceId: resource.id,
      resourceType: resource.resourceType,
      nativeName: resource.nativeName,
      region: resource.region,
      ownership: 'external',
      liveStatus: override?.liveStatus ?? resource.status,
      observedAt: override?.observedAt ?? new Date().toISOString(),
      consoleUrl: resource.consoleUrl,
      revisionsOrExecutions: overrideCopy?.revisionsOrExecutions ?? [],
      logs: overrideCopy?.logs ?? [],
    };
  }

  private targetKey(target: Pick<CloudTarget, 'organizationId' | 'id'>): string {
    return `${target.organizationId}/${target.id}`;
  }

  private resourceKey(
    target: Pick<CloudTarget, 'organizationId' | 'id'>,
    resource: Pick<DiscoveredExternalResource, 'resourceType' | 'nativeName'> & { region?: string },
  ): string {
    return resource.region
      ? `${this.targetKey(target)}/${resource.resourceType}/${resource.region}/${resource.nativeName}`
      : `${this.targetKey(target)}/${resource.resourceType}/${resource.nativeName}`;
  }
}

/** In-memory adapter for tests and SOLDECK_USE_FAKE_CLOUD. */
export class FakeGoogleResourceDeletionAdapter implements GoogleResourceDeletionPort {
  readonly calls: Array<GoogleResourceTarget & { backup?: DatabaseDeletionBackup; replicaOf?: string | null }> = [];
  /** Errors thrown by the next calls, first in first out. */
  readonly failures: GoogleResourceDeletionError[] = [];
  /** Names Google no longer has. */
  readonly gone = new Set<string>();

  async deleteResourceInGoogleAsUser(target: GoogleResourceTarget, options: GoogleResourceDeletionOptions = {}): Promise<GoogleResourceDeletion> {
    options.signal?.throwIfAborted();
    this.calls.push({
      ...target,
      ...(options.backup ? { backup: options.backup } : {}),
      ...(options.replicaOf ? { replicaOf: options.replicaOf } : {}),
    });
    const failure = this.failures.shift();
    if (failure) throw failure;
    if (this.gone.has(target.nativeName)) return { alreadyGone: true, logs: [`${target.nativeName} was already deleted.`] };
    this.gone.add(target.nativeName);
    return { alreadyGone: false, logs: [`Deleted ${target.nativeName}.`] };
  }
}
