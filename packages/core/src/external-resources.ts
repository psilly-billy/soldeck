import type { BucketObjectSummary } from './buckets';
import { parseDatabaseDeletionBackup, type DatabaseDeletionBackup } from './database-deletion';
import type { CloudTarget } from './index';
import type { OperationRecord } from './operations';
import type { OverridableWarning } from './overrides';
import type { SystemResource } from './system-resources';

export type ResourceOwnership = 'managed' | 'external';

/** Kinds Soldeck can create and manage itself. Discovery also compares these between syncs. */
export const MANAGEABLE_RESOURCE_TYPES = ['service', 'job', 'database', 'secret', 'bucket'] as const;
export type ManageableResourceType = (typeof MANAGEABLE_RESOURCE_TYPES)[number];

/**
 * Every kind discovery lists. `schedule` is a Cloud Scheduler job made outside Soldeck (round 19):
 * it is listed and can be deleted, but Soldeck never creates one as a resource of its own (the
 * schedule of a managed Job belongs to that Job and is never listed here).
 */
export const EXTERNAL_RESOURCE_TYPES = [...MANAGEABLE_RESOURCE_TYPES, 'schedule'] as const;
export type ExternalResourceType = (typeof EXTERNAL_RESOURCE_TYPES)[number];

export function isManageableResourceType(type: string): type is ManageableResourceType {
  return (MANAGEABLE_RESOURCE_TYPES as readonly string[]).includes(type);
}

export type StructuralMutationType = 'reconfigure';

export interface DiscoveredExternalResource {
  resourceType: ExternalResourceType;
  nativeName: string;
  region: string;
  status: string;
  metadata: Record<string, unknown>;
}

export type DiscoveryPhaseStatus = 'queued' | 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped';

export interface DiscoveryPhase {
  status: DiscoveryPhaseStatus;
  startedAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
}

export interface InventoryCoverage {
  resourceType: ExternalResourceType;
  scope: '*' | string;
  /** `unavailable`: the API is off in the project (`message` says how to turn it on). */
  status: 'complete' | 'partial' | 'denied' | 'failed' | 'unavailable';
  count: number;
  message: string | null;
  /** `unavailable` only: the API Google named as off, such as `run.googleapis.com`. */
  service?: string;
  /** `unavailable` only: the command that turns it on (`gcloud services enable <service> --project=<project>`). */
  enableCommand?: string;
}

export interface ExternalResourceScan {
  resources: DiscoveredExternalResource[];
  coverage: InventoryCoverage[];
}

export interface DiscoveryRun {
  discoveryId: string;
  cloudTargetId: string;
  requestedAt: string;
  inventory: DiscoveryPhase & { coverage: InventoryCoverage[] };
  architecture: DiscoveryPhase;
}

export interface ExternalResource extends DiscoveredExternalResource {
  id: string;
  organizationId: string;
  cloudTargetId: string;
  projectId: string;
  cloudTargetDisplayName: string;
  ownership: 'external';
  consoleUrl: string;
  lastSyncedAt: string;
  /** Present when this is one of Soldeck's own resources (state bucket, GitHub source bucket, labelled). */
  system?: SystemResource;
  /** Present when another Soldeck install manages this resource: shown read-only, every change refused. */
  foreignInstall?: ForeignInstallMarker;
}

/*
 * Resources managed by another Soldeck install.
 *
 * Every resource Soldeck creates carries `managed-by=soldeck` and `soldeck-env=<environment id>`.
 * Environment ids are random per install, so discovery keeps a `managed-by=soldeck` resource whose
 * environment this install has never had (`metadata.soldeckInstall = 'other'`) as a read-only
 * External Resource. This install's own resources (including those of deleted environments it
 * still remembers) are dropped from the external list, as before.
 */

/** Metadata key discovery sets on a resource managed by another Soldeck install. */
export const FOREIGN_INSTALL_METADATA_KEY = 'soldeckInstall';
export const FOREIGN_INSTALL_METADATA_VALUE = 'other';
/**
 * `metadata.soldeckInstall` for a resource whose `soldeck-install` label names this install but
 * whose `soldeck-env` this install has no record of (for example after restoring an older backup).
 * Kept read-only like another install's resource until the user claims it ("This is mine").
 */
export const UNRECORDED_ENVIRONMENT_METADATA_VALUE = 'this_unrecorded';
/** `metadata.soldeckInstallId`: the resource's `soldeck-install` label, when it has one. */
export const INSTALL_ID_METADATA_KEY = 'soldeckInstallId';
/** `metadata.soldeckInstallReason`: why discovery classified it so (a `ResourceOwnershipReason`). */
export const INSTALL_REASON_METADATA_KEY = 'soldeckInstallReason';
export const SOLDECK_MANAGED_BY_LABEL_KEY = 'managed-by';
export const SOLDECK_MANAGED_BY_LABEL_VALUE = 'soldeck';
export const SOLDECK_ENV_LABEL_KEY = 'soldeck-env';
/** Error code every refusal uses. */
export const FOREIGN_INSTALL_CODE = 'foreign_install_resource';
/** Badge text. */
export const FOREIGN_INSTALL_LABEL = 'Managed by another Soldeck install';
/** One-line explanation shown next to the badge. */
export const FOREIGN_INSTALL_EXPLANATION =
  'Another Soldeck install manages this resource. It is shown here read-only; change it from that install.';
/** Refusal sentence every server path uses. */
export const FOREIGN_INSTALL_REFUSAL =
  'This resource is managed by another Soldeck install. Soldeck shows it read-only here and will not change it.';

export interface ForeignInstallMarker {
  label: string;
  reason: string;
  /** The `soldeck-env` label value, when present. */
  environmentId: string | null;
  /** The `soldeck-install` label value, when present (round 14). */
  installId?: string | null;
  /**
   * `other_install` (default): another install manages it. `this_install_unrecorded`: this
   * install's label, for an environment this install has no record of.
   */
  owner?: 'other_install' | 'this_install_unrecorded';
}

export const UNRECORDED_ENVIRONMENT_LABEL = 'Made by this install, environment not recorded';
export const UNRECORDED_ENVIRONMENT_EXPLANATION =
  'This install made this resource, but its environment is not in this database (it may have been restored from an older backup). It is shown read-only.';

function labelsOf(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const labels = metadata?.labels;
  return labels && typeof labels === 'object' && !Array.isArray(labels) ? labels as Record<string, unknown> : null;
}

/** Whether GCP labels say a Soldeck install manages the resource (any install). */
export function hasSoldeckOwnershipLabels(labels: Record<string, unknown> | null | undefined): boolean {
  return labels?.[SOLDECK_MANAGED_BY_LABEL_KEY] === SOLDECK_MANAGED_BY_LABEL_VALUE;
}

/**
 * Whether a stored External Resource belongs to another Soldeck install. True for the discovery
 * flag and, as a fail-safe, for any stored row carrying `managed-by=soldeck` (this install's own
 * resources are never stored as External Resources).
 */
export function isForeignInstallMetadata(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.[FOREIGN_INSTALL_METADATA_KEY] === FOREIGN_INSTALL_METADATA_VALUE ||
    metadata?.[FOREIGN_INSTALL_METADATA_KEY] === UNRECORDED_ENVIRONMENT_METADATA_VALUE ||
    hasSoldeckOwnershipLabels(labelsOf(metadata)) ||
    typeof labelsOf(metadata)?.['soldeck-install'] === 'string';
}

export function foreignInstallMarker(metadata: Record<string, unknown> | null | undefined): ForeignInstallMarker | null {
  if (!isForeignInstallMetadata(metadata)) return null;
  const labels = labelsOf(metadata);
  const environmentId = labels?.[SOLDECK_ENV_LABEL_KEY];
  const installId = labels?.['soldeck-install'];
  const unrecorded = metadata?.[FOREIGN_INSTALL_METADATA_KEY] === UNRECORDED_ENVIRONMENT_METADATA_VALUE;
  return {
    label: unrecorded ? UNRECORDED_ENVIRONMENT_LABEL : FOREIGN_INSTALL_LABEL,
    reason: unrecorded ? UNRECORDED_ENVIRONMENT_EXPLANATION : FOREIGN_INSTALL_EXPLANATION,
    environmentId: typeof environmentId === 'string' && environmentId ? environmentId : null,
    ...(typeof installId === 'string' && installId ? { installId } : {}),
    ...(unrecorded ? { owner: 'this_install_unrecorded' as const } : {}),
  };
}

export interface ObserveResourceOptions {
  includeLogs?: boolean;
  revisionsPageToken?: string;
  revisionsPageSize?: number;
  logRevisionName?: string;
}

export interface ObservedCondition {
  type: string;
  state: string;
  reason?: string;
  message?: string;
}

export interface ObservedServiceTrafficAllocation {
  type: 'latest' | 'revision' | 'unknown';
  revision?: string;
  percent: number;
  tag?: string;
  uri?: string;
}

export type ObservedServiceAccessState =
  | 'anonymous_allowed'
  | 'authentication_required'
  | 'unknown';

export interface ObservedServiceAuthentication {
  state: ObservedServiceAccessState;
  invokerIamDisabled?: boolean;
  allUsersInvoker?: boolean;
  evidence?: 'invoker_check_disabled' | 'direct_service_policy' | 'unavailable';
  detail: string;
}

export interface ObservedServiceOverview {
  nativeResourceName?: string;
  etag?: string;
  uri?: string;
  ingress?: string;
  authentication: ObservedServiceAuthentication;
  serviceAccount?: string;
  latestReadyRevision?: string;
  latestCreatedRevision?: string;
  updateTime?: string;
  reconciling?: boolean;
  conditions: ObservedCondition[];
  desiredTraffic: ObservedServiceTrafficAllocation[];
  effectiveTraffic: ObservedServiceTrafficAllocation[];
  cpu?: string;
  memory?: string;
  port?: number;
  concurrency?: number;
  timeout?: string;
  minInstances?: number;
  maxInstances?: number;
  image?: string;
  /** Plain environment variable names only (never values). */
  envVarNames?: string[];
  /** Secret Manager env var bindings (metadata only, never secret values). */
  secretRefs?: Array<{ envName: string; secret: string; version: string }>;
}

export function isValidCloudRunRevisionName(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,127})$/i.test(value);
}

export interface ExternalResourceRevisionOrExecution {
  id: string;
  label: string;
  status: string;
  createdAt: string;
  trafficPercent?: number;
  tags?: string[];
  tagUrls?: string[];
  image?: string;
  conditions?: ObservedCondition[];
  reconciling?: boolean;
}

export interface ExternalResourceLogEntry {
  revisionName?: string;
  timestamp: string;
  severity: 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';
  message: string;
}

export interface ObservedDatabaseOperation {
  id: string;
  operationType: string;
  status: string;
  startedAt: string;
  endedAt?: string;
}

export interface ObservedDatabaseOverview {
  state: string;
  activationPolicy?: string;
  databaseVersion?: string;
  tier?: string;
  availabilityType?: string;
  gceZone?: string;
  diskSizeGb?: number;
  diskAutoresize?: boolean;
  diskAutoresizeLimitGb?: number;
  backupRetentionCount?: number;
  databaseFlags?: { name: string; value: string }[];
  privateIp?: string;
  publicIp?: string;
  connectionName?: string;
  backupEnabled?: boolean;
  backupStartTime?: string;
  pointInTimeRecovery?: boolean;
  iamAuthEnabled?: boolean;
  deletionProtection?: boolean;
  recentOperations: ObservedDatabaseOperation[];
}

export interface ExternalResourceObservation {
  resourceId: string;
  resourceType: ExternalResourceType;
  nativeName: string;
  region: string;
  ownership: 'external';
  liveStatus: string;
  serviceUrl?: string;
  serviceOverview?: ObservedServiceOverview;
  revisionsNextPageToken?: string;
  logFilterRevision?: string;
  logsUnavailableReason?: string;
  databaseOverview?: ObservedDatabaseOverview;
  observedAt: string;
  consoleUrl: string;
  revisionsOrExecutions: ExternalResourceRevisionOrExecution[];
  logs: ExternalResourceLogEntry[];
}

/** Which sync a scan belongs to: its inventory scan and project map share their Google reads. */
export interface DiscoveryScanContext {
  /** The sync's `discoveryId`. */
  syncId: string;
}

export interface ExternalResourceDiscoveryPort {
  discoverExternalResources(target: Readonly<CloudTarget>, context?: DiscoveryScanContext): Promise<ExternalResourceScan>;
  observeExternalResource(
    target: Readonly<CloudTarget>,
    resource: Readonly<ExternalResource>,
    options?: ObserveResourceOptions,
  ): Promise<ExternalResourceObservation>;
}

export class ExternalResourceNotFound extends Error {}

export class ExternalResourceMutationForbidden extends Error {
  readonly code = 'EXTERNAL_RESOURCE_MUTATION_FORBIDDEN' as const;
  readonly ownership: 'external' = 'external';
  readonly mutationType?: string;

  constructor(message: string, mutationType?: string) {
    super(message);
    this.name = 'ExternalResourceMutationForbidden';
    this.mutationType = mutationType;
  }
}

export function assertStructuralMutationAllowed(
  ownership: ResourceOwnership,
  mutationType?: StructuralMutationType | string,
): void {
  if (ownership === 'external') {
    const actionLabel = mutationType ? ` (${mutationType})` : '';
    throw new ExternalResourceMutationForbidden(
      `Structural mutation${actionLabel} is blocked on External Resources. External Resources are managed outside Soldeck; only live observation and safe day-2 Operations are permitted.`,
      mutationType,
    );
  }
}

export function gcpConsoleUrl(
  projectId: string,
  region: string,
  type: ExternalResourceType,
  name: string,
): string {
  const project = encodeURIComponent(projectId);
  const loc = encodeURIComponent(region);
  const resource = encodeURIComponent(name);

  switch (type) {
    case 'service':
      return `https://console.cloud.google.com/run/detail/${loc}/${resource}/metrics?project=${project}`;
    case 'job':
      return `https://console.cloud.google.com/run/jobs/details/${loc}/${resource}/executions?project=${project}`;
    case 'database':
      return `https://console.cloud.google.com/sql/instances/${resource}/overview?project=${project}`;
    case 'secret':
      return `https://console.cloud.google.com/security/secret-manager/secret/${resource}/versions?project=${project}`;
    case 'bucket':
      return `https://console.cloud.google.com/storage/browser/${resource}?project=${project}`;
    case 'schedule':
      return `https://console.cloud.google.com/cloudscheduler/jobs/details/${loc}/${resource}?project=${project}`;
  }
}

/*
 * Cloud Scheduler jobs made outside Soldeck ("Schedules", round 19).
 *
 * Scheduler jobs carry no labels, so discovery cannot tell Soldeck's own by label. Soldeck gives
 * the schedule of a managed Job one fixed name (`managedScheduleName`, the same expression as
 * `google_cloud_scheduler_job.jobs` in infra/opentofu/serverless-core), so the inventory step drops
 * every scheduler job whose name is the one Soldeck's records give to a Job it manages.
 */

/** `soldeck-<20 hex of sha256(organization/environment)>`: the prefix of everything named after an Environment. */
export const MANAGED_SCHEDULE_NAME_PATTERN = /^soldeck-[0-9a-f]{20}-.+$/;

/** The Cloud Scheduler job name of a managed Job's schedule. `environmentDigest` is the 20 hex characters. */
export function managedScheduleName(environmentDigest: string, jobName: string): string {
  return `soldeck-${environmentDigest}-${jobName}`;
}

export type ScheduleTargetKind = 'http' | 'pubsub' | 'app_engine' | 'run_job' | 'unknown';

/** What discovery stores in `metadata` for a `schedule`. Every field may be missing on older rows. */
export interface ScheduleMetadata {
  /** Unix cron (or the older "every 5 minutes" text), exactly as Cloud Scheduler has it. */
  schedule?: string | null;
  timeZone?: string | null;
  /** Cloud Scheduler's own state: ENABLED, PAUSED, DISABLED, UPDATE_FAILED. */
  state?: string | null;
  description?: string | null;
  targetKind?: ScheduleTargetKind;
  /** HTTP and App Engine targets: the address called (query string removed). */
  targetUri?: string | null;
  httpMethod?: string | null;
  /** Pub/Sub targets: `projects/<project>/topics/<topic>`. */
  targetTopic?: string | null;
  /** `run_job` targets: the Cloud Run job it starts. */
  targetJob?: { projectId: string; region: string; name: string } | null;
  nextRunTime?: string | null;
  lastAttemptTime?: string | null;
  updateTime?: string | null;
}

const RUN_JOB_TARGETS = [
  /^https:\/\/run\.googleapis\.com\/v[12]\/projects\/([^/]+)\/locations\/([^/]+)\/jobs\/([^/:]+):run$/,
  /^https:\/\/([a-z0-9-]+)-run\.googleapis\.com\/v2\/projects\/([^/]+)\/locations\/[^/]+\/jobs\/([^/:]+):run$/,
  /^https:\/\/([a-z0-9-]+)-run\.googleapis\.com\/apis\/run\.googleapis\.com\/v1\/namespaces\/([^/]+)\/jobs\/([^/:]+):run$/,
];

/** The Cloud Run job an HTTP target starts (`...:run`), or null when the address is anything else. */
export function scheduleRunJobTarget(uri: string | null | undefined): { projectId: string; region: string; name: string } | null {
  if (typeof uri !== 'string') return null;
  const [global, regionalV2, regionalV1] = RUN_JOB_TARGETS.map(pattern => pattern.exec(uri));
  if (global) return { projectId: global[1], region: global[2], name: global[3] };
  const regional = regionalV2 ?? regionalV1;
  return regional ? { projectId: regional[2], region: regional[1], name: regional[3] } : null;
}

function scheduleText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** "Every day at 03:00" is not attempted: the cron text and its time zone, as Google shows them. */
export function scheduleCadenceText(metadata: Record<string, unknown> | null | undefined): string | null {
  const schedule = scheduleText(metadata?.schedule);
  if (!schedule) return null;
  const timeZone = scheduleText(metadata?.timeZone);
  return timeZone ? `${schedule} (${timeZone})` : schedule;
}

/** One short phrase for what a schedule starts: "Runs job nightly", "Calls https://…", "Publishes to topic …". */
export function scheduleTargetSummary(metadata: Record<string, unknown> | null | undefined): string | null {
  const kind = metadata?.targetKind;
  const job = metadata?.targetJob;
  if (kind === 'run_job' && job && typeof job === 'object' && typeof (job as { name?: unknown }).name === 'string') {
    return `Runs job ${(job as { name: string }).name}`;
  }
  if (kind === 'pubsub') {
    const topic = scheduleText(metadata?.targetTopic);
    return topic ? `Publishes to topic ${topic.split('/').at(-1)}` : 'Publishes to a Pub/Sub topic';
  }
  const uri = scheduleText(metadata?.targetUri);
  if (kind === 'app_engine') return uri ? `Calls App Engine ${uri}` : 'Calls App Engine';
  if (kind === 'http' || kind === 'run_job') return uri ? `Calls ${uri}` : 'Calls an HTTP address';
  return null;
}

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

export class UnconfiguredExternalResourceDiscoveryAdapter implements ExternalResourceDiscoveryPort {
  async discoverExternalResources(): Promise<ExternalResourceScan> {
    throw new Error(
      'GCP External Resource discovery adapter is not configured yet (scheduled in Ticket 11). Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.',
    );
  }

  async observeExternalResource(): Promise<ExternalResourceObservation> {
    throw new Error(
      'GCP External Resource observation adapter is not configured yet (scheduled in Ticket 11). Set SOLDECK_USE_FAKE_CLOUD=true for local fake mode.',
    );
  }
}

/*
 * Deleting an External Resource (round 18).
 *
 * Soldeck did not create these, but the signed-in account may delete them if Google allows it. The
 * server asks first (`not_created_by_soldeck` plus every other warning that applies, in one
 * `409 confirmation_required`), wants the typed resource name, and for a database the same
 * final-backup choice as a database Soldeck created. Then it deletes straight through the Google
 * API as the user, as a tracked Operation.
 */

/** Kinds deleted by the `external_resource_delete` Operation. Buckets keep their own deletion (it can empty them first). */
export const DIRECT_DELETE_RESOURCE_TYPES = ['service', 'job', 'database', 'secret', 'schedule'] as const;
export type DirectDeleteResourceType = (typeof DIRECT_DELETE_RESOURCE_TYPES)[number];

export const EXTERNAL_RESOURCE_DELETE_OPERATION = 'external_resource_delete';

/** The Google permission the signed-in account needs to delete each kind. The only thing that disables the control. */
export const EXTERNAL_RESOURCE_DELETE_PERMISSION: Record<ExternalResourceType, string> = {
  service: 'run.services.delete',
  job: 'run.jobs.delete',
  database: 'cloudsql.instances.delete',
  secret: 'secretmanager.secrets.delete',
  bucket: 'storage.buckets.delete',
  schedule: 'cloudscheduler.jobs.delete',
};

/** What disappears from Google Cloud, in plain words. */
export const EXTERNAL_RESOURCE_DELETES: Record<ExternalResourceType, string> = {
  service: 'the Cloud Run service and every revision of it',
  job: 'the Cloud Run job and its execution history',
  database: 'the Cloud SQL instance and every database in it',
  secret: 'the secret and every version of it',
  bucket: 'the Cloud Storage bucket',
  schedule: 'the Cloud Scheduler job (what it starts stays as it is)',
};

export const NOT_CREATED_BY_SOLDECK_MESSAGE = "Soldeck didn't create this. Deleting it removes it from Google Cloud.";

/** The warning every deletion of an External Resource asks about. Names the other install when Soldeck knows of one. */
export function notCreatedBySoldeckWarning(foreignInstall?: Pick<ForeignInstallMarker, 'owner'> | boolean | null): OverridableWarning {
  const other = foreignInstall && (foreignInstall === true || foreignInstall.owner !== 'this_install_unrecorded');
  return {
    code: 'not_created_by_soldeck',
    message: other
      ? `${NOT_CREATED_BY_SOLDECK_MESSAGE} Another Soldeck install manages it, so deleting it here can break what that install runs.`
      : NOT_CREATED_BY_SOLDECK_MESSAGE,
  };
}

/**
 * The warning a traffic or domain change on a Cloud Run service Soldeck did not create asks about,
 * unless the user chose not to be asked for that service ("Change without asking").
 */
export function externalServiceChangeWarning(serviceName: string, change: 'traffic' | 'domains'): OverridableWarning {
  return {
    code: 'not_created_by_soldeck',
    message: `Soldeck didn't create ${serviceName}. This changes its ${change} in Google Cloud.`,
  };
}

export class ExternalResourceDeleteError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
    this.name = 'ExternalResourceDeleteError';
  }
}

export interface ExternalResourceDeleteRequest {
  /** The typed resource name, or null when the request carries none. */
  nameConfirmation: string | null;
  /** Databases: what happens to the data. Null when the request carries no choice. */
  backup: DatabaseDeletionBackup | null;
  /** Buckets: also delete every object in it (never implied). */
  deleteObjects: boolean;
}

/**
 * Parses the delete body (after `confirmOverrides` was split off). An empty body is valid here: the
 * caller answers it with the list of warnings. Unknown fields are refused.
 */
export function parseExternalResourceDeleteRequest(input: unknown): ExternalResourceDeleteRequest {
  if (input === undefined || input === null) return { nameConfirmation: null, backup: null, deleteObjects: false };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ExternalResourceDeleteError('invalid_request', 'Send a JSON object.', 400);
  }
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== 'nameConfirmation' && key !== 'backup' && key !== 'deleteObjects')) {
    throw new ExternalResourceDeleteError('invalid_request', 'The delete request has an unknown setting.', 400);
  }
  if (body.nameConfirmation !== undefined && typeof body.nameConfirmation !== 'string') {
    throw new ExternalResourceDeleteError('invalid_request', 'The typed name must be text.', 400);
  }
  if (body.deleteObjects !== undefined && typeof body.deleteObjects !== 'boolean') {
    throw new ExternalResourceDeleteError('invalid_request', 'Choose whether to delete the objects in the bucket.', 400);
  }
  return {
    nameConfirmation: body.nameConfirmation ?? null,
    backup: body.backup === undefined ? null : parseDatabaseDeletionBackup(body.backup),
    deleteObjects: body.deleteObjects === true,
  };
}

/** What the delete dialog needs before it asks: the warnings, the permission, and what is known about the resource. */
export interface ExternalResourceDeletePreview {
  resource: Pick<ExternalResource, 'id' | 'resourceType' | 'nativeName' | 'region' | 'projectId' | 'cloudTargetId' | 'cloudTargetDisplayName'>;
  /** The Google permission the delete needs in this project. */
  permission: string;
  /** Everything the server will ask to confirm for a plain delete, known in advance. */
  warnings: OverridableWarning[];
  /** A reason the delete cannot start right now (another change is running), or null. */
  blocker: { code: string; message: string } | null;
  /** Databases only. */
  database?: {
    /** True when Google reported deletion protection at the last sync. Google refuses the delete until it is off. */
    deletionProtection: boolean;
    /** A read replica is deleted without a final backup of its own (its primary keeps the data). */
    replicaOf: string | null;
  };
  /** Buckets only. */
  bucket?: {
    /** Null when Soldeck could not look inside the bucket. */
    objects: BucketObjectSummary | null;
    retentionLocked: boolean;
    /**
     * How long Cloud Storage keeps the bucket and its files after deletion (soft delete), in
     * seconds: 0 when soft delete is off, null when Soldeck could not read the bucket.
     */
    softDeleteRetentionSeconds: number | null;
  };
}

export interface ExternalResourceDeleteAccepted {
  operation: OperationRecord;
}

/** Stored as `operations.result` of a finished `external_resource_delete`. */
export interface ExternalResourceDeleteResult {
  deleted: { resourceType: DirectDeleteResourceType; name: string; region: string; projectId: string };
  /** Google no longer had it when Soldeck asked. */
  alreadyGone: boolean;
  /** The final backup Cloud SQL keeps, when one was asked for. */
  finalBackup: { retentionDays: number; keepExistingBackups: boolean } | null;
}

export interface GoogleResourceTarget {
  projectId: string;
  resourceType: DirectDeleteResourceType;
  nativeName: string;
  region: string;
}

export interface GoogleResourceDeletionOptions {
  /** Databases: required for a primary instance. */
  backup?: DatabaseDeletionBackup;
  /** Databases: set for a read replica (deleted without a backup choice). */
  replicaOf?: string | null;
  signal?: AbortSignal;
}

export interface GoogleResourceDeletion {
  alreadyGone: boolean;
  /** Plain sentences about what happened, for the Operation log. */
  logs: string[];
}

/**
 * "Delete this discovered resource in Google as the user." One call deletes one resource through
 * its Google API with the signed-in account's credentials and returns once Google finished
 * (long-running operations are polled to completion). A resource that is already gone is a success.
 */
export interface GoogleResourceDeletionPort {
  deleteResourceInGoogleAsUser(target: GoogleResourceTarget, options?: GoogleResourceDeletionOptions): Promise<GoogleResourceDeletion>;
}

/** Google did not delete it. `message` is Google's reason in plain words, ready to show. */
export class GoogleResourceDeletionError extends Error {
  constructor(readonly code: 'permission_denied' | 'refused' | 'unavailable' | 'sign_in_required', message: string) {
    super(message);
    this.name = 'GoogleResourceDeletionError';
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
