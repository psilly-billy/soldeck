// Reading everything a project holds (the project map, discovery and the cost scan): the listings per
// kind and region, what each listing covered, Cloud Scheduler jobs and buckets that hold Soldeck state.
import { type InventoryCoverage, type ScheduleMetadata, scheduleRunJobTarget } from '@soldeck/core';
import { GcpCredentialsError } from './gcp-user-credentials';
import { SOLDECK_STATE_OBJECT_PREFIXES } from '../../core/src/system-resources';
import type { GcpReads, GcpUserTokenProvider } from './gcp-token-provider';
import { type LocationPolicyCheck, LOCATION_POLICY_GAP, locationPolicyCheck } from './gcp-location-policy';
import {
  type CloudRunJobResource,
  type CloudRunServiceResource,
  type CloudSqlInstanceResource,
  type ScannedGcpResource,
  type SecretManagerSecretResource,
  type StorageBucketResource,
  cloudRunReferences,
  cloudSqlPointInTimeRecovery,
  mapCloudRunStatus,
  mapCloudSqlStatus,
  parseLocationFromResourceName,
  shortResourceName,
} from './gcp-resource-shapes';
import { GcpApiError, isClosedRegionAnswer } from './gcp-api-error';

const CONCRETE_REGION_PATTERN = /^[a-z]+-[a-z]+[0-9]+$/;

function cpuAlwaysAllocated(container: { resources?: { cpuIdle?: boolean } } | undefined): boolean {
  return container?.resources !== undefined && container.resources.cpuIdle !== true;
}

export async function scanProjectResources(
  tokenProvider: GcpReads,
  projectId: string,
  defaultRegion: string,
  signal?: AbortSignal,
  closedRegions: LocationPolicyCheck = locationPolicyCheck(tokenProvider, projectId, signal),
): Promise<{ resources: ScannedGcpResource[]; coverage: InventoryCoverage[] }> {
  signal?.throwIfAborted();
  const encodedProject = encodeURIComponent(projectId);
  const runProject = `https://run.googleapis.com/v2/projects/${encodedProject}`;
  function listing<T extends object>(
    resourceType: InventoryCoverage['resourceType'], scope: string, url: string, collection: string,
    valid: (item: T) => boolean,
  ) {
    return readInventoryListing(tokenProvider, projectId, { resourceType, scope, url, collection, valid, signal });
  }
  const hasName = (item: { name?: string }) => typeof item.name === 'string' && item.name.length > 0;
  const isRunService = (item: CloudRunServiceResource) => typeof item.name === 'string' &&
    /^projects\/[^/]+\/locations\/[a-z]+-[a-z]+[0-9]+\/services\/[^/]+$/.test(item.name);
  const isJobInRegion = (item: CloudRunJobResource, scope: string) => typeof item.name === 'string' &&
    /^projects\/[^/]+\/locations\/[^/]+\/jobs\/[^/]+$/.test(item.name) &&
    parseLocationFromResourceName(item.name, '') === scope;
  const [services, instances, secrets, buckets, locations] = await Promise.all([
    readInventoryListing<CloudRunServiceResource>(tokenProvider, projectId, {
      resourceType: 'service', scope: '*', url: `${runProject}/locations/-/services`, collection: 'services', valid: isRunService, signal,
      // The wildcard listing names regions it could not read. Each one is read directly: a region closed to the
      // project holds nothing only when no location policy applies; anything else keeps the coverage incomplete.
      unreachableRegionUrl: region => `${runProject}/locations/${region}/services`, closedRegions,
    }),
    listing<CloudSqlInstanceResource>('database', '*',
      `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances`, 'items', hasName),
    listing<SecretManagerSecretResource>('secret', '*',
      `https://secretmanager.googleapis.com/v1/projects/${encodedProject}/secrets`, 'secrets', hasName),
    listing<StorageBucketResource>('bucket', '*',
      `https://storage.googleapis.com/storage/v1/b?project=${encodedProject}`, 'items', hasName),
    listing<{ locationId: string }>('job', '*', `https://run.googleapis.com/v1/projects/${encodedProject}/locations`, 'locations',
      item => typeof item.locationId === 'string' && CONCRETE_REGION_PATTERN.test(item.locationId)),
  ]);
  // Jobs are read in every region of the locations list and in every region the services list
  // named as unreachable: the locations list is not stable (live, it left out closed regions the
  // services list named). Without the services list's answer, a job there could be missed unseen.
  const regions = [...new Set([...locations.items.map(item => item.locationId), ...services.unreachable ?? []])].sort();
  locations.coverage.count = regions.length;
  if (services.unreachable === null && locations.coverage.status === 'complete') {
    locations.coverage.status = 'partial';
    locations.coverage.message = 'Soldeck could not read which regions Cloud Run names as unreachable, so jobs there may be missing.';
  }
  const jobLists = [];
  const regionalConcurrency = 5;
  for (let offset = 0; offset < regions.length; offset += regionalConcurrency) {
    signal?.throwIfAborted();
    jobLists.push(...await Promise.all(regions.slice(offset, offset + regionalConcurrency).map(scope =>
      readInventoryListing<CloudRunJobResource>(tokenProvider, projectId, {
        resourceType: 'job', scope, url: `${runProject}/locations/${scope}/jobs`, collection: 'jobs',
        valid: item => isJobInRegion(item, scope), signal, closedRegions,
      }),
    )));
  }

  const scanned: ScannedGcpResource[] = [];

  function collect<T>(list: { items: T[]; coverage: InventoryCoverage }, append: (item: T) => void) {
    for (const item of list.items) {
      try {
        append(item);
      } catch {
        list.coverage.status = 'partial';
        list.coverage.count--;
        list.coverage.message = 'The inventory listing contains invalid resources.';
      }
    }
  }

  collect(services, service => {
    const nativeName = shortResourceName(service.name);
    if (!nativeName) return;
    const region = parseLocationFromResourceName(service.name, defaultRegion);
    scanned.push({
      resourceType: 'service',
      nativeName,
      region,
      status: mapCloudRunStatus(service.conditions, service.reconciling),
      labels: service.labels ?? {},
      metadata: {
        ...cloudRunReferences(service.template),
        images: service.template?.containers?.flatMap(container => container.image ? [container.image] : []),
        cpu: (service.template?.containers?.[0] as { resources?: { limits?: { cpu?: string } } } | undefined)?.resources?.limits?.cpu,
        memory: (service.template?.containers?.[0] as { resources?: { limits?: { memory?: string } } } | undefined)?.resources?.limits?.memory,
        // Cloud Run answers `cpuIdle: true` for CPU only during requests; with `resources` set, a missing value
        // is CPU always allocated (instance-based billing), which the cost of minimum instances depends on.
        cpuAlwaysAllocated: cpuAlwaysAllocated(service.template?.containers?.[0] as { resources?: { cpuIdle?: boolean } } | undefined),
        ingress: service.ingress,
        serviceAccount: service.template?.serviceAccount,
        concurrency: service.template?.maxInstanceRequestConcurrency,
        timeout: service.template?.timeout,
        invokerIamDisabled: service.invokerIamDisabled,
        minInstances: service.template?.scaling?.minInstanceCount,
        maxInstances: service.template?.scaling?.maxInstanceCount,
        uri: service.uri ?? null,
        latestReadyRevision: shortResourceName(service.latestReadyRevision) || null,
        updateTime: service.updateTime ?? null,
        labels: service.labels ?? {},
      },
    });
  });

  for (const list of jobLists) collect(list, job => {
    const nativeName = shortResourceName(job.name);
    if (!nativeName) return;
    const region = parseLocationFromResourceName(job.name, defaultRegion);
    scanned.push({
      resourceType: 'job',
      nativeName,
      region,
      status: mapCloudRunStatus(job.conditions, job.reconciling),
      labels: job.labels ?? {},
      metadata: {
        ...cloudRunReferences(job.template?.template),
        images: job.template?.template?.containers?.flatMap(container => container.image ? [container.image] : []),
        cpu: (job.template?.template?.containers?.[0] as { resources?: { limits?: { cpu?: string } } } | undefined)?.resources?.limits?.cpu,
        memory: (job.template?.template?.containers?.[0] as { resources?: { limits?: { memory?: string } } } | undefined)?.resources?.limits?.memory,
        serviceAccount: job.template?.template?.serviceAccount,
        timeout: job.template?.template?.timeout,
        maxRetries: job.template?.template?.maxRetries,
        taskCount: job.template?.taskCount,
        parallelism: job.template?.parallelism,
        executionCount: job.executionCount ?? 0,
        latestExecution: shortResourceName(job.latestCreatedExecution?.name) || null,
        updateTime: job.updateTime ?? null,
        labels: job.labels ?? {},
      },
    });
  });

  collect(instances, instance => {
    if (!instance.name) return;
    scanned.push({
      resourceType: 'database',
      nativeName: instance.name,
      region: instance.region ?? defaultRegion,
      status: mapCloudSqlStatus(instance.state),
      labels: instance.settings?.userLabels ?? {},
      metadata: {
        databaseVersion: instance.databaseVersion ?? null,
        tier: instance.settings?.tier ?? null,
        availabilityType: instance.settings?.availabilityType,
        diskSizeGb: instance.settings?.dataDiskSizeGb,
        diskAutoresize: instance.settings?.storageAutoResize,
        backupEnabled: instance.settings?.backupConfiguration?.enabled,
        pointInTimeRecovery: cloudSqlPointInTimeRecovery(instance.databaseVersion, instance.settings?.backupConfiguration),
        deletionProtection: instance.settings?.deletionProtectionEnabled,
        connectionName: instance.connectionName ?? null,
        masterInstanceName: instance.masterInstanceName ?? null,
        labels: instance.settings?.userLabels ?? {},
      },
    });
  });

  collect(secrets, secret => {
    const nativeName = shortResourceName(secret.name);
    if (!nativeName) return;
    const replicaLocations = (secret.replication?.userManaged?.replicas ?? [])
      .flatMap(replica => replica.location ? [replica.location] : []).sort();
    const replicaRegion = replicaLocations[0];
    scanned.push({
      resourceType: 'secret',
      nativeName,
      region: replicaRegion ?? 'global',
      status: 'active',
      labels: secret.labels ?? {},
      metadata: {
        createTime: secret.createTime ?? null,
        replicaLocations,
        replication: secret.replication?.userManaged ? 'user_managed' : secret.replication?.automatic ? 'automatic' : undefined,
        labels: secret.labels ?? {},
      },
    });
  });

  collect(buckets, bucket => {
    if (!bucket.name) return;
    scanned.push({
      resourceType: 'bucket',
      nativeName: bucket.name,
      region: bucket.location ? bucket.location.toLowerCase() : defaultRegion,
      status: 'active',
      labels: bucket.labels ?? {},
      metadata: {
        storageClass: bucket.storageClass ?? null,
        versioningEnabled: bucket.versioning?.enabled,
        uniformBucketLevelAccess: bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled,
        publicAccessPrevention: bucket.iamConfiguration?.publicAccessPrevention,
        timeCreated: bucket.timeCreated ?? null,
        labels: bucket.labels ?? {},
      },
    });
  });

  return { resources: scanned, coverage: [services, instances, secrets, buckets, locations, ...jobLists].map(list => list.coverage) };
}

async function readInventoryListing<T extends object>(
  tokenProvider: GcpReads,
  projectId: string,
  { resourceType, scope, url, collection, valid, signal, closedRegions, unreachableRegionUrl, disabledApiIsEmpty = false }: {
    resourceType: InventoryCoverage['resourceType']; scope: string; url: string; collection: string; valid: (item: T) => boolean;
    signal?: AbortSignal;
    /**
     * A region Google answers as closed (`isClosedRegionAnswer`) is complete and empty when no
     * location policy applies to the project, and otherwise a named gap (`LOCATION_POLICY_GAP`).
     * Without this check a closed region stays denied.
     */
    closedRegions?: LocationPolicyCheck;
    /** Wildcard listing only: read each region named in `unreachable` directly instead of counting it as incomplete. */
    unreachableRegionUrl?: (region: string) => string;
    /** An API that is not turned on in the project holds nothing: the listing is complete and empty. */
    disabledApiIsEmpty?: boolean;
  },
): Promise<{
  items: T[]; coverage: InventoryCoverage;
  /** Wildcard listing only: the regions it named as unreachable, or null when that is not known (a page failed or was malformed). */
  unreachable: string[] | null;
}> {
  const items: T[] = [];
  const unreachableRegions = new Set<string>();
  let unreachableKnown = false;
  let badUnreachable = false;
  const tokens = new Set<string>();
  const warningKeys = ['unreachable', 'unreachables', 'missingZones', 'warning', 'warnings'];
  // `totalSize` is a plain count that Secret Manager adds to its listing. Any other unknown key still marks the page incomplete.
  const listingKeys = new Set([collection, 'nextPageToken', 'kind', 'totalSize', ...warningKeys]);
  let pageToken: string | undefined;
  let incomplete = false;
  const gapRegions: string[] = [];
  let status: InventoryCoverage['status'] = 'complete';
  let message: string | null = null;
  try {
    do {
      signal?.throwIfAborted();
      const pageUrl = new URL(url);
      if (pageToken) pageUrl.searchParams.set('pageToken', pageToken);
      const page = await tokenProvider.requestJson<Record<string, unknown>>(projectId, pageUrl.href, { signal });
      if (!page || typeof page !== 'object' || Array.isArray(page)) throw new Error('Invalid inventory response.');
      if (Object.keys(page).some(key => !listingKeys.has(key))) incomplete = true;
      const collectionValue = page[collection];
      if (collectionValue !== undefined && !Array.isArray(collectionValue)) throw new Error('Invalid inventory collection.');
      for (const item of collectionValue ?? []) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || !valid(item as T)) incomplete = true;
        else items.push(item as T);
      }
      for (const key of warningKeys) {
        const warning = page[key];
        if (!warning || (Array.isArray(warning) && warning.length === 0)) continue;
        if (key === 'unreachable' && unreachableRegionUrl && Array.isArray(warning) &&
            warning.every(region => typeof region === 'string' && CONCRETE_REGION_PATTERN.test(region))) {
          for (const region of warning as string[]) unreachableRegions.add(region);
        } else {
          if (key === 'unreachable') badUnreachable = true;
          incomplete = true;
        }
      }
      const next = page.nextPageToken;
      if (next !== undefined && typeof next !== 'string') throw new Error('Invalid inventory page token.');
      pageToken = next || undefined;
      if (pageToken && (tokens.has(pageToken) || tokens.size >= 199)) {
        throw new Error('Inventory pagination did not complete.');
      }
      if (pageToken) tokens.add(pageToken);
    } while (pageToken);
    unreachableKnown = !badUnreachable;
    if (unreachableRegionUrl && unreachableRegions.size > 0) {
      const regions = [...unreachableRegions];
      for (let offset = 0; offset < regions.length; offset += 5) {
        const probes = await Promise.all(regions.slice(offset, offset + 5).map(region =>
          readInventoryListing<T>(tokenProvider, projectId, {
            resourceType, scope: region, url: unreachableRegionUrl(region), collection, valid, signal, closedRegions,
          })));
        for (const probe of probes) {
          if (probe.coverage.status === 'complete') items.push(...probe.items);
          else if (probe.coverage.message === LOCATION_POLICY_GAP) gapRegions.push(probe.coverage.scope);
          else incomplete = true;
        }
      }
    }
    if (incomplete || gapRegions.length) {
      status = 'partial';
      message = [incomplete ? 'The inventory listing was incomplete.' : '', locationPolicyGapMessage(gapRegions)].filter(Boolean).join(' ');
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (closedRegions && items.length === 0 && tokens.size === 0 && isClosedRegionAnswer(error)) {
      return (await closedRegions()).kind === 'none'
        ? { items: [], coverage: { resourceType, scope, status: 'complete', count: 0, message: null }, unreachable: [] }
        : { items: [], coverage: { resourceType, scope, status: 'denied', count: 0, message: LOCATION_POLICY_GAP }, unreachable: null };
    }
    const offApi = items.length === 0 && tokens.size === 0 && isApiDisabledError(error);
    if (offApi && disabledApiIsEmpty) return { items: [], coverage: { resourceType, scope, status: 'complete', count: 0, message: null }, unreachable: [] };
    // An API that is off is not a refusal of the account: say so, and how to turn it on.
    if (offApi) {
      // The service Google named as off (Cloud Storage may name storage-api.googleapis.com), else the host read.
      const service = (error as GcpApiError).service ?? new URL(url).hostname;
      return { items: [], unreachable: null,
        coverage: apiOffCoverage(resourceType, scope, service, projectId) };
    }
    status = items.length ? 'partial'
      : (error instanceof GcpApiError || error instanceof GcpCredentialsError) &&
        (error.status === 401 || error.status === 403) ? 'denied' : 'failed';
    message = status === 'denied' ? 'Permission to list resources was denied.' : 'The inventory listing could not be completed.';
  }
  const coverage: InventoryCoverage = { resourceType, scope, status, count: items.length, message };
  return { items, coverage, unreachable: unreachableKnown ? [...unreachableRegions].sort() : null };
}

/** The coverage message of a listing that left out regions closed by a location policy. Empty when none. */
function locationPolicyGapMessage(regions: readonly string[]): string {
  return regions.length ? `Not read in ${[...regions].sort().join(', ')}: closed to this project by a location policy.` : '';
}

/** The coverage message of a listing whose API is off in the project. */
const INVENTORY_KIND_NAMES: Record<InventoryCoverage['resourceType'], string> = {
  service: 'Cloud Run services', job: 'Cloud Run jobs', database: 'Cloud SQL instances',
  secret: 'Secret Manager secrets', bucket: 'Cloud Storage buckets', schedule: 'Cloud Scheduler jobs',
};

/**
 * The coverage of a listing whose API is off in the project: `unavailable`, the service Google named
 * as off, the command that turns it on, and a sentence naming the kind that was not read.
 */
export function apiOffCoverage(
  resourceType: InventoryCoverage['resourceType'], scope: string, service: string, projectId: string,
): InventoryCoverage {
  const enableCommand = `gcloud services enable ${service} --project=${projectId}`;
  return {
    resourceType, scope, status: 'unavailable', count: 0, service, enableCommand,
    message: `${INVENTORY_KIND_NAMES[resourceType] ?? 'These resources'} were not read: the ${service} API is turned off in this project. `
      + `Turn it on in APIs & Services (or: ${enableCommand}), then sync again.`,
  };
}

/** "Delete project" could read none of the project's listings: nothing it shows would be true. */
export class ProjectContentsUnreadableError extends Error {}

/**
 * Google's answer for an API that is not turned on in the project: the reason SERVICE_DISABLED
 * (ErrorInfo, or `accessNotConfigured` in the older format, see `gcpErrorReason`). Only an answer
 * with no reason at all falls back to Google's own sentence, in full: a 403 that merely says
 * something "is disabled" (a billing account, a key) is not an API that is off.
 */
function isApiDisabledError(error: unknown): boolean {
  if (!(error instanceof GcpApiError) || error.status !== 403) return false;
  if (error.reason !== undefined) return error.reason === 'SERVICE_DISABLED';
  return /\bhas not been used in project \S+ before or it is disabled\b/i.test(error.message);
}

export const SCHEDULER_API = 'https://cloudscheduler.googleapis.com/v1';

export interface CloudSchedulerJobResource {
  name?: string;
  description?: string;
  schedule?: string;
  timeZone?: string;
  state?: string;
  userUpdateTime?: string;
  scheduleTime?: string;
  lastAttemptTime?: string;
  httpTarget?: { uri?: string; httpMethod?: string };
  pubsubTarget?: { topicName?: string };
  appEngineHttpTarget?: { relativeUri?: string; httpMethod?: string };
}

/** Cloud Scheduler's state as the status Soldeck stores. */
export function mapSchedulerStatus(state?: string): string {
  switch (state) {
    case 'ENABLED': return 'enabled';
    case 'PAUSED': return 'paused';
    case 'DISABLED': return 'disabled';
    case 'UPDATE_FAILED': return 'failed';
    default: return 'unknown';
  }
}

/**
 * The address an HTTP target calls, without its query string, fragment or any user and password in
 * it: those can hold tokens, and Soldeck stores this in its database. Headers and bodies are never read.
 */
function schedulerTargetAddress(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    const url = new URL(uri);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function schedulerJobMetadata(job: CloudSchedulerJobResource): ScheduleMetadata {
  const text = (value: unknown, max = 500) => typeof value === 'string' && value ? value.slice(0, max) : null;
  const address = schedulerTargetAddress(job.httpTarget?.uri);
  const targetJob = scheduleRunJobTarget(address);
  const appEnginePath = text(job.appEngineHttpTarget?.relativeUri)?.split(/[?#]/)[0] ?? null;
  return {
    schedule: text(job.schedule),
    timeZone: text(job.timeZone),
    state: text(job.state),
    description: text(job.description),
    targetKind: targetJob ? 'run_job' : job.httpTarget ? 'http' : job.pubsubTarget ? 'pubsub'
      : job.appEngineHttpTarget ? 'app_engine' : 'unknown',
    targetUri: job.httpTarget ? address : appEnginePath,
    httpMethod: text(job.httpTarget?.httpMethod ?? job.appEngineHttpTarget?.httpMethod),
    targetTopic: text(job.pubsubTarget?.topicName),
    targetJob,
    nextRunTime: text(job.scheduleTime),
    lastAttemptTime: text(job.lastAttemptTime),
    updateTime: text(job.userUpdateTime),
  };
}

/**
 * Cloud Scheduler jobs in every location of the project. Scheduler has no "all locations" listing
 * for jobs, so the locations are listed first and then the jobs of each one. The result is one
 * coverage entry (`schedule`, `*`): complete only when the locations and every location's jobs
 * were read. A project where the Cloud Scheduler API is not turned on holds no scheduler jobs: that
 * is a complete, empty answer, not a failed sync.
 *
 * Soldeck's own schedules (the schedule of a managed Job) are in this list too: scheduler jobs carry
 * no labels, so the inventory step (packages/db, `dropSoldeckSchedules`) drops them by name.
 */
export async function scanSchedulerJobs(
  tokenProvider: GcpReads, projectId: string, signal?: AbortSignal,
  closedRegions: LocationPolicyCheck = locationPolicyCheck(tokenProvider, projectId, signal),
): Promise<{ resources: ScannedGcpResource<'schedule'>[]; coverage: InventoryCoverage }> {
  signal?.throwIfAborted();
  const project = `${SCHEDULER_API}/projects/${encodeURIComponent(projectId)}`;
  const locations = await readInventoryListing<{ locationId: string }>(tokenProvider, projectId, {
    resourceType: 'schedule', scope: '*', url: `${project}/locations`, collection: 'locations', signal, disabledApiIsEmpty: true,
    valid: item => typeof item.locationId === 'string' && /^[a-z][a-z0-9-]*$/.test(item.locationId),
  });
  const regions = [...new Set(locations.items.map(item => item.locationId))];
  const jobLists: Awaited<ReturnType<typeof readInventoryListing<CloudSchedulerJobResource>>>[] = [];
  // About 35 locations, each one small read (measured live): ten at a time keeps a sync short.
  const regionalConcurrency = 10;
  for (let offset = 0; offset < regions.length; offset += regionalConcurrency) {
    signal?.throwIfAborted();
    jobLists.push(...await Promise.all(regions.slice(offset, offset + regionalConcurrency).map(scope =>
      readInventoryListing<CloudSchedulerJobResource>(tokenProvider, projectId, {
        resourceType: 'schedule', scope, url: `${project}/locations/${scope}/jobs`, collection: 'jobs', signal,
        closedRegions, disabledApiIsEmpty: true,
        valid: item => typeof item.name === 'string' &&
          /^projects\/[^/]+\/locations\/[^/]+\/jobs\/[^/]+$/.test(item.name) &&
          parseLocationFromResourceName(item.name, '') === scope,
      }),
    )));
  }

  const resources: ScannedGcpResource<'schedule'>[] = [];
  for (const list of jobLists) {
    for (const job of list.items) {
      resources.push({
        resourceType: 'schedule',
        nativeName: shortResourceName(job.name),
        region: list.coverage.scope,
        status: mapSchedulerStatus(job.state),
        labels: {},
        metadata: { ...schedulerJobMetadata(job) },
      });
    }
  }

  const lists = [locations.coverage, ...jobLists.map(list => list.coverage)];
  const incomplete = lists.filter(entry => entry.status !== 'complete');
  const status: InventoryCoverage['status'] = incomplete.length === 0 ? 'complete'
    : resources.length > 0 || lists.some(entry => entry.status === 'complete' && entry !== locations.coverage) ? 'partial'
      : incomplete.every(entry => entry.status === 'denied') ? 'denied'
        : incomplete.some(entry => entry.status === 'partial') ? 'partial' : 'failed';
  // Locations closed by a location policy are named; any other gap keeps the general message.
  const gaps = incomplete.filter(entry => entry.message === LOCATION_POLICY_GAP);
  const message = status === 'complete' ? null
    : gaps.length === incomplete.length ? locationPolicyGapMessage(gaps.map(entry => entry.scope))
      : status === 'denied' ? 'Permission to list resources was denied.'
        : status === 'partial' ? 'The inventory listing was incomplete.' : 'The inventory listing could not be completed.';
  return { resources, coverage: { resourceType: 'schedule', scope: '*', status, count: resources.length, message } };
}

export async function scanCompleteProjectResources(
  tokenProvider: GcpUserTokenProvider, projectId: string, defaultRegion: string, signal?: AbortSignal,
) {
  const { resources, coverage } = await scanProjectResources(tokenProvider, projectId, defaultRegion, signal);
  if (coverage.some(entry => entry.status !== 'complete')) throw new Error('GCP inventory is incomplete.');
  return resources;
}

/** At most this many buckets are checked for Soldeck state per discovery (two small listings each). */
const STATE_PROBE_BUCKET_LIMIT = 50;

/**
 * Whether a bucket holds Soldeck state objects (`soldeck/`, `soldeck-artifacts/`, noncurrent
 * versions included): true, false, or null when it could not be checked. A display hint only: the
 * bucket deletion worker checks again itself before deleting anything.
 */
export async function bucketHoldsSoldeckState(
  tokenProvider: GcpReads, projectId: string, bucketName: string,
): Promise<boolean | null> {
  try {
    for (const prefix of SOLDECK_STATE_OBJECT_PREFIXES) {
      const query = new URLSearchParams({ prefix, versions: 'true', maxResults: '1', fields: 'items(name),nextPageToken' });
      const body = await tokenProvider.requestJson<{ items?: Array<{ name?: string }>; nextPageToken?: string } | null>(
        projectId, `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}/o?${query}`,
        { signal: AbortSignal.timeout(8_000) });
      // An empty page with a continuation token cannot rule anything out: treat it as holding state.
      if (body?.items?.length || body?.nextPageToken) return true;
    }
    return false;
  } catch {
    return null;
  }
}

export async function markBucketsHoldingSoldeckState(
  tokenProvider: GcpReads, projectId: string, resources: ScannedGcpResource[],
) {
  const buckets = resources.filter(resource => resource.resourceType === 'bucket').slice(0, STATE_PROBE_BUCKET_LIMIT);
  await Promise.all(buckets.map(async bucket => {
    if (await bucketHoldsSoldeckState(tokenProvider, projectId, bucket.nativeName)) bucket.metadata.holdsSoldeckState = true;
  }));
}
