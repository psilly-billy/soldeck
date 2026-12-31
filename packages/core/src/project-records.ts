import { createHash } from 'node:crypto';
import { environmentStatePrefix } from './audit-teardown';
import { isUuid, type ProtectionTier } from './applications';
import type { DeploymentSourceConfig } from './deployments';
import type { BucketLifecycle, BucketSpec, DatabaseReadReplicaSpec, DatabaseSpec, JobSpec, SecretMetadata } from './managed-extras';
import type { ServiceSpec, WorkloadEnvVar } from './managed-resources';
import type { AdoptionDependency, AdoptionLimitation, ServiceAdoptionSummary, ServiceNativeIdentity } from './resource-adoption';
import type { StateBucketSource } from './state-location';
import type { TopicPushTarget, TopicSpec } from './topics';
import type { AlertSpec } from './alerts';
import type { ServiceFirewall } from './service-firewall';
import type { ServiceCdn } from './service-cdn';

/*
 * The records copy: one JSON object per environment, `soldeck/<org>/<env>/records.json`, in the
 * bucket that holds that environment's OpenTofu state (next to `default.tfstate` and the install
 * marker `install.json`). It holds what Soldeck's own database knows about the environment, so a
 * new install can rebuild the environment after the database is lost (docs/adr/0016).
 *
 * What goes in is an allow-list, field by field: the application, the environment and its
 * settings, every resource spec, deployment sources (repository and branch) and plain environment
 * variables. Secret values, tokens, access keys, sessions, users, emails and history are never
 * read into it. A field that is not on the list below is dropped, also when it is added to a
 * spec later (the shapes are typed against the spec interfaces, so such a change does not compile
 * until someone decides whether the new field belongs in the copy).
 *
 * The OpenTofu GCS backend reads only `<name>.tfstate` and `<name>.tflock` under the prefix, so
 * this object is invisible to it, like the install marker.
 */

export const ENVIRONMENT_RECORDS_FILE = 'records.json';
/** The `format` field: tells a records copy apart from any other JSON object. */
export const ENVIRONMENT_RECORDS_FORMAT = 'soldeck-environment-records';
/**
 * Raise it whenever a field is added to the copy (a spec field included): an older reader of the
 * same version would drop the new field without a word, and a rebuild from its reading would lose
 * that setting. A reader refuses a newer version instead (`newer_format`). The allow-listed paths
 * of each version are pinned in tests/records-copy.test.ts, so a new field does not pass the
 * tests until this number is raised with it.
 */
export const ENVIRONMENT_RECORDS_FORMAT_VERSION = 11;

/** `soldeck/<org>/<env>/records.json` in the environment's state bucket. */
export function environmentRecordsKey(scope: { organizationId: string; environmentId: string }): string {
  return `${environmentStatePrefix(scope)}/${ENVIRONMENT_RECORDS_FILE}`;
}

/**
 * The "Records copy" line of an environment whose project has no records bucket that Soldeck knows
 * of. Soldeck learns a project's records bucket with the first change it applies there (it reuses
 * the project's bucket, or creates one), so before that it says only what it knows: it has not used
 * one yet. It never claims the project has none. Fake cloud mode keeps no records bucket at all.
 */
export function noRecordsBucketMessage(options: { fake?: boolean } = {}): string {
  return options.fake
    ? 'Fake cloud mode keeps no records bucket, so Soldeck saves no records copy here.'
    : 'Soldeck has not used a records bucket in this project yet. With the first change you apply, it uses the '
      + "project's records bucket (or creates one if there is none) and saves the copy then.";
}

export type RecordedResourceType = 'service' | 'job' | 'database' | 'secret' | 'bucket' | 'topic' | 'alert';
export const RECORDED_RESOURCE_TYPES: readonly RecordedResourceType[] = ['service', 'job', 'database', 'secret', 'bucket', 'topic', 'alert'];
export type RecordedResourceStatus = 'pending' | 'healthy' | 'failed';
const RESOURCE_STATUSES: readonly RecordedResourceStatus[] = ['pending', 'healthy', 'failed'];

/** A deployment source as the copy keeps it: repository, branch and build choices. Never a token. */
export type RecordedDeploymentSource =
  | Pick<DeploymentSourceConfig, 'sourceType' | 'repo' | 'branch' | 'buildStrategy'> &
    Partial<Pick<DeploymentSourceConfig, 'automaticDeploy' | 'webhookMode' | 'pushDetection' | 'githubInstallationId' |
      'githubRepositoryId' | 'preDeployMigrationJobId'>>
  | { sourceType: 'image_digest'; image: string };

export interface RecordedAdoption {
  identity: ServiceNativeIdentity;
  adoptedAt: string;
  dependencies: Omit<AdoptionDependency, 'consoleUrl'>[];
  limitations: AdoptionLimitation[];
}

export interface RecordedResource {
  id: string;
  type: RecordedResourceType;
  name: string;
  computeDriver: 'cloud_run' | null;
  status: RecordedResourceStatus;
  /** The saved spec, allow-listed per type (see the shapes below). */
  spec: Record<string, unknown>;
  /** The spec last applied in Google Cloud, allow-listed the same way; null before the first apply. */
  appliedSpec: Record<string, unknown> | null;
  /** Set for a Cloud Run service added from Google Cloud ("adopted"). */
  adoption: RecordedAdoption | null;
  deploymentSource: RecordedDeploymentSource | null;
  /**
   * A service whose automatic promotion is paused: its traffic stays where it is when its settings
   * change. Always false for other types.
   */
  trafficPaused: boolean;
  /** Why it was paused, when it is and a reason was kept. */
  trafficPausedReason: string | null;
}

/**
 * A database added from Google Cloud that a workload of the environment is bound to. `id` is the
 * writing database's row id, which `externalDatabaseIds` in the specs name; another database maps
 * the identity (project, region, instance name) to its own row.
 */
export interface RecordedExternalDatabase {
  id: string;
  projectId: string;
  region: string;
  instanceName: string;
}

export interface EnvironmentRecords {
  format: typeof ENVIRONMENT_RECORDS_FORMAT;
  formatVersion: number;
  /** The database schema version of the install that wrote it. */
  schemaVersion: number;
  /** The install that wrote it (full id). */
  installId: string;
  /**
   * The database that wrote it: a random id of that one database, which a take-over never moves
   * to another database. Another id under the same install id is another running copy of the
   * install. Not part of the content hash.
   */
  instanceId: string;
  /** ISO time. Not part of the content hash. */
  writtenAt: string;
  /**
   * The generation of the environment's `default.tfstate` when the copy was written (null: no
   * state object). A state with another generation changed after the copy. Not part of the
   * content hash.
   */
  stateGeneration: string | null;
  organizationId: string;
  application: { id: string; name: string };
  environment: {
    id: string;
    name: string;
    protectionTier: ProtectionTier;
    /** The project's default region at the time of writing. */
    region: string;
    settings: { reviewChanges: boolean; imageKeepCount: number; imageKeepDays: number; imageCleanupDryRun: boolean };
    project: { cloudTargetId: string; projectId: string };
    /**
     * Where its OpenTofu state is: bucket, how the bucket was chosen, and the prefix (which holds
     * the original organisation id; a rebuild must keep it as it is rather than move the state).
     */
    state: { bucket: string; source: StateBucketSource; prefix: string };
    /** The last change applied to the environment in the writing database, or null before the first. */
    lastApply: { changeId: string; completedAt: string } | null;
  };
  resources: RecordedResource[];
  /** Every external database a resource's spec or applied spec names, sorted by id. */
  externalDatabases: RecordedExternalDatabase[];
}

/** What the database module collects for one environment; raw JSON columns are allow-listed here. */
export interface EnvironmentRecordsSource {
  installId: string;
  instanceId: string;
  schemaVersion: number;
  writtenAt: Date | string;
  stateGeneration?: string | null;
  organizationId: string;
  application: { id: string; name: string };
  environment: {
    id: string; name: string; protectionTier: ProtectionTier;
    reviewChanges: boolean; imageKeepCount: number; imageKeepDays: number; imageCleanupDryRun: boolean;
    lastApply?: { changeId: string; completedAt: Date | string } | null;
  };
  cloudTarget: { id: string; projectId: string; defaultRegion: string; stateBucket: string; stateBucketSource: StateBucketSource };
  resources: {
    id: string; resourceType: string; name: string; computeDriver: string | null; status: string;
    spec: unknown; appliedSpec: unknown; adoption: unknown; deploymentSource: unknown;
    trafficPaused?: boolean; trafficPausedReason?: string | null;
  }[];
  /** External databases the writing database knows; only those the specs name are kept. */
  externalDatabases?: { id: string; projectId: string; region: string; instanceName: string }[];
}

/* ------------------------------------------------------------------------------------------------
 * Allow-list shapes
 * --------------------------------------------------------------------------------------------- */

type Shape =
  | 'string' | 'number' | 'boolean' | 'strings'
  /** An object of string values with user-chosen keys (bucket labels, database flags). */
  | 'string-map'
  | { object: Record<string, Shape> }
  | { array: Shape };

/** Every key of T (also the optional ones) must be decided. */
type ShapeOf<T> = { [K in keyof Required<T>]: Shape };

const ENV_VAR_SHAPE: ShapeOf<WorkloadEnvVar> = { name: 'string', value: 'string' };

/** A firewall rule: `ranges` for an address rule, `countries` for a country rule (service-firewall.ts). */
const FIREWALL_RULE_SHAPE: Record<string, Shape> = { action: 'string', match: 'string', ranges: 'strings', countries: 'strings' };
const FIREWALL_SHAPE: ShapeOf<ServiceFirewall> = {
  rules: { array: { object: FIREWALL_RULE_SHAPE } }, otherwise: 'string', rateLimit: 'number',
};

/** Caching on a service's domains (service-cdn.ts). */
const CDN_SHAPE: ShapeOf<ServiceCdn> = { cache: 'string', lifetime: 'number' };

const SERVICE_SPEC_SHAPE: ShapeOf<ServiceSpec> = {
  externalDatabaseIds: 'strings', name: 'string', port: 'number', cpuPreset: 'string', memoryPreset: 'string',
  maxConcurrency: 'number', requestTimeoutSeconds: 'number', minInstances: 'number', maxInstances: 'number',
  ingress: 'string', allowUnauthenticated: 'boolean', env: { array: { object: ENV_VAR_SHAPE } }, invokers: 'strings',
  ownUrlEnv: 'strings', cpuAlwaysAllocated: 'boolean', domains: 'strings', dnsZone: 'string', domainsOnly: 'boolean',
  firewall: { object: FIREWALL_SHAPE }, cdn: { object: CDN_SHAPE }, computeDriver: 'string',
};

const JOB_SPEC_SHAPE: ShapeOf<JobSpec> = {
  externalDatabaseIds: 'strings', name: 'string', computeDriver: 'string', command: 'strings', args: 'strings',
  schedule: 'string', timeZone: 'string', cpuPreset: 'string', memoryPreset: 'string', env: { array: { object: ENV_VAR_SHAPE } },
  maxRetries: 'number', taskTimeoutSeconds: 'number',
};

const READ_REPLICA_SHAPE: ShapeOf<DatabaseReadReplicaSpec> = {
  name: 'string', region: 'string', tierPreset: 'string', storageGb: 'number', availabilityType: 'string',
};

const DATABASE_SPEC_SHAPE: ShapeOf<DatabaseSpec> = {
  databaseFlags: 'string-map', deletionProtection: 'boolean', readReplicas: { array: { object: READ_REPLICA_SHAPE } },
  name: 'string', postgresVersion: 'string', mysqlVersion: 'string', tierPreset: 'string', storageGb: 'number', privateNetworking: 'boolean',
  boundWorkloads: 'strings', availabilityType: 'string', preferredZone: 'string', backupEnabled: 'boolean',
  backupStartTime: 'string', backupRetention: 'number', backupRetentionCount: 'number', pointInTimeRecovery: 'boolean',
  diskAutoresize: 'boolean', diskAutoresizeLimitGb: 'number', iamAuthEnabled: 'boolean', maxConnections: 'number',
  logMinDurationMs: 'number', pgStatStatements: 'boolean',
};

/** A Secret's spec names it and says whether it has a value and which version; the value itself is never stored. */
const SECRET_SPEC_SHAPE: ShapeOf<SecretMetadata> = {
  name: 'string', boundWorkloads: 'strings', variables: 'string-map', hasValue: 'boolean', version: 'string',
};

const LIFECYCLE_SHAPE: ShapeOf<BucketLifecycle> = { deleteAfterDays: 'number', noncurrentVersionsToKeep: 'number' };

const BUCKET_SPEC_SHAPE: ShapeOf<BucketSpec> = {
  name: 'string', storageClass: 'string', boundWorkloads: 'strings', labels: 'string-map', versioning: 'boolean',
  publicAccessPrevention: 'string', lifecycle: { object: LIFECYCLE_SHAPE },
};

const TOPIC_PUSH_SHAPE: ShapeOf<TopicPushTarget> = { service: 'string', path: 'string' };

const TOPIC_SPEC_SHAPE: ShapeOf<TopicSpec> = {
  name: 'string', publishers: 'strings', push: { array: { object: TOPIC_PUSH_SHAPE } }, pullers: 'strings',
};

const ALERT_SPEC_SHAPE: ShapeOf<AlertSpec> = {
  name: 'string', target: { object: { type: 'string', name: 'string' } }, condition: 'string', threshold: 'number', path: 'string',
  emails: 'strings',
};

const SPEC_SHAPES: Record<RecordedResourceType, Record<string, Shape>> = {
  service: SERVICE_SPEC_SHAPE, job: JOB_SPEC_SHAPE, database: DATABASE_SPEC_SHAPE, secret: SECRET_SPEC_SHAPE, bucket: BUCKET_SPEC_SHAPE,
  topic: TOPIC_SPEC_SHAPE, alert: ALERT_SPEC_SHAPE,
};

/**
 * A Git source: repository, branch, build choices and the GitHub App installation and repository
 * numbers (identifiers, not credentials). The App's keys and tokens are not in the source.
 */
const GIT_SOURCE_SHAPE: ShapeOf<DeploymentSourceConfig> = {
  sourceType: 'string', automaticDeploy: 'boolean', webhookMode: 'string', pushDetection: 'string', repo: 'string',
  branch: 'string', githubInstallationId: 'string', githubRepositoryId: 'string', buildStrategy: 'string',
  preDeployMigrationJobId: 'string',
};
const IMAGE_SOURCE_SHAPE: Record<string, Shape> = { sourceType: 'string', image: 'string' };

const IDENTITY_SHAPE: ShapeOf<ServiceNativeIdentity> = { projectId: 'string', region: 'string', nativeName: 'string' };
/** The console link is left out: it is derived again from the identity. */
const DEPENDENCY_SHAPE: ShapeOf<Omit<AdoptionDependency, 'consoleUrl'>> = {
  resourceType: 'string', nativeName: 'string', resolution: 'string', externalResourceId: 'string',
};
const LIMITATION_SHAPE: ShapeOf<AdoptionLimitation> = { field: 'string', severity: 'string', explanation: 'string' };
const ADOPTION_SHAPE: ShapeOf<ServiceAdoptionSummary> = {
  identity: { object: IDENTITY_SHAPE }, adoptedAt: 'string',
  dependencies: { array: { object: DEPENDENCY_SHAPE } }, limitations: { array: { object: LIMITATION_SHAPE } },
};

function shapePaths(shape: Shape, at: string): string[] {
  if (typeof shape === 'string') return [at];
  if ('array' in shape) return [at, ...shapePaths(shape.array, `${at}[]`)];
  return [at, ...Object.keys(shape.object).sort().flatMap(key => shapePaths(shape.object[key], `${at}.${key}`))];
}

/**
 * Every field the copy keeps of specs, deployment sources and adoption, by path. A change to this
 * list changes what a reader of the same format version can read: tests/records-copy.test.ts pins
 * it to `ENVIRONMENT_RECORDS_FORMAT_VERSION`, so a new field does not pass until the version is raised.
 */
export function environmentRecordsFieldPaths(): string[] {
  return [
    ...RECORDED_RESOURCE_TYPES.flatMap(type => shapePaths({ object: SPEC_SHAPES[type] }, `${type}.spec`)),
    ...shapePaths({ object: GIT_SOURCE_SHAPE }, 'deploymentSource.git'),
    ...shapePaths({ object: IMAGE_SOURCE_SHAPE }, 'deploymentSource.image'),
    ...shapePaths({ object: ADOPTION_SHAPE }, 'adoption'),
  ];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Where a known field whose value had the wrong type was dropped (`resources[2].spec.port`). The
 * writer logs them: such a value is lost from the copy, so it must not go unnoticed.
 */
export type DroppedFieldSink = (path: string) => void;

/** The value reduced to its shape, or undefined when it does not fit (it is then left out). */
function pick(value: unknown, shape: Shape, at = '', dropped?: DroppedFieldSink): unknown {
  const result = pickInner(value, shape, at, dropped);
  if (result === undefined && value !== undefined && value !== null) dropped?.(at);
  return result;
}

function pickInner(value: unknown, shape: Shape, at: string, dropped?: DroppedFieldSink): unknown {
  if (shape === 'string') return typeof value === 'string' ? value : undefined;
  if (shape === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  if (shape === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (shape === 'strings') {
    if (!Array.isArray(value)) return undefined;
    value.forEach((item, index) => { if (typeof item !== 'string') dropped?.(`${at}[${index}]`); });
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (shape === 'string-map') {
    if (!isPlainObject(value)) return undefined;
    for (const [key, inner] of Object.entries(value)) if (typeof inner !== 'string') dropped?.(`${at}.${key}`);
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  }
  if ('array' in shape) {
    if (!Array.isArray(value)) return undefined;
    return value.map((item, index) => pick(item, shape.array, `${at}[${index}]`, dropped)).filter(item => item !== undefined);
  }
  if (!isPlainObject(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(shape.object)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const picked = pick(value[key], inner, at ? `${at}.${key}` : key, dropped);
    if (picked !== undefined) result[key] = picked;
  }
  return result;
}

function pickObject(value: unknown, shape: Record<string, Shape>, at = '', dropped?: DroppedFieldSink): Record<string, unknown> | null {
  return isPlainObject(value) ? pick(value, { object: shape }, at, dropped) as Record<string, unknown> : null;
}

function recordedSource(value: unknown): RecordedDeploymentSource | null {
  if (!isPlainObject(value)) return null;
  if (value.sourceType === 'git_cloud_build') {
    const source = pickObject(value, GIT_SOURCE_SHAPE) as RecordedDeploymentSource;
    return typeof (source as { repo?: unknown }).repo === 'string' && typeof (source as { branch?: unknown }).branch === 'string'
      ? source : null;
  }
  if (value.sourceType === 'image_digest' && typeof value.image === 'string') {
    return pickObject(value, IMAGE_SOURCE_SHAPE) as RecordedDeploymentSource;
  }
  return null;
}

function recordedAdoption(value: unknown): RecordedAdoption | null {
  const adoption = pickObject(value, ADOPTION_SHAPE) as Partial<RecordedAdoption> | null;
  const identity = adoption?.identity as Partial<ServiceNativeIdentity> | undefined;
  if (!adoption || !identity?.projectId || !identity.region || !identity.nativeName) return null;
  return {
    identity: identity as ServiceNativeIdentity,
    adoptedAt: typeof adoption.adoptedAt === 'string' ? adoption.adoptedAt : '',
    dependencies: adoption.dependencies ?? [],
    limitations: adoption.limitations ?? [],
  };
}

function compareResources(a: RecordedResource, b: RecordedResource) {
  return a.type.localeCompare(b.type) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/**
 * The records copy of one environment, from what the database module collected. Everything raw
 * (specs, adoption, deployment source) goes through the allow-list; a resource of an unknown type
 * is left out.
 */
export function buildEnvironmentRecords(source: EnvironmentRecordsSource, options: { dropped?: DroppedFieldSink } = {}): EnvironmentRecords {
  const { environment, cloudTarget } = source;
  const resources: RecordedResource[] = [];
  for (const row of source.resources) {
    const type = row.resourceType as RecordedResourceType;
    if (!RECORDED_RESOURCE_TYPES.includes(type)) continue;
    const shape = SPEC_SHAPES[type];
    const at = `${type} ${row.name}`;
    const paused = type === 'service' && row.trafficPaused === true;
    resources.push({
      id: row.id.toLowerCase(),
      type,
      name: row.name,
      computeDriver: row.computeDriver === 'cloud_run' ? 'cloud_run' : null,
      status: RESOURCE_STATUSES.includes(row.status as RecordedResourceStatus) ? row.status as RecordedResourceStatus : 'pending',
      spec: pickObject(row.spec, shape, `${at}: spec`, options.dropped) ?? {},
      appliedSpec: pickObject(row.appliedSpec, shape, `${at}: appliedSpec`, options.dropped),
      adoption: type === 'service' ? recordedAdoption(row.adoption) : null,
      deploymentSource: type === 'service' || type === 'job' ? recordedSource(row.deploymentSource) : null,
      trafficPaused: paused,
      trafficPausedReason: paused && typeof row.trafficPausedReason === 'string' && row.trafficPausedReason ? row.trafficPausedReason : null,
    });
  }
  resources.sort(compareResources);
  const named = new Set<string>();
  for (const resource of resources) {
    for (const spec of [resource.spec, resource.appliedSpec]) {
      const ids = spec?.externalDatabaseIds;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') named.add(id.toLowerCase());
    }
  }
  const externalDatabases: RecordedExternalDatabase[] = [];
  for (const database of source.externalDatabases ?? []) {
    const id = database.id.toLowerCase();
    if (!named.has(id) || externalDatabases.some(known => known.id === id)) continue;
    if (![database.projectId, database.region, database.instanceName].every(value => typeof value === 'string' && value)) continue;
    externalDatabases.push({ id, projectId: database.projectId, region: database.region, instanceName: database.instanceName });
  }
  externalDatabases.sort((a, b) => a.id.localeCompare(b.id));
  const lastApply = environment.lastApply && isUuid(environment.lastApply.changeId)
    ? {
      changeId: environment.lastApply.changeId.toLowerCase(),
      completedAt: typeof environment.lastApply.completedAt === 'string'
        ? environment.lastApply.completedAt : environment.lastApply.completedAt.toISOString(),
    }
    : null;
  return {
    format: ENVIRONMENT_RECORDS_FORMAT,
    formatVersion: ENVIRONMENT_RECORDS_FORMAT_VERSION,
    schemaVersion: source.schemaVersion,
    installId: source.installId.toLowerCase(),
    instanceId: source.instanceId.toLowerCase(),
    writtenAt: typeof source.writtenAt === 'string' ? source.writtenAt : source.writtenAt.toISOString(),
    stateGeneration: typeof source.stateGeneration === 'string' && /^[1-9][0-9]*$/.test(source.stateGeneration) ? source.stateGeneration : null,
    organizationId: source.organizationId.toLowerCase(),
    application: { id: source.application.id.toLowerCase(), name: source.application.name },
    environment: {
      id: environment.id.toLowerCase(),
      name: environment.name,
      protectionTier: environment.protectionTier,
      region: cloudTarget.defaultRegion,
      settings: {
        reviewChanges: environment.reviewChanges,
        imageKeepCount: environment.imageKeepCount,
        imageKeepDays: environment.imageKeepDays,
        imageCleanupDryRun: environment.imageCleanupDryRun,
      },
      project: { cloudTargetId: cloudTarget.id.toLowerCase(), projectId: cloudTarget.projectId },
      state: {
        bucket: cloudTarget.stateBucket,
        source: cloudTarget.stateBucketSource,
        prefix: environmentStatePrefix({ organizationId: source.organizationId.toLowerCase(), environmentId: environment.id.toLowerCase() }),
      },
      lastApply,
    },
    resources,
    externalDatabases,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Bytes and hash
 * --------------------------------------------------------------------------------------------- */

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

/** The object's bytes: keys sorted, two-space indent, newline at the end. */
export function serializeEnvironmentRecords(records: EnvironmentRecords): Buffer {
  return Buffer.from(JSON.stringify(canonical(records), null, 2) + '\n');
}

/**
 * SHA-256 of the content without `writtenAt`, `instanceId` and `stateGeneration` (facts about the
 * write, not about the environment): the same records give the same hash whenever and by whichever
 * database of the install they are built. The writer writes only when this changes.
 */
export function environmentRecordsContentHash(records: EnvironmentRecords): string {
  const { writtenAt: _writtenAt, instanceId: _instanceId, stateGeneration: _stateGeneration, ...content } = records;
  return createHash('sha256').update(JSON.stringify(canonical(content))).digest('hex');
}

/* ------------------------------------------------------------------------------------------------
 * Reading
 * --------------------------------------------------------------------------------------------- */

export type EnvironmentRecordsErrorCode =
  /** Not JSON, or not a records copy at all. */
  | 'not_records'
  /** Written by a newer Soldeck with a records format this one does not know. */
  | 'newer_format'
  /** Written by an install whose database schema is newer than `currentSchemaVersion`. */
  | 'newer_schema'
  /** A records copy, but a required field is missing or wrong. */
  | 'invalid';

export class EnvironmentRecordsError extends Error {
  constructor(readonly code: EnvironmentRecordsErrorCode, message: string) {
    super(message);
    this.name = 'EnvironmentRecordsError';
  }
}

function invalid(what: string): never {
  throw new EnvironmentRecordsError('invalid', `This records copy cannot be used: ${what}.`);
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value) invalid(`${what} is missing`);
  return value;
}

function requireUuid(value: unknown, what: string): string {
  if (!isUuid(value)) invalid(`${what} is not a valid id`);
  return value.toLowerCase();
}

function requireInteger(value: unknown, what: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) invalid(`${what} is not a valid number`);
  return value;
}

function requireBoolean(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') invalid(`${what} is missing`);
  return value;
}

function requireObject(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(`${what} is missing`);
  return value;
}

export interface ParseEnvironmentRecordsOptions {
  /** This install's database schema version: a copy written by a newer schema is refused. */
  currentSchemaVersion?: number;
}

/**
 * Reads a records copy (the object's bytes, its text, or already parsed JSON). Refuses, with one
 * plain sentence in `EnvironmentRecordsError`, anything that is not a records copy, a newer
 * records format, a newer database schema (when `currentSchemaVersion` is given) and a copy with
 * missing or wrong fields. What it returns went through the same allow-list as when it was
 * written, so a field added to the object by hand is dropped.
 */
export function parseEnvironmentRecords(input: Buffer | string | unknown, options: ParseEnvironmentRecordsOptions = {}): EnvironmentRecords {
  let value: unknown = input;
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    try {
      value = JSON.parse(typeof input === 'string' ? input : input.toString('utf8'));
    } catch {
      throw new EnvironmentRecordsError('not_records', 'This object is not a Soldeck records copy: it is not valid JSON.');
    }
  }
  if (!isPlainObject(value) || value.format !== ENVIRONMENT_RECORDS_FORMAT) {
    throw new EnvironmentRecordsError('not_records', 'This object is not a Soldeck records copy.');
  }
  const formatVersion = requireInteger(value.formatVersion, 'the records format version', 1);
  if (formatVersion > ENVIRONMENT_RECORDS_FORMAT_VERSION) {
    throw new EnvironmentRecordsError('newer_format',
      `This records copy was written by a newer version of Soldeck (records format ${formatVersion}; this version reads up to ${ENVIRONMENT_RECORDS_FORMAT_VERSION}). Update Soldeck, then try again.`);
  }
  const schemaVersion = requireInteger(value.schemaVersion, 'the database schema version', 1);
  if (options.currentSchemaVersion !== undefined && schemaVersion > options.currentSchemaVersion) {
    throw new EnvironmentRecordsError('newer_schema',
      `This records copy was written by a newer version of Soldeck (database schema ${schemaVersion}; this install has ${options.currentSchemaVersion}). Update Soldeck, then try again.`);
  }
  const installId = requireUuid(value.installId, 'the writing install');
  const instanceId = requireUuid(value.instanceId, 'the writing database');
  if (value.stateGeneration !== null && (typeof value.stateGeneration !== 'string' || !/^[1-9][0-9]*$/.test(value.stateGeneration))) {
    invalid('the state generation is not valid');
  }
  const writtenAt = requireString(value.writtenAt, 'the time written');
  if (Number.isNaN(Date.parse(writtenAt))) invalid('the time written is not a date');
  const organizationId = requireUuid(value.organizationId, 'the organisation');
  const application = requireObject(value.application, 'the application');
  const environment = requireObject(value.environment, 'the environment');
  const settings = requireObject(environment.settings, 'the environment settings');
  const project = requireObject(environment.project, 'the project');
  const state = requireObject(environment.state, 'the state location');
  if (environment.protectionTier !== 'standard' && environment.protectionTier !== 'protected') invalid('the protection tier is unknown');
  if (state.source !== 'project' && state.source !== 'legacy') invalid('the state location is unknown');
  if (!Array.isArray(value.resources)) invalid('the resource list is missing');
  const resources = value.resources.map((raw, index) => {
    const resource = requireObject(raw, `resource ${index + 1}`);
    const type = resource.type as RecordedResourceType;
    if (!RECORDED_RESOURCE_TYPES.includes(type)) invalid(`resource ${index + 1} has an unknown type`);
    if (!RESOURCE_STATUSES.includes(resource.status as RecordedResourceStatus)) invalid(`resource ${index + 1} has an unknown status`);
    return {
      id: requireUuid(resource.id, `resource ${index + 1}`),
      resourceType: type,
      name: requireString(resource.name, `the name of resource ${index + 1}`),
      computeDriver: resource.computeDriver === 'cloud_run' ? 'cloud_run' : null,
      status: resource.status as string,
      spec: requireObject(resource.spec, `the spec of resource ${index + 1}`),
      appliedSpec: resource.appliedSpec ?? null,
      adoption: resource.adoption ?? null,
      deploymentSource: resource.deploymentSource ?? null,
      trafficPaused: requireBoolean(resource.trafficPaused, `the traffic pause of resource ${index + 1}`),
      trafficPausedReason: typeof resource.trafficPausedReason === 'string' ? resource.trafficPausedReason : null,
    };
  });
  if (!Array.isArray(value.externalDatabases)) invalid('the external database list is missing');
  const externalDatabases = value.externalDatabases.map((raw, index) => {
    const database = requireObject(raw, `external database ${index + 1}`);
    return {
      id: requireUuid(database.id, `external database ${index + 1}`),
      projectId: requireString(database.projectId, `the project of external database ${index + 1}`),
      region: requireString(database.region, `the region of external database ${index + 1}`),
      instanceName: requireString(database.instanceName, `the instance name of external database ${index + 1}`),
    };
  });
  let lastApply: { changeId: string; completedAt: string } | null = null;
  if (environment.lastApply !== null) {
    const raw = requireObject(environment.lastApply, 'the last apply');
    lastApply = { changeId: requireUuid(raw.changeId, 'the last apply'), completedAt: requireString(raw.completedAt, 'the time of the last apply') };
  }
  const records = buildEnvironmentRecords({
    installId, instanceId, schemaVersion, writtenAt, organizationId, externalDatabases,
    stateGeneration: value.stateGeneration as string | null,
    application: { id: requireUuid(application.id, 'the application'), name: requireString(application.name, 'the application name') },
    environment: {
      id: requireUuid(environment.id, 'the environment'),
      name: requireString(environment.name, 'the environment name'),
      protectionTier: environment.protectionTier,
      reviewChanges: requireBoolean(settings.reviewChanges, 'the review setting'),
      imageKeepCount: requireInteger(settings.imageKeepCount, 'the image keep count', 1),
      imageKeepDays: requireInteger(settings.imageKeepDays, 'the image keep days', 1),
      imageCleanupDryRun: requireBoolean(settings.imageCleanupDryRun, 'the image cleanup setting'),
      lastApply,
    },
    cloudTarget: {
      id: requireUuid(project.cloudTargetId, 'the project'),
      projectId: requireString(project.projectId, 'the project id'),
      defaultRegion: requireString(environment.region, 'the region'),
      stateBucket: requireString(state.bucket, 'the state bucket'),
      stateBucketSource: state.source,
    },
    resources,
  });
  // The prefix is kept as written: it holds the organisation id of the install that made the
  // environment, which a rebuild must keep (the state is never moved).
  records.environment.state.prefix = requireString(state.prefix, 'the state prefix');
  if (records.environment.state.prefix !== environmentStatePrefix({ organizationId, environmentId: records.environment.id })) {
    invalid('the state prefix does not match the organisation and environment');
  }
  records.formatVersion = formatVersion;
  return records;
}
