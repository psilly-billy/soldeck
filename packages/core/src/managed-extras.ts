import {
  parseExternalDatabaseIds, InvalidManagedResource, parseCpuMemory, parseWorkloadEnv, WORKLOAD_ENV_LIMITS,
  workloadEnvVarNameProblem, type ComputeDriver, type cpuPresets, type memoryPresets, type WorkloadEnvVar,
} from './managed-resources';
import { cronScheduleProblem } from './cron-schedule';
import { scheduleTimeZoneProblem, storedScheduleTimeZone } from './schedule-time-zones';
import {
  type DatabaseEngine, MAX_CONNECTIONS_RANGE, mysqlMajorVersion, POSTGRES_ONLY_DATABASE_SETTINGS, postgresOnlySettingMessage,
} from './database-engines';

export const databaseTiers = ['micro', 'small', 'medium', 'large', 'xlarge'] as const;
/**
 * The sizes a read replica may have: every dedicated-core size. A replica serves reads that would
 * otherwise load the primary, so the shared-core micro size, with a fraction of one CPU, is not
 * offered. A replica's size is chosen on its own: it need not match its primary's.
 */
export const replicaTiers = ['small', 'medium', 'large', 'xlarge'] as const;
export const databaseAvailabilityTypes = ['ZONAL', 'REGIONAL'] as const;
/**
 * What a new database gets for each setting the request leaves out. Point-in-time recovery and
 * deletion protection are on: Google keeps the recovery logs at no extra charge (see
 * `POINT_IN_TIME_RECOVERY_COST` in gcp-prices.ts), and deletion protection stops an accidental delete
 * in the Cloud Console, gcloud or Soldeck until someone turns it off. Point-in-time recovery needs
 * automated backups: without backups it stays off. An edit that leaves either out keeps what the
 * database has (`keptSafetySettings`), so a database created before these defaults is never changed.
 */
export const databaseDefaults = {
  availabilityType: 'ZONAL',
  backupEnabled: true,
  backupStartTime: '03:00',
  backupRetentionCount: 7,
  pointInTimeRecovery: true,
  diskAutoresize: true,
  iamAuthEnabled: false,
  deletionProtection: true,
} as const;

/**
 * The point-in-time recovery and deletion protection an edit stores. A request that names one of them
 * sets it; a request that leaves it out keeps what the stored database has (a database stored before
 * the safer defaults has no `deletionProtection` field and keeps it off; it has `pointInTimeRecovery`
 * as it was saved). A new database (`stored` undefined) keeps the defaults `parseDatabaseSpec` chose.
 * Turning backups off also turns point-in-time recovery off, as the parser requires.
 */
export function keptSafetySettings(spec: DatabaseSpec, input: unknown, stored: unknown): DatabaseSpec {
  const given = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const previous = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Partial<DatabaseSpec> : undefined;
  if (!previous) return spec;
  const kept = { ...spec };
  if (given.deletionProtection === undefined) {
    if (previous.deletionProtection === undefined) delete kept.deletionProtection;
    else kept.deletionProtection = previous.deletionProtection === true;
  }
  if (given.pointInTimeRecovery === undefined) {
    kept.pointInTimeRecovery = previous.pointInTimeRecovery === true && kept.backupEnabled !== false;
    // The same rules the parser checks against the setting the request named.
    if (!kept.pointInTimeRecovery && kept.availabilityType === 'REGIONAL') {
      throw new InvalidManagedResource('Regional availability requires a dedicated tier and point-in-time recovery.');
    }
    if (!kept.pointInTimeRecovery && kept.readReplicas?.length) {
      throw new InvalidManagedResource('Read replicas require automated backups and point-in-time recovery.');
    }
  }
  return kept;
}

/** The smallest default storage growth limit, in GB. */
export const DEFAULT_DISK_GROWTH_LIMIT_FLOOR_GB = 100;

/**
 * The storage growth limit a new database gets when none is chosen: twice the chosen size, and at
 * least 100 GB. Cloud SQL storage that grew can never be made smaller, so growth without a limit is a
 * cost without a ceiling; twice the size leaves room for real growth and stops a runaway (a stuck
 * replication slot, a log table nobody prunes) at a size whose price is known. The limit can be
 * changed, or set to 0 for no limit, at any time. Databases created before the default keep what they
 * have: see `upsertDatabase` and docs/databases.md.
 */
export function defaultDiskGrowthLimitGb(storageGb: number): number {
  return Math.min(65536, Math.max(DEFAULT_DISK_GROWTH_LIMIT_FLOOR_GB, storageGb * 2));
}
export const bucketStorageClasses = ['STANDARD', 'NEARLINE', 'ARCHIVE'] as const;
export const managedExtraTypes = ['database', 'secret', 'bucket', 'job', 'topic', 'alert'] as const;
export type ManagedExtraType = typeof managedExtraTypes[number];

export interface DatabaseReadReplicaSpec {
  name: string;
  region?: string;
  tierPreset: typeof replicaTiers[number];
  storageGb: number;
  availabilityType?: 'ZONAL' | 'REGIONAL';
}

export interface DatabaseSpec {
  databaseFlags?: Record<string, string>;
  deletionProtection?: boolean;
  readReplicas?: DatabaseReadReplicaSpec[];
  name: string;
  /** Exactly one of the two versions is set: it names the engine (see database-engines.ts). */
  postgresVersion?: string;
  mysqlVersion?: string;
  tierPreset: typeof databaseTiers[number];
  storageGb: number;
  privateNetworking: true;
  boundWorkloads: string[];
  availabilityType?: typeof databaseAvailabilityTypes[number];
  preferredZone?: string;
  backupEnabled?: boolean;
  backupStartTime?: string;
  backupRetention?: number;
  backupRetentionCount?: number;
  pointInTimeRecovery?: boolean;
  diskAutoresize?: boolean;
  diskAutoresizeLimitGb?: number;
  iamAuthEnabled?: boolean;
  maxConnections?: number;
  logMinDurationMs?: number;
  pgStatStatements?: boolean;
}

export interface SecretSpec {
  name: string;
  boundWorkloads: string[];
  /**
   * The variable name a bound Service or Job sees the Secret under, by workload name, when it is not
   * the default (`secretEnvVarName`). A bound workload without an entry gets the default, so a Secret
   * stored before this field existed keeps exactly the variable it had. Every key is a bound workload.
   * Left out when empty.
   */
  variables?: Record<string, string>;
}

export const CLOUD_RUN_RESERVED_ENV_VARS = new Set([
  'PORT',
  'K_SERVICE',
  'K_REVISION',
  'K_CONFIGURATION',
  'SOLDECK_EXTERNAL_DATABASES',
]);

/**
 * Injective mapping from a Secret name (e.g. `db-password`) to its injected Cloud Run
 * env var (`DB_PASSWORD`). Escapes Cloud Run Service/Job reserved names (`PORT`, `K_*`,
 * `CLOUD_RUN_*`) and already-prefixed `SOLDECK_SECRET_*` names so no two valid Secret
 * names can ever collide.
 */
/**
 * The answer when a plain variable and a bound Secret would share a name on a Service or Job. One
 * sentence per direction, with the same remedy, whichever of the two is saved second.
 */
export const secretEnvClash = {
  /** Saving a Service or Job whose plain variable takes a bound Secret's name. */
  variable: (variable: string, secretName: string) =>
    `${variable} is already set from the bound Secret ${secretName}. Rename the variable or unbind the Secret.`,
  /** Binding a Secret to a Service or Job that already has a plain variable of that name. */
  binding: (variable: string, workloadKind: 'Service' | 'Job', workloadName: string) =>
    `${variable} is already a plain variable of the ${workloadKind} ${workloadName}. Rename the variable or unbind the Secret.`,
  /** Two Secrets bound to one Service or Job under the same variable name. */
  secrets: (variable: string, workloadKind: 'Service' | 'Job', workloadName: string, otherSecret: string) =>
    `The ${workloadKind} ${workloadName} already gets ${variable} from the Secret ${otherSecret}. Choose another variable name.`,
};

export function secretEnvVarName(secretName: string): string {
  const base = secretName.replace(/-/g, '_').toUpperCase();
  const needsEscape =
    CLOUD_RUN_RESERVED_ENV_VARS.has(base) ||
    base.startsWith('CLOUD_RUN_') ||
    base.startsWith('SOLDECK_SECRET_');
  return needsEscape ? `SOLDECK_SECRET_${base}` : base;
}

/**
 * The variable name one Service or Job sees a bound Secret under: the name chosen for that workload,
 * or the default named after the Secret. The only place that decides it, so the stored spec, the
 * OpenTofu input, the clash checks, the preview and the pages always agree.
 */
export function secretVariableName(secret: { name: string; variables?: unknown }, workloadName: string): string {
  const chosen = secret.variables && typeof secret.variables === 'object' && !Array.isArray(secret.variables)
    ? (secret.variables as Record<string, unknown>)[workloadName] : undefined;
  return typeof chosen === 'string' && chosen ? chosen : secretEnvVarName(secret.name);
}

/**
 * The chosen variable names as stored: only bound workloads, without the names that equal the
 * default (a workload without an entry gets the default anyway), keys in order. Undefined when none
 * is left, so a Secret whose names are all the default stores exactly what it stored before.
 */
export function storedSecretVariables(secretName: string, boundWorkloads: readonly string[], variables: unknown):
  Record<string, string> | undefined {
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return undefined;
  const fallback = secretEnvVarName(secretName);
  const entries = Object.entries(variables as Record<string, unknown>)
    .filter((entry): entry is [string, string] => boundWorkloads.includes(entry[0]) && typeof entry[1] === 'string'
      && entry[1] !== '' && entry[1] !== fallback)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** True when two stored specs give every workload the same variable names. */
export function sameSecretVariables(a: unknown, b: unknown, secretName: string, boundWorkloads: readonly string[]): boolean {
  const left = storedSecretVariables(secretName, boundWorkloads, a) ?? {};
  const right = storedSecretVariables(secretName, boundWorkloads, b) ?? {};
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A Service or Job as the clash check reads it: its kind, name and plain variables. */
export interface SecretEnvWorkload {
  kind: 'Service' | 'Job';
  name: string;
  env?: readonly { name: string }[];
}

/**
 * The first variable name one workload would get twice, as a plain message, or null: a plain
 * variable named like a bound Secret's variable, or two bound Secrets under one name. `secrets` are
 * every Secret of the environment (those not bound to the workload are skipped). `saving` says which
 * side is being saved, so the message names the remedy from that side.
 */
export function workloadEnvClash(workload: SecretEnvWorkload,
  secrets: readonly { name: string; boundWorkloads?: unknown; variables?: unknown }[], saving: 'workload' | 'secret' = 'workload'): string | null {
  const plain = new Set((workload.env ?? []).map(variable => variable.name));
  const taken = new Map<string, string>();
  for (const secret of secrets) {
    if (!Array.isArray(secret.boundWorkloads) || !secret.boundWorkloads.includes(workload.name)) continue;
    const variable = secretVariableName(secret, workload.name);
    if (plain.has(variable)) {
      return saving === 'workload' ? secretEnvClash.variable(variable, secret.name) : secretEnvClash.binding(variable, workload.kind, workload.name);
    }
    const other = taken.get(variable);
    if (other !== undefined) return secretEnvClash.secrets(variable, workload.kind, workload.name, other);
    taken.set(variable, secret.name);
  }
  return null;
}

export interface SecretInput extends SecretSpec {
  value?: string;
}

export interface SecretMetadata extends SecretSpec {
  hasValue: boolean;
  version?: string;
}

export const bucketPublicAccessPreventions = ['enforced', 'inherited'] as const;
export type BucketPublicAccessPrevention = typeof bucketPublicAccessPreventions[number];

/** Limits shared by the create/edit form and the server. */
export const BUCKET_LIMITS = {
  /** User labels; Soldeck's own labels (managed-by, soldeck-org, soldeck-env) are added on top. */
  maxLabels: 32,
  deleteAfterDays: { min: 1, max: 3650 },
  noncurrentVersionsToKeep: { min: 1, max: 100 },
} as const;

export const JOB_LIMITS = {
  ...WORKLOAD_ENV_LIMITS,
  maxRetries: { min: 0, max: 10 },
  /** Seconds. Cloud Run's default is 600 (10 minutes); 24 hours is the generally available maximum. */
  taskTimeoutSeconds: { min: 1, max: 86400 },
} as const;

/** Object lifecycle rules Soldeck manages on a Bucket. Each one deletes objects. */
export interface BucketLifecycle {
  /** Delete objects older than this many days (GCS `age` condition). */
  deleteAfterDays?: number;
  /** Keep only this many noncurrent versions of each object (GCS `numNewerVersions`). Needs versioning. */
  noncurrentVersionsToKeep?: number;
}

export interface BucketSpec {
  name: string;
  storageClass: typeof bucketStorageClasses[number];
  boundWorkloads: string[];
  /** User labels, sorted by key. Missing means none. */
  labels?: Record<string, string>;
  /**
   * Object versioning. Missing means Soldeck has never managed it (the bucket keeps its GCS
   * default, off). Stored as `false` only once it has been managed, so turning it off is applied.
   */
  versioning?: boolean;
  /** Missing means `enforced`, Soldeck's default: public access to objects is blocked. */
  publicAccessPrevention?: BucketPublicAccessPrevention;
  /** Missing means no lifecycle rules. */
  lifecycle?: BucketLifecycle;
}

export type JobEnvVar = WorkloadEnvVar;

export interface JobSpec {
  externalDatabaseIds?: string[];
  name: string;
  computeDriver: ComputeDriver;
  command: string[];
  args: string[];
  schedule?: string;
  /**
   * The tz database name the schedule's times are read in. Only with `schedule`. Missing means
   * Etc/UTC (`DEFAULT_SCHEDULE_TIME_ZONE`), which every Job had before it could be chosen; Etc/UTC
   * and UTC are stored as missing, so equal settings compare equal.
   */
  timeZone?: string;
  cpuPreset: typeof cpuPresets[number];
  memoryPreset: typeof memoryPresets[number];
  /** Plain environment variables, in order. Missing means none. Use a Secret for sensitive values. */
  env?: JobEnvVar[];
  /** Retries per failed task. Missing means the Cloud Run default (3). */
  maxRetries?: number;
  /** Task timeout in seconds. Missing means the Cloud Run default (10 minutes). */
  taskTimeoutSeconds?: number;
}

export interface SecretValueTarget {
  organizationId: string;
  environmentId: string;
  projectId: string;
  name: string;
}

export interface SecretValuePort {
  writeVersion(target: SecretValueTarget, value: string): Promise<{ version: string }>;
}

function fields(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidManagedResource('Provide a resource configuration.');
  }
  return input as Record<string, unknown>;
}

const resourceName = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

function nameOf(input: unknown) {
  if (typeof input !== 'string' || !resourceName.test(input)) {
    throw new InvalidManagedResource('Use a name of up to 48 lowercase letters, numbers or hyphens. Start with a letter and end with a letter or number.');
  }
  return input;
}

function stringList(input: unknown, label: string): string[] {
  if (!Array.isArray(input) || input.some(item => typeof item !== 'string' || item.includes('\0'))) {
    throw new InvalidManagedResource(label + ' must be a list of strings.');
  }
  return input;
}

function bindings(input: unknown) {
  const workloads = stringList(input ?? [], 'Bound workloads');
  if (workloads.some(name => !resourceName.test(name))) {
    throw new InvalidManagedResource('Use Service or Job names for bound workloads.');
  }
  return [...new Set(workloads)];
}

function preset<T extends string>(input: unknown, values: readonly T[], label: string): T {
  const value = values.find(option => option === input);
  if (!value) throw new InvalidManagedResource('Choose a supported ' + label + '.');
  return value;
}

function databaseBoolean(input: unknown, label: string): boolean {
  if (typeof input !== 'boolean') throw new InvalidManagedResource(label + ' must be enabled or disabled.');
  return input;
}

function databaseInteger(input: unknown, min: number, max: number, label: string): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < min || input > max) {
    throw new InvalidManagedResource(`Enter a whole ${label} from ${min} to ${max}.`);
  }
  return input;
}

export function postgresMajorVersion(version: unknown): number | null {
  if (typeof version !== 'string') return null;
  const match = /^POSTGRES_(1[3-8])$/.exec(version);
  return match ? Number(match[1]) : null;
}

function parseDatabaseFlags(input: unknown): Record<string, string> {
  const flags = fields(input);
  const entries = Object.entries(flags);
  if (![Object.prototype, null].includes(Object.getPrototypeOf(flags)) || entries.length > 16) {
    throw new InvalidManagedResource('Provide up to 16 custom database flags.');
  }
  const minimums = new Map([['work_mem', 64], ['maintenance_work_mem', 1024]]);
  for (const [name, value] of entries) {
    const minimum = minimums.get(name);
    if (minimum === undefined || typeof value !== 'string' || value.length > 128 ||
        !/^[1-9][0-9]*$/.test(value) || Number(value) < minimum || Number(value) > 2147483647) {
      throw new InvalidManagedResource('Unsupported custom database flag or value.');
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export function parseDatabaseSpec(input: unknown): DatabaseSpec {
  const inputFields = fields(input);
  const allowed = new Set(['name', 'postgresVersion', 'mysqlVersion', 'tierPreset', 'storageGb', 'privateNetworking', 'boundWorkloads',
    'preferredZone', 'availabilityType', 'backupEnabled', 'backupStartTime', 'backupRetention', 'backupRetentionCount',
    'pointInTimeRecovery', 'diskAutoresize', 'diskAutoresizeLimitGb', 'iamAuthEnabled', 'maxConnections', 'logMinDurationMs', 'pgStatStatements', 'readReplicas', 'databaseFlags', 'deletionProtection']);
  if (Object.keys(inputFields).some(key => !allowed.has(key))) {
    throw new InvalidManagedResource('Database settings contain an unknown field.');
  }
  const {
    name, postgresVersion, mysqlVersion, tierPreset, storageGb, privateNetworking = true, boundWorkloads, preferredZone,
    availabilityType = databaseDefaults.availabilityType, backupEnabled = databaseDefaults.backupEnabled,
    backupStartTime = databaseDefaults.backupStartTime, backupRetention,
    backupRetentionCount = backupRetention === undefined ? databaseDefaults.backupRetentionCount : backupRetention,
    pointInTimeRecovery = backupEnabled === false ? false : databaseDefaults.pointInTimeRecovery,
    diskAutoresize = databaseDefaults.diskAutoresize,
    diskAutoresizeLimitGb, iamAuthEnabled = databaseDefaults.iamAuthEnabled,
    maxConnections, logMinDurationMs, pgStatStatements, readReplicas = [], databaseFlags,
    deletionProtection = databaseDefaults.deletionProtection,
  } = inputFields;
  if (postgresVersion !== undefined && mysqlVersion !== undefined) {
    throw new InvalidManagedResource('Choose either a PostgreSQL version or a MySQL version, not both.');
  }
  const engine: DatabaseEngine = mysqlVersion === undefined ? 'postgres' : 'mysql';
  if (engine === 'mysql' && mysqlMajorVersion(mysqlVersion) === null) {
    throw new InvalidManagedResource('Choose MySQL version 8.0 or 8.4.');
  }
  if (postgresVersion === undefined && mysqlVersion === undefined) {
    throw new InvalidManagedResource('Choose a database version: PostgreSQL 13 through 18, or MySQL 8.0 or 8.4.');
  }
  if (engine === 'postgres' && postgresMajorVersion(postgresVersion) === null) {
    throw new InvalidManagedResource('Choose a PostgreSQL version from 13 through 18.');
  }
  // The version field comes right after the name, so a stored PostgreSQL spec keeps its exact shape.
  const version = engine === 'mysql' ? { mysqlVersion: mysqlVersion as string } : { postgresVersion: postgresVersion as string };
  if (engine === 'mysql') {
    for (const field of Object.keys(POSTGRES_ONLY_DATABASE_SETTINGS) as (keyof typeof POSTGRES_ONLY_DATABASE_SETTINGS)[]) {
      if (inputFields[field] !== undefined) throw new InvalidManagedResource(postgresOnlySettingMessage(field));
    }
  }
  const connections = MAX_CONNECTIONS_RANGE[engine];
  if (typeof storageGb !== 'number' || !Number.isInteger(storageGb) || storageGb < 10 || storageGb > 65536) {
    throw new InvalidManagedResource('Enter a whole storage size from 10 to 65536 GB.');
  }
  if (privateNetworking !== true) throw new InvalidManagedResource('Databases require private networking.');
  const tier = preset(tierPreset, databaseTiers, 'Database tier');
  const availability = preset(availabilityType, databaseAvailabilityTypes, 'availability type');
  const backups = databaseBoolean(backupEnabled, 'Automated backups');
  const pitr = databaseBoolean(pointInTimeRecovery, 'Point-in-time recovery');
  if (availability === 'REGIONAL' && (tier === 'micro' || !pitr)) {
    throw new InvalidManagedResource('Regional availability requires a dedicated tier and point-in-time recovery.');
  }
  if (pitr && !backups) throw new InvalidManagedResource('Point-in-time recovery requires automated backups.');
  if (preferredZone !== undefined && (typeof preferredZone !== 'string' || !/^[a-z]+-[a-z]+[0-9]+-[a-z]$/.test(preferredZone))) {
    throw new InvalidManagedResource('Enter a preferred zone such as us-central1-a.');
  }
  if (typeof backupStartTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(backupStartTime)) {
    throw new InvalidManagedResource('Enter a backup time in UTC using HH:MM.');
  }
  if (backupRetention !== undefined && backupRetentionCount !== backupRetention) {
    throw new InvalidManagedResource('Provide either backupRetentionCount or backupRetention, not conflicting values.');
  }
  const autoresize = databaseBoolean(diskAutoresize, 'Automatic storage increases');
  // Not given: a new database's default limit (an edit keeps the stored one, see upsertDatabase).
  const limit = diskAutoresizeLimitGb === undefined ? (autoresize ? defaultDiskGrowthLimitGb(storageGb) : 0)
    : diskAutoresizeLimitGb === 0 ? 0 : databaseInteger(diskAutoresizeLimitGb, storageGb, 65536, 'storage limit in GB');
  if (!autoresize && limit > 0) {
    throw new InvalidManagedResource('Enable automatic storage increases to set a storage growth limit, or set the limit to 0.');
  }
  const primaryName = nameOf(name);
  if (!Array.isArray(readReplicas)) throw new InvalidManagedResource('Read replicas must be a list.');
  if (readReplicas.length && (!backups || !pitr)) {
    throw new InvalidManagedResource('Read replicas require automated backups and point-in-time recovery.');
  }
  const names = new Set([primaryName]);
  const replicas: DatabaseReadReplicaSpec[] = readReplicas.map(input => {
    const replica = fields(input);
    if (Object.keys(replica).some(key => !['name', 'region', 'tierPreset', 'storageGb', 'availabilityType'].includes(key))) {
      throw new InvalidManagedResource('Read replica settings contain an unknown field.');
    }
    const name = nameOf(replica.name);
    if (names.has(name)) throw new InvalidManagedResource('Database instance names must be unique.');
    names.add(name);
    const { region } = replica;
    if (region !== undefined && (typeof region !== 'string' || !/^[a-z]+-[a-z]+[0-9]$/.test(region))) {
      throw new InvalidManagedResource('Enter a read replica region such as us-central1.');
    }
    return {
      name, ...(region === undefined ? {} : { region }),
      tierPreset: preset(replica.tierPreset, replicaTiers, 'read replica tier'),
      storageGb: databaseInteger(replica.storageGb, storageGb, 65536, 'read replica storage size in GB'),
      availabilityType: preset(replica.availabilityType === undefined ? 'ZONAL' : replica.availabilityType,
        databaseAvailabilityTypes, 'read replica availability type'),
    };
  });
  return {
    ...(databaseFlags === undefined ? {} : { databaseFlags: parseDatabaseFlags(databaseFlags) }),
    deletionProtection: databaseBoolean(deletionProtection, 'Deletion protection'),
    readReplicas: replicas,
    name: primaryName, ...version, tierPreset: tier, storageGb, privateNetworking, boundWorkloads: bindings(boundWorkloads),
    availabilityType: availability, ...(preferredZone === undefined ? {} : { preferredZone }),
    backupEnabled: backups, backupStartTime,
    backupRetentionCount: databaseInteger(backupRetentionCount, 1, 365, 'backup count'),
    pointInTimeRecovery: pitr, diskAutoresize: autoresize,
    diskAutoresizeLimitGb: limit, iamAuthEnabled: databaseBoolean(iamAuthEnabled, 'IAM database authentication'),
    ...(maxConnections === undefined ? {} : { maxConnections: databaseInteger(maxConnections, connections.min, connections.max, 'connection limit') }),
    ...(logMinDurationMs === undefined ? {} : { logMinDurationMs: databaseInteger(logMinDurationMs, -1, 2147483647, 'log duration in milliseconds') }),
    ...(pgStatStatements === undefined ? {} : { pgStatStatements: databaseBoolean(pgStatStatements, 'Statement tracking') }),
  };
}

/**
 * Why a new Secret cannot have this name, or null: the variable it is injected as
 * (`secretEnvVarName`) would be one the plain-variable rule refuses (`PORT`, names starting with
 * `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_`). A Secret is injected as an ordinary Cloud Run
 * variable, so the same names are Cloud Run's or Soldeck's. Asked only when a Secret is created:
 * an existing Secret keeps the name, and the variable, it has.
 */
export function secretNameProblem(secretName: string): string | null {
  const variable = secretName.replace(/-/g, '_').toUpperCase();
  return workloadEnvVarNameProblem(variable) === null ? null
    : `A secret named ${secretName} would be injected as ${variable}, a name Cloud Run or Soldeck sets. Choose another name.`;
}

/**
 * The chosen variable names of a request: an object of bound workload name to variable name. A name
 * left empty, or equal to the default, means the default. A name for a workload the Secret is not
 * bound to is refused, and every name passes the plain-variable rule (`workloadEnvVarNameProblem`).
 */
function parseSecretVariables(input: unknown, secretName: string, bound: readonly string[]): Record<string, string> {
  if (input === null || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new InvalidManagedResource('Variable names must be pairs of a Service or Job name and a variable name.');
  }
  const fallback = secretEnvVarName(secretName);
  const chosen: Record<string, string> = {};
  for (const [workload, variable] of Object.entries(input as Record<string, unknown>)) {
    if (typeof variable !== 'string') throw new InvalidManagedResource(`Enter the variable name for ${workload} as text.`);
    if (!bound.includes(workload)) {
      throw new InvalidManagedResource(`A variable name is set for ${workload}, but the Secret is not bound to it. Bind it, or remove the name.`);
    }
    const name = variable.trim();
    if (name === '' || name === fallback) continue;
    const problem = workloadEnvVarNameProblem(name);
    if (problem) throw new InvalidManagedResource(problem);
    chosen[workload] = name;
  }
  return storedSecretVariables(secretName, bound, chosen) ?? {};
}

/**
 * A Secret's name, bindings and chosen variable names. `variables` is in the answer only when the
 * request has it (an empty object when every name is the default): a request without it keeps the
 * names stored for the workloads that stay bound (`upsertSecret`).
 */
export function parseSecretSpec(input: unknown): SecretSpec {
  const { name, boundWorkloads, variables } = fields(input);
  const secretName = nameOf(name);
  const bound = bindings(boundWorkloads);
  return {
    name: secretName, boundWorkloads: bound,
    ...(variables === undefined ? {} : { variables: parseSecretVariables(variables, secretName, bound) }),
  };
}

export function parseSecretMetadata(input: unknown): SecretMetadata {
  const { variables, ...spec } = parseSecretSpec(input);
  const { hasValue, version } = fields(input);
  if (typeof hasValue !== 'boolean' || (version !== undefined &&
      (!hasValue || typeof version !== 'string' || !/^[1-9][0-9]{0,19}$/.test(version)))) {
    throw new InvalidManagedResource('Provide valid Secret metadata.');
  }
  // As stored: chosen names only when there are any.
  return {
    ...spec, ...(variables && Object.keys(variables).length ? { variables } : {}),
    hasValue, ...(version === undefined ? {} : { version }),
  };
}

export function parseSecretInput(input: unknown): SecretInput {
  const spec = parseSecretSpec(input);
  const { value } = fields(input);
  if (value === undefined) return spec;
  if (typeof value !== 'string' || !value.length || new TextEncoder().encode(value).length > 65536) {
    throw new InvalidManagedResource('Enter a Secret value with a size from 1 byte to 64 KiB.');
  }
  return { ...spec, value };
}

/** Label keys Soldeck and Google own. A user can never set, change or remove them. */
export function isReservedLabelKey(key: string): boolean {
  return key === 'managed-by' || key.startsWith('soldeck') || key.startsWith('goog');
}

const labelKeyPattern = /^[a-z][a-z0-9_-]{0,62}$/;
const labelValuePattern = /^[a-z0-9_-]{0,63}$/;

function parseBucketLabels(input: unknown): Record<string, string> | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new InvalidManagedResource('Labels must be key and value pairs.');
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > BUCKET_LIMITS.maxLabels) {
    throw new InvalidManagedResource(`Add up to ${BUCKET_LIMITS.maxLabels} labels.`);
  }
  for (const [key, value] of entries) {
    if (!labelKeyPattern.test(key)) {
      throw new InvalidManagedResource('Use label keys of 1 to 63 lowercase letters, numbers, hyphens or underscores, starting with a letter.');
    }
    if (isReservedLabelKey(key)) {
      throw new InvalidManagedResource(`The label ${key} is reserved for Soldeck and Google. Choose another key.`);
    }
    if (typeof value !== 'string' || !labelValuePattern.test(value)) {
      throw new InvalidManagedResource('Use label values of up to 63 lowercase letters, numbers, hyphens or underscores.');
    }
  }
  if (!entries.length) return undefined;
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as Record<string, string>;
}

function optionalInteger(input: unknown, limits: { min: number; max: number }, message: string): number | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'number' || !Number.isInteger(input) || input < limits.min || input > limits.max) {
    throw new InvalidManagedResource(message);
  }
  return input;
}

/**
 * Google refuses bucket names that start with "goog" or contain "google" or a close misspelling
 * (https://cloud.google.com/storage/docs/buckets#naming). Checked before anything is planned, so the
 * name is refused with a plain reason instead of failing when the change is applied.
 */
export function googleRefusesBucketName(bucketName: string): boolean {
  return /^goog/.test(bucketName) || /g[o0][o0]g(?:le|l3|1e)/.test(bucketName);
}

/**
 * Validates a Bucket spec. `previous` is the stored spec when editing: it decides whether a
 * submitted `versioning: false` is stored (versioning was managed before, so turning it off must be
 * applied) or left out (versioning was never managed, so the edit is not a change).
 */
export function parseBucketSpec(input: unknown, previous?: Partial<BucketSpec> | null): BucketSpec {
  const { name, storageClass, boundWorkloads, labels, versioning, publicAccessPrevention, lifecycle } = fields(input);
  const bucketName = nameOf(name);
  if (bucketName.length < 3) throw new InvalidManagedResource('Use at least three characters for the Bucket name.');
  if (googleRefusesBucketName(bucketName)) {
    throw new InvalidManagedResource('Google Cloud does not accept bucket names that start with "goog" or contain "google". Choose another name.');
  }
  if (versioning !== undefined && typeof versioning !== 'boolean') {
    throw new InvalidManagedResource('Object versioning must be enabled or disabled.');
  }
  const previousVersioning = typeof previous?.versioning === 'boolean' ? previous.versioning : undefined;
  // Left out: unchanged. Off when it was never managed: still unmanaged, so not a change.
  const nextVersioning: boolean | undefined = typeof versioning !== 'boolean' ? previousVersioning
    : versioning || previousVersioning !== undefined ? versioning : undefined;
  if (publicAccessPrevention !== undefined && !bucketPublicAccessPreventions.some(value => value === publicAccessPrevention)) {
    throw new InvalidManagedResource('Choose enforced or inherited public access prevention.');
  }
  let rules: BucketLifecycle | undefined;
  if (lifecycle !== undefined && lifecycle !== null) {
    const rule = fields(lifecycle);
    if (Object.keys(rule).some(key => key !== 'deleteAfterDays' && key !== 'noncurrentVersionsToKeep')) {
      throw new InvalidManagedResource('Lifecycle rules contain an unknown field.');
    }
    const { min: dayMin, max: dayMax } = BUCKET_LIMITS.deleteAfterDays;
    const { min: keepMin, max: keepMax } = BUCKET_LIMITS.noncurrentVersionsToKeep;
    const deleteAfterDays = optionalInteger(rule.deleteAfterDays, BUCKET_LIMITS.deleteAfterDays,
      `Delete objects after a whole number of days from ${dayMin} to ${dayMax}.`);
    const noncurrentVersionsToKeep = optionalInteger(rule.noncurrentVersionsToKeep, BUCKET_LIMITS.noncurrentVersionsToKeep,
      `Keep a whole number of noncurrent versions from ${keepMin} to ${keepMax}.`);
    if (noncurrentVersionsToKeep !== undefined && nextVersioning !== true) {
      throw new InvalidManagedResource('Turn on object versioning to limit noncurrent versions.');
    }
    if (deleteAfterDays !== undefined || noncurrentVersionsToKeep !== undefined) {
      rules = {
        ...(deleteAfterDays === undefined ? {} : { deleteAfterDays }),
        ...(noncurrentVersionsToKeep === undefined ? {} : { noncurrentVersionsToKeep }),
      };
    }
  }
  const userLabels = parseBucketLabels(labels);
  return {
    name: bucketName, storageClass: preset(storageClass, bucketStorageClasses, 'storage class'),
    boundWorkloads: bindings(boundWorkloads),
    // Defaults are left out, so a spec stored before these fields existed compares equal.
    ...(userLabels ? { labels: userLabels } : {}),
    ...(nextVersioning === undefined ? {} : { versioning: nextVersioning }),
    ...(publicAccessPrevention === 'inherited' ? { publicAccessPrevention: 'inherited' as const } : {}),
    ...(rules ? { lifecycle: rules } : {}),
  };
}

/** Why a Job environment variable name cannot be used, or null. Same rule as a Service's. */
export const jobEnvVarNameProblem = workloadEnvVarNameProblem;

const parseJobEnv = parseWorkloadEnv;

export function parseJobSpec(input: unknown): JobSpec {
  const {
    externalDatabaseIds: externalIds, name, computeDriver = 'cloud_run', command = [], args = [], schedule, timeZone, cpuPreset, memoryPreset,
    env, maxRetries, taskTimeoutSeconds,
  } = fields(input);
  if (computeDriver !== 'cloud_run') throw new InvalidManagedResource('Choose the Cloud Run compute driver.');
  if (schedule !== undefined) {
    // Cloud Scheduler's own rules, so a schedule it would refuse is refused here instead of part-way through an apply.
    if (typeof schedule !== 'string') throw new InvalidManagedResource('Enter a five-field cron schedule.');
    const problem = cronScheduleProblem(schedule);
    if (problem) throw new InvalidManagedResource(problem);
  }
  if (timeZone !== undefined && timeZone !== null) {
    if (schedule === undefined) throw new InvalidManagedResource('A time zone needs a schedule. Add a schedule, or remove the time zone.');
    const problem = scheduleTimeZoneProblem(timeZone);
    if (problem) throw new InvalidManagedResource(problem);
  }
  const zone = typeof timeZone === 'string' ? storedScheduleTimeZone(timeZone) : undefined;
  const { cpuPreset: cpu, memoryPreset: memory } = parseCpuMemory(cpuPreset, memoryPreset);
  const externalDatabaseIds = parseExternalDatabaseIds(externalIds);
  const envVars = parseJobEnv(env);
  const { min: retryMin, max: retryMax } = JOB_LIMITS.maxRetries;
  const { min: timeoutMin, max: timeoutMax } = JOB_LIMITS.taskTimeoutSeconds;
  const retries = optionalInteger(maxRetries, JOB_LIMITS.maxRetries, `Set maximum retries from ${retryMin} to ${retryMax}.`);
  const timeout = optionalInteger(taskTimeoutSeconds, JOB_LIMITS.taskTimeoutSeconds,
    `Set the task timeout from ${timeoutMin} to ${timeoutMax} seconds.`);
  return { ...(externalDatabaseIds === undefined ? {} : { externalDatabaseIds }), name: nameOf(name), computeDriver, command: stringList(command, 'Command'),
    args: stringList(args, 'Arguments'), cpuPreset: cpu, memoryPreset: memory,
    ...(schedule === undefined ? {} : { schedule: schedule.trim() }),
    // Stored only when not the default, so a Job saved before time zones existed compares equal.
    ...(zone === undefined ? {} : { timeZone: zone }),
    ...(envVars ? { env: envVars } : {}),
    ...(retries === undefined ? {} : { maxRetries: retries }),
    ...(timeout === undefined ? {} : { taskTimeoutSeconds: timeout }) };
}
