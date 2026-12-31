import {
  DATABASE_ENGINE_CHANGE_MESSAGE,
  DATABASE_VERSION_OPTIONS,
  DEFAULT_DATABASE_VERSIONS,
  databaseEngine,
  databaseVersion,
  mysqlMajorVersion,
  type DatabaseEngine,
} from '../../../../../packages/core/src/database-engines';
import {
  databaseAvailabilityTypes,
  databaseDefaults,
  defaultDiskGrowthLimitGb,
  parseBucketSpec,
  parseDatabaseSpec,
  parseJobSpec,
  postgresMajorVersion,
  type BucketSpec,
  type JobSpec,
} from '../../../../../packages/core/src/managed-extras';
import type { JobBucketValues, KeyValueRow } from './job-bucket-fields';
import { DOMAINS_ONLY_WITH_OWN_ADDRESS, MAX_SERVICE_DOMAINS, ownUrlEnvClash, serviceOwnUrlEnv } from '../../../../../packages/core/src/managed-resources';
import { cronScheduleProblem } from '../../../../../packages/core/src/cron-schedule';
import { DEFAULT_SCHEDULE_TIME_ZONE, scheduleTimeZoneProblem } from '../../../../../packages/core/src/schedule-time-zones';
import { databaseTierProblem } from '../../../../../packages/core/src/cloud-sql-tiers';
import { errorMessage } from '@/lib/api';
import {
  RESOURCE_KINDS, bucketStorageClasses, cpuMemoryProblem, cpuPresets, databaseTiers, memoryPresets, memoryPresetsFor, replicaTiers,
  type CpuPreset, type ManageableKind, type MemoryPreset, type WorkspaceResource,
} from './model';
type ResourceKind = Exclude<ManageableKind, 'topic' | 'alert'>;
import { NEW_SERVICE_DEFAULTS } from './service-defaults';
import { serviceEnvFromRows, serviceEnvProblem } from './service-env-fields';
import { DEFAULT_EXPOSURE, exposureFromSpec, exposureSpec, type ServiceExposure } from '@/components/services/service-exposure';
import { specList, specNumber, specText } from './resource-list';
import { secretVariablesForRequest } from '@/components/secrets/secret-variables-model';
import {
  buildFirewallSpec,
  firewallFormProblem,
  hasFirewallSettings,
  initialFirewallValues,
  type FirewallFormValues,
} from '@/components/services/firewall-rules-model';
import {
  buildCdnSpec,
  cdnFormProblem,
  initialCdnValues,
  type CdnFormValues,
} from '@/components/services/cdn-model';

/* ------------------------------------------------------------------ */
/* Form values                                                         */
/* ------------------------------------------------------------------ */

const NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
/** Same rule for the `pattern` attribute, which browsers compile with the `v` flag. */
export const NAME_PATTERN_ATTRIBUTE = '[a-z]([a-z0-9\\-]{0,46}[a-z0-9])?';
export const CRON_PATTERN_ATTRIBUTE = '\\s*[0-9*,\\/\\-]+(\\s+[0-9*,\\/\\-]+){4}\\s*';

/** Machine size behind each tier preset, as provisioned on Cloud SQL. */
export const TIER_DETAIL: Record<typeof databaseTiers[number], string> = {
  micro: 'shared vCPU',
  small: '1 vCPU, 3.75 GB',
  medium: '2 vCPU, 7.5 GB',
  large: '4 vCPU, 15 GB',
  xlarge: '8 vCPU, 30 GB',
};

/** Nearest memory preset allowed with `cpuPreset`, keeping `memoryPreset` when already valid. */
export function nearestMemoryPreset(cpuPreset: CpuPreset, memoryPreset: MemoryPreset): MemoryPreset {
  const allowed = memoryPresetsFor(cpuPreset);
  if (allowed.includes(memoryPreset)) return memoryPreset;
  const currentIndex = memoryPresets.indexOf(memoryPreset);
  return allowed.reduce((best, candidate) =>
    Math.abs(memoryPresets.indexOf(candidate) - currentIndex) < Math.abs(memoryPresets.indexOf(best) - currentIndex)
      ? candidate : best, allowed[0]!);
}

/** Plain hint naming the memory presets allowed with `cpuPreset`. */
export function memoryHintForCpu(cpuPreset: CpuPreset): string {
  const allowed = memoryPresetsFor(cpuPreset);
  return `${cpuPreset} vCPU allows ${allowed[0]} to ${allowed[allowed.length - 1]}.`;
}

/** Formats a list of options in plain English ("small and medium", "small, medium, large and xlarge"). */
export function formatOptionList(items: readonly string[]): string {
  if (items.length <= 2) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

export interface ReadReplicaFormRow {
  name: string;
  region: string;
  tierPreset: typeof replicaTiers[number];
  storageGb: string;
  availabilityType: 'ZONAL' | 'REGIONAL';
  appliedRegion?: string;
  appliedStorageGb?: number;
}

export interface FormValues extends JobBucketValues {
  name: string;
  port: string;
  /** Who can reach the service: stored as `ingress` and `allowUnauthenticated`. */
  exposure: ServiceExposure;
  /** The user confirmed PUBLIC_ACCESS_STATEMENT (needed only when turning Public on). */
  publicConfirmed: boolean;
  cpuPreset: typeof cpuPresets[number];
  memoryPreset: typeof memoryPresets[number];
  maxConcurrency: string;
  requestTimeoutSeconds: string;
  /** Service only: CPU stays allocated between requests (`cpuAlwaysAllocated`). */
  cpuAlwaysAllocated: boolean;
  minInstances: string;
  maxInstances: string;
  command: string;
  args: string;
  schedule: string;
  timeZone: string;
  databaseEngine: DatabaseEngine;
  databaseVersion: string;
  tierPreset: typeof databaseTiers[number];
  storageGb: string;
  availabilityType: typeof databaseAvailabilityTypes[number];
  preferredZone: string;
  backupEnabled: boolean;
  backupStartTime: string;
  backupRetention: string;
  pointInTimeRecovery: boolean;
  diskAutoresize: boolean;
  diskAutoresizeLimitGb: string;
  iamAuthEnabled: boolean;
  maxConnections: string;
  logMinDurationMs: string;
  pgStatStatements: string;
  flagWorkMem: string;
  flagMaintenanceWorkMem: string;
  deletionProtection: boolean;
  readReplicas: ReadReplicaFormRow[];
  storageClass: typeof bucketStorageClasses[number];
  boundWorkloads: string[];
  externalDatabaseIds: string[];
  /** Services of this Environment that may call this service (`invokers`). */
  invokers: string[];
  /** Service only: the domains on the environment's load balancer, one per line (`domains`). */
  domains: string;
  /** Service only: answer only through its domains, not its run.app address from the internet (`domainsOnly`). */
  domainsOnly: boolean;
  /** Service only: the Cloud DNS zone the domains' records go in, or empty (`dnsZone`). */
  dnsZone: string;
  /** Service only: Cloud Armor firewall rules on the service's domains (`firewall`). */
  firewall: FirewallFormValues;
  /** Service only: Cloud CDN caching on the service's domains (`cdn`). */
  cdn: CdnFormValues;
  /**
   * Service only: variables Soldeck sets to the service's own address (`ownUrlEnv`, set by a
   * Blueprint). Shown, never edited or sent: the server keeps them when a save leaves them out.
   */
  ownUrlEnv: string[];
  /** Secret only: the variable name chosen for each bound workload; empty or missing means the default. */
  variables: Record<string, string>;
}

export function pick<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return options.find(option => option === value) ?? fallback;
}

function parseInitialReplicas(
  rawSpec: unknown,
  rawApplied: unknown,
  fallbackStorageGb: number,
): ReadReplicaFormRow[] {
  const appliedByName = new Map<string, { region?: string; storageGb?: number }>();
  if (Array.isArray(rawApplied)) {
    for (const item of rawApplied) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.name === 'string') {
        appliedByName.set(rec.name, {
          region: typeof rec.region === 'string' ? rec.region : undefined,
          storageGb: typeof rec.storageGb === 'number' ? rec.storageGb : undefined,
        });
      }
    }
  }
  if (!Array.isArray(rawSpec)) return [];
  const rows: ReadReplicaFormRow[] = [];
  for (const item of rawSpec) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name : '';
    const applied = appliedByName.get(name);
    rows.push({
      name,
      region: typeof rec.region === 'string' ? rec.region : '',
      tierPreset: pick(rec.tierPreset, replicaTiers, 'small'),
      storageGb: String(specNumber(rec.storageGb) ?? fallbackStorageGb),
      availabilityType: rec.availabilityType === 'REGIONAL' ? 'REGIONAL' : 'ZONAL',
      ...(applied?.region !== undefined ? { appliedRegion: applied.region } : {}),
      ...(applied?.storageGb !== undefined ? { appliedStorageGb: applied.storageGb } : {}),
    });
  }
  return rows;
}

/** Defaults for a new resource, or the current spec when editing. Every spec field may be missing. */
export function initialValues(resource?: WorkspaceResource, initialSpec?: Record<string, unknown>): FormValues {
  const spec = resource?.managed?.spec ?? initialSpec ?? {};
  const appliedSpec = resource?.managed?.appliedSpec ?? {};
  const cpuPreset = pick(spec.cpuPreset, cpuPresets, NEW_SERVICE_DEFAULTS.cpuPreset);
  const memoryPreset = pick(spec.memoryPreset, memoryPresets, NEW_SERVICE_DEFAULTS.memoryPreset);
  const primaryStorage = specNumber(spec.storageGb) ?? 10;
  const engine = databaseEngine(spec);
  const engineVersions = DATABASE_VERSION_OPTIONS[engine].map(option => option.value);
  return {
    name: resource?.name ?? specText(spec.name) ?? '',
    port: String(specNumber(spec.port) ?? NEW_SERVICE_DEFAULTS.port),
    exposure: exposureFromSpec(spec.ingress === undefined ? { ...spec, ingress: NEW_SERVICE_DEFAULTS.ingress } : spec) ?? DEFAULT_EXPOSURE,
    publicConfirmed: false,
    cpuPreset,
    memoryPreset: nearestMemoryPreset(cpuPreset, memoryPreset),
    maxConcurrency: specNumber(spec.maxConcurrency)?.toString() ?? '',
    requestTimeoutSeconds: specNumber(spec.requestTimeoutSeconds)?.toString() ?? '',
    minInstances: String(specNumber(spec.minInstances) ?? NEW_SERVICE_DEFAULTS.minInstances),
    maxInstances: String(specNumber(spec.maxInstances) ?? NEW_SERVICE_DEFAULTS.maxInstances),
    command: specList(spec.command).join('\n'),
    args: specList(spec.args).join('\n'),
    schedule: specText(spec.schedule) ?? '',
    timeZone: (() => {
      const saved = specText(spec.timeZone);
      return !saved || saved === 'UTC' ? DEFAULT_SCHEDULE_TIME_ZONE : saved;
    })(),
    databaseEngine: engine,
    databaseVersion: pick(databaseVersion(spec), engineVersions, DEFAULT_DATABASE_VERSIONS[engine]),
    tierPreset: pick(spec.tierPreset, databaseTiers, 'micro'),
    storageGb: String(primaryStorage),
    availabilityType: pick(spec.availabilityType, databaseAvailabilityTypes, databaseDefaults.availabilityType),
    preferredZone: specText(spec.preferredZone) ?? '',
    backupEnabled: typeof spec.backupEnabled === 'boolean' ? spec.backupEnabled : databaseDefaults.backupEnabled,
    backupStartTime: specText(spec.backupStartTime) ?? databaseDefaults.backupStartTime,
    backupRetention: String(specNumber(spec.backupRetentionCount) ?? specNumber(spec.backupRetention) ?? databaseDefaults.backupRetentionCount),
    // A new database starts with the safer defaults; an existing one shows what it has.
    pointInTimeRecovery: resource ? spec.pointInTimeRecovery === true : databaseDefaults.pointInTimeRecovery,
    diskAutoresize: typeof spec.diskAutoresize === 'boolean' ? spec.diskAutoresize : databaseDefaults.diskAutoresize,
    // A new database starts at the default limit (''), which follows the chosen size. An existing one
    // shows what it has: a database stored without a limit has none (0), and keeps none until changed.
    diskAutoresizeLimitGb: spec.diskAutoresize === false
      ? '0'
      : resource ? String(specNumber(spec.diskAutoresizeLimitGb) ?? 0) : '',
    iamAuthEnabled: spec.iamAuthEnabled === true,
    maxConnections: String(specNumber(spec.maxConnections) ?? ''),
    logMinDurationMs: String(specNumber(spec.logMinDurationMs) ?? ''),
    pgStatStatements: typeof spec.pgStatStatements === 'boolean' ? String(spec.pgStatStatements) : '',
    flagWorkMem: spec.databaseFlags && typeof spec.databaseFlags === 'object' && !Array.isArray(spec.databaseFlags)
      ? specText((spec.databaseFlags as Record<string, unknown>).work_mem) ?? ''
      : '',
    flagMaintenanceWorkMem: spec.databaseFlags && typeof spec.databaseFlags === 'object' && !Array.isArray(spec.databaseFlags)
      ? specText((spec.databaseFlags as Record<string, unknown>).maintenance_work_mem) ?? ''
      : '',
    deletionProtection: resource ? spec.deletionProtection === true : databaseDefaults.deletionProtection,
    readReplicas: parseInitialReplicas(spec.readReplicas, appliedSpec.readReplicas, primaryStorage),
    storageClass: pick(spec.storageClass, bucketStorageClasses, 'STANDARD'),
    boundWorkloads: [...new Set(specList(spec.boundWorkloads))],
    externalDatabaseIds: [...new Set(specList(spec.externalDatabaseIds))],
    invokers: [...new Set(specList(spec.invokers))],
    domains: specList(spec.domains).join('\n'),
    domainsOnly: spec.domainsOnly === true,
    dnsZone: specText(spec.dnsZone) ?? '',
    firewall: initialFirewallValues(spec),
    cdn: initialCdnValues(spec),
    ownUrlEnv: serviceOwnUrlEnv(spec),
    cpuAlwaysAllocated: spec.cpuAlwaysAllocated === true,
    variables: spec.variables && typeof spec.variables === 'object' && !Array.isArray(spec.variables)
      ? Object.fromEntries(Object.entries(spec.variables as Record<string, unknown>).flatMap(([workload, name]) =>
        typeof name === 'string' ? [[workload, name] as const] : []))
      : {},
    env: Array.isArray(spec.env)
      ? spec.env.flatMap(item => item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
        ? [{ key: (item as { name: string }).name, value: String((item as { value?: unknown }).value ?? '') }] : [])
      : [],
    maxRetries: specNumber(spec.maxRetries)?.toString() ?? '',
    taskTimeoutSeconds: specNumber(spec.taskTimeoutSeconds)?.toString() ?? '',
    labels: spec.labels && typeof spec.labels === 'object' && !Array.isArray(spec.labels)
      ? Object.entries(spec.labels as Record<string, unknown>).map(([key, value]) => ({ key, value: String(value ?? '') }))
      : [],
    versioning: spec.versioning === true,
    publicAccessPrevention: spec.publicAccessPrevention === 'inherited' ? 'inherited' : 'enforced',
    deleteAfterDays: specNumber((spec.lifecycle as Record<string, unknown> | undefined)?.deleteAfterDays)?.toString() ?? '',
    noncurrentVersionsToKeep: specNumber((spec.lifecycle as Record<string, unknown> | undefined)?.noncurrentVersionsToKeep)?.toString() ?? '',
  };
}

/** Rows with a key; a row left completely empty is ignored. */
function filledRows(rows: KeyValueRow[]): KeyValueRow[] {
  return rows.filter(row => row.key.trim() !== '' || row.value !== '');
}

/** Blank means "use the default" and is left out; anything else is sent for the server to check. */
function optionalWholeNumber(text: string): number | undefined {
  return text.trim() === '' ? undefined : wholeNumber(text);
}

/** One array element per non-empty line. */
/** The domains typed in the form: one per line (or separated by commas or spaces), lowercase, each once. */
export function formDomains(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map(domain => domain.trim().toLowerCase()).filter(Boolean))];
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).filter(line => line.trim() !== '');
}

export function wholeNumber(text: string): number {
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
}

/** The default growth limit for the size in the form, or undefined while the size is not a number. */
export function defaultGrowthLimit(storageGb: string): number | undefined {
  const size = wholeNumber(storageGb);
  return Number.isFinite(size) ? defaultDiskGrowthLimitGb(size) : undefined;
}

function signedWholeNumber(text: string): number {
  return /^-?\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
}

/** Request body for the kind's API route. Field names and shapes are the existing contract. */
export function buildSpec(kind: ResourceKind, values: FormValues): Record<string, unknown> {
  const { name, boundWorkloads, cpuPreset, memoryPreset } = values;
  switch (kind) {
    case 'service': {
      // Always sent, so clearing the last domain takes the service off the load balancer. Internal allows none.
      const domains = values.exposure === 'internal' ? [] : formDomains(values.domains);
      // Always sent explicitly (object or null): leaving firewall or cdn out keeps the stored setting on the server.
      const firewall = buildFirewallSpec(values.firewall, domains.length > 0);
      const cdn = buildCdnSpec(values.cdn, { hasDomains: domains.length > 0, isPublic: values.exposure === 'public' });
      return {
        name, port: wholeNumber(values.port), cpuPreset, memoryPreset,
        ...(values.maxConcurrency !== '' ? { maxConcurrency: wholeNumber(values.maxConcurrency) } : {}),
        ...(values.requestTimeoutSeconds !== '' ? { requestTimeoutSeconds: wholeNumber(values.requestTimeoutSeconds) } : {}),
        minInstances: wholeNumber(values.minInstances), maxInstances: wholeNumber(values.maxInstances),
        ...exposureSpec(values.exposure),
        // Sent only after the user confirmed the statement; the server needs it to turn Public on.
        ...(values.exposure === 'public' && values.publicConfirmed ? { confirmPublicAccess: true } : {}),
        computeDriver: 'cloud_run',
        ...(values.externalDatabaseIds.length > 0 ? { externalDatabaseIds: values.externalDatabaseIds } : {}),
        // Always sent, so removing the last variable removes it in Google Cloud too.
        env: serviceEnvFromRows(values.env),
        // Always sent, so clearing the last one removes its permission too.
        invokers: values.invokers,
        domains,
        // Always sent with domains: true only when ticked and at least one domain is entered.
        domainsOnly: domains.length > 0 && values.domainsOnly,
        ...(domains.length && values.dnsZone.trim() ? { dnsZone: values.dnsZone.trim() } : {}),
        firewall,
        cdn,
        // Sent when on, so saving the form keeps it (an n8n Blueprint's service needs it); off is the default.
        ...(values.cpuAlwaysAllocated ? { cpuAlwaysAllocated: true } : {}),
      };
    }
    case 'job': {
      const schedule = values.schedule.trim();
      const timeZone = values.timeZone.trim();
      const nonDefaultTimeZone = schedule && timeZone && timeZone !== DEFAULT_SCHEDULE_TIME_ZONE && timeZone !== 'UTC'
        ? timeZone : undefined;
      const env = filledRows(values.env).map(row => ({ name: row.key.trim(), value: row.value }));
      const maxRetries = optionalWholeNumber(values.maxRetries);
      const taskTimeoutSeconds = optionalWholeNumber(values.taskTimeoutSeconds);
      return {
        name, command: lines(values.command), args: lines(values.args),
        ...(schedule ? { schedule } : {}),
        ...(nonDefaultTimeZone ? { timeZone: nonDefaultTimeZone } : {}),
        cpuPreset, memoryPreset,
        ...(values.externalDatabaseIds.length > 0 ? { externalDatabaseIds: values.externalDatabaseIds } : {}),
        ...(env.length > 0 ? { env } : {}),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        ...(taskTimeoutSeconds === undefined ? {} : { taskTimeoutSeconds }),
      };
    }
    case 'database': {
      const isMysql = values.databaseEngine === 'mysql';
      const maxConnectionsText = values.maxConnections.trim();
      const logMinDurationText = values.logMinDurationMs.trim();
      const workMemText = values.flagWorkMem.trim();
      const maintenanceWorkMemText = values.flagMaintenanceWorkMem.trim();
      const databaseFlags: Record<string, string> = {};
      if (!isMysql) {
        if (workMemText !== '') databaseFlags.work_mem = workMemText;
        if (maintenanceWorkMemText !== '') databaseFlags.maintenance_work_mem = maintenanceWorkMemText;
      }
      return {
        name, boundWorkloads,
        ...(isMysql ? { mysqlVersion: values.databaseVersion } : { postgresVersion: values.databaseVersion }),
        tierPreset: values.tierPreset,
        storageGb: wholeNumber(values.storageGb), privateNetworking: true,
        availabilityType: values.availabilityType, preferredZone: values.preferredZone.trim() || undefined,
        backupEnabled: values.backupEnabled,
        backupStartTime: values.backupEnabled ? values.backupStartTime : databaseDefaults.backupStartTime,
        backupRetentionCount: values.backupEnabled ? wholeNumber(values.backupRetention) : databaseDefaults.backupRetentionCount,
        pointInTimeRecovery: values.backupEnabled && values.pointInTimeRecovery,
        diskAutoresize: values.diskAutoresize,
        diskAutoresizeLimitGb: !values.diskAutoresize ? 0
          : values.diskAutoresizeLimitGb === '' ? defaultGrowthLimit(values.storageGb) : wholeNumber(values.diskAutoresizeLimitGb),
        iamAuthEnabled: values.iamAuthEnabled,
        maxConnections: maxConnectionsText === '' ? undefined : wholeNumber(maxConnectionsText),
        ...(!isMysql ? {
          logMinDurationMs: logMinDurationText === '' ? undefined : signedWholeNumber(logMinDurationText),
          pgStatStatements: values.pgStatStatements === '' ? undefined : values.pgStatStatements === 'true',
          ...(Object.keys(databaseFlags).length > 0 ? { databaseFlags } : {}),
        } : {}),
        ...(values.deletionProtection ? { deletionProtection: true } : { deletionProtection: false }),
        ...(values.readReplicas.length > 0
          ? {
              readReplicas: values.readReplicas.map(replica => ({
                name: replica.name.trim(),
                ...(replica.region.trim() ? { region: replica.region.trim() } : {}),
                tierPreset: replica.tierPreset,
                storageGb: wholeNumber(replica.storageGb),
                availabilityType: replica.availabilityType,
              })),
            }
          : { readReplicas: [] }),
      };
    }
    case 'secret':
      // Always sent, so the names the form shows are the names saved (a name left empty is the default).
      return { name, boundWorkloads, variables: secretVariablesForRequest(boundWorkloads, values.variables) };
    case 'bucket': {
      const deleteAfterDays = optionalWholeNumber(values.deleteAfterDays);
      const noncurrentVersionsToKeep = values.versioning ? optionalWholeNumber(values.noncurrentVersionsToKeep) : undefined;
      return {
        name, boundWorkloads, storageClass: values.storageClass,
        labels: Object.fromEntries(filledRows(values.labels).map(row => [row.key.trim(), row.value.trim()])),
        versioning: values.versioning,
        publicAccessPrevention: values.publicAccessPrevention,
        ...(deleteAfterDays === undefined && noncurrentVersionsToKeep === undefined ? {} : {
          lifecycle: {
            ...(deleteAfterDays === undefined ? {} : { deleteAfterDays }),
            ...(noncurrentVersionsToKeep === undefined ? {} : { noncurrentVersionsToKeep }),
          },
        }),
      };
    }
  }
}

/**
 * The Job or Bucket spec the server would store for these values, or the first problem. Uses the
 * server's own parser, so the limits are exactly the same as on the server.
 */
export function parseJobOrBucket(kind: 'job' | 'bucket', values: FormValues, stored: Record<string, unknown> | undefined):
  { spec: JobSpec | BucketSpec } | { problem: string } {
  try {
    const input = buildSpec(kind, values);
    if (kind === 'bucket') {
      const keys = filledRows(values.labels).map(row => row.key.trim());
      const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);
      if (duplicate) return { problem: `The label ${duplicate} is listed twice.` };
      return { spec: parseBucketSpec(input, stored as Partial<BucketSpec> | undefined) };
    }
    return { spec: parseJobSpec(input) };
  } catch (error) {
    return { problem: errorMessage(error, `Enter valid ${kind === 'job' ? 'Job' : 'Bucket'} settings.`) };
  }
}

interface DatabaseValidationContext {
  /** Service only: variable names the bound Secrets are injected under, to their Secret's name. */
  secretEnvNames?: ReadonlyMap<string, string>;
  region: string;
  minStorageGb?: number;
  minVersionMajor?: number;
  /** An existing database's engine, which cannot change after creation. */
  appliedEngine?: DatabaseEngine;
  /** An applied database: its tier, which it keeps even where this table says Cloud SQL does not offer it. */
  appliedTier?: string;
  knownExternalDatabaseIds?: ReadonlySet<string>;
}

/** Mirrors the server's rules so a bad spec never leaves the browser. Returns the first problem. */
export function validate(kind: ResourceKind, values: FormValues, databaseContext?: DatabaseValidationContext): string | null {
  const { label } = RESOURCE_KINDS[kind];
  if (!NAME_PATTERN.test(values.name)) {
    return `Use 1 to 48 lowercase letters, numbers or hyphens for the ${label} name. Start with a letter and end with a letter or number.`;
  }
  if (kind === 'bucket' && values.name.length < 3) return 'Use at least three characters for the Bucket name.';
  if (kind === 'service') {
    const port = wholeNumber(values.port);
    const min = wholeNumber(values.minInstances);
    const max = wholeNumber(values.maxInstances);
    if (!(port >= 1 && port <= 65535)) return 'Enter a port between 1 and 65535.';
    if (!(min >= 0 && min <= 1000)) return 'Set minimum instances between 0 and 1000.';
    if (!(max >= 1 && max <= 1000)) return 'Set maximum instances between 1 and 1000.';
    if (min > max) return 'Minimum instances cannot be higher than maximum instances.';
    const concurrency = wholeNumber(values.maxConcurrency);
    if (values.maxConcurrency !== '' && !(concurrency >= 1 && concurrency <= 1000)) return 'Enter a maximum concurrency between 1 and 1000.';
    const timeout = wholeNumber(values.requestTimeoutSeconds);
    if (values.requestTimeoutSeconds !== '' && !(timeout >= 1 && timeout <= 3600)) return 'Enter a request timeout between 1 and 3600 seconds.';
    // The server's own rules for variable names and values (shared with the Deploy forms).
    const envProblem = serviceEnvProblem(values.env, databaseContext?.secretEnvNames);
    if (envProblem) return envProblem;
    const ownAddress = serviceEnvFromRows(values.env).find(variable => values.ownUrlEnv.includes(variable.name));
    if (ownAddress) return ownUrlEnvClash(ownAddress.name);
    if (values.exposure !== 'internal') {
      const domains = formDomains(values.domains);
      if (domains.length > MAX_SERVICE_DOMAINS) return `List up to ${MAX_SERVICE_DOMAINS} domains for this service.`;
      const bad = domains.find(domain => domain.length > 64 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain));
      if (bad) {
        return `"${bad.slice(0, 80)}" is not a domain name Soldeck can use. Use a name such as www.example.com: `
          + 'letters, numbers and hyphens, at most 64 characters. Write a name with other letters in its xn-- form.';
      }
      if (values.domainsOnly && !domains.length) {
        return 'Add at least one domain to make this service answer only on its domains.';
      }
      if (values.domainsOnly && values.ownUrlEnv.length > 0) return DOMAINS_ONLY_WITH_OWN_ADDRESS;
      if (values.domainsOnly && values.invokers.length > 0) {
        return 'A service that other services may call cannot answer only on its domains, because callers use its run.app address.';
      }
      if (domains.length && values.dnsZone.trim() && !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(values.dnsZone.trim())) {
        return 'Enter the name of a Cloud DNS zone in this project: lowercase letters, numbers and hyphens, starting with a letter.';
      }
      const fwProblem = firewallFormProblem(values.firewall, domains.length > 0);
      if (fwProblem) return fwProblem;
    }
    const cdnProblem = cdnFormProblem(values.cdn, {
      hasDomains: values.exposure !== 'internal' && formDomains(values.domains).length > 0,
      isPublic: values.exposure === 'public',
      hasFirewall: values.exposure !== 'internal' && hasFirewallSettings(values.firewall),
    });
    if (cdnProblem) return cdnProblem;
  }
  if (kind === 'service' || kind === 'job') {
    const sizingProblem = cpuMemoryProblem(values.cpuPreset, values.memoryPreset);
    if (sizingProblem) return sizingProblem;
  }
  if ((kind === 'service' || kind === 'job') && values.externalDatabaseIds.length > 0) {
    if (values.externalDatabaseIds.length > 16) {
      return 'Bind at most 16 External Databases per workload.';
    }
    if (databaseContext?.knownExternalDatabaseIds) {
      const unresolved = values.externalDatabaseIds.filter(id => !databaseContext.knownExternalDatabaseIds!.has(id));
      if (unresolved.length > 0) {
        return 'Clear unresolved External Database bindings before saving.';
      }
    }
  }
  if (kind === 'job' && values.schedule.trim()) {
    const problem = cronScheduleProblem(values.schedule);
    if (problem) return problem;
    const timeZoneProblem = scheduleTimeZoneProblem(values.timeZone);
    if (timeZoneProblem) return timeZoneProblem;
  }
  if (kind === 'database') {
    if (databaseContext?.appliedEngine && databaseContext.appliedEngine !== values.databaseEngine) {
      return DATABASE_ENGINE_CHANGE_MESSAGE;
    }
    if (values.databaseEngine === 'postgres') {
      const workMem = values.flagWorkMem.trim();
      if (workMem !== '') {
        const parsed = wholeNumber(workMem);
        if (!/^[1-9][0-9]*$/.test(workMem) || !Number.isSafeInteger(parsed) || parsed < 64 || parsed > 2147483647) {
          return 'Set work_mem to a whole number between 64 and 2147483647 KB.';
        }
      }
      const maintenanceWorkMem = values.flagMaintenanceWorkMem.trim();
      if (maintenanceWorkMem !== '') {
        const parsed = wholeNumber(maintenanceWorkMem);
        if (!/^[1-9][0-9]*$/.test(maintenanceWorkMem) || !Number.isSafeInteger(parsed) || parsed < 1024 || parsed > 2147483647) {
          return 'Set maintenance_work_mem to a whole number between 1024 and 2147483647 KB.';
        }
      }
    }
    try {
      const parsed = parseDatabaseSpec(buildSpec(kind, values));
      if (databaseContext?.region && parsed.preferredZone && !parsed.preferredZone.startsWith(databaseContext.region + '-')) {
        return `Choose a zone in ${databaseContext.region}.`;
      }
      const tierProblem = databaseContext?.region && parsed.tierPreset !== databaseContext.appliedTier
        ? databaseTierProblem(parsed.tierPreset, databaseContext.region) : null;
      if (tierProblem) return tierProblem;
      if (databaseContext?.minStorageGb !== undefined && parsed.storageGb < databaseContext.minStorageGb) {
        return 'Cloud SQL storage cannot be reduced.';
      }
      if (values.databaseEngine === 'mysql') {
        const nextMajor = mysqlMajorVersion(parsed.mysqlVersion);
        if (databaseContext?.minVersionMajor !== undefined && nextMajor !== null && nextMajor < databaseContext.minVersionMajor) {
          return 'MySQL version cannot be downgraded.';
        }
      } else {
        const nextMajor = postgresMajorVersion(parsed.postgresVersion);
        if (databaseContext?.minVersionMajor !== undefined && nextMajor !== null && nextMajor < databaseContext.minVersionMajor) {
          return 'PostgreSQL major version cannot be downgraded.';
        }
      }
    } catch (error) {
      return errorMessage(error, 'Enter valid database settings.');
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Copy                                                                */
/* ------------------------------------------------------------------ */

export const CREATE_DESCRIPTION: Record<ResourceKind, string> = {
  // Reached only from an AI agent's proposal without an image: New resource → Service opens Deploy.
  service: 'Creates the Cloud Run Service with a placeholder container. Put your code on it afterwards with Deploy on the service page.',
  job: 'A task that runs to completion on Cloud Run, on demand or on a schedule.',
  database: 'Managed PostgreSQL or MySQL on Cloud SQL, reachable only over private networking.',
  secret: 'A versioned, sensitive value in Secret Manager for your Services and Jobs.',
  bucket: 'Object storage on Cloud Storage with public access blocked.',
};

export const BINDING_HINT: Record<'database' | 'secret' | 'bucket', string> = {
  database: 'Bound Services and Jobs are connected to this Database’s private network.',
  secret: 'Bound Services and Jobs can read this Secret at runtime.',
  bucket: 'Bound Services and Jobs can read and write objects in this Bucket.',
};

export const PLACEHOLDER: Record<ResourceKind, string> = {
  service: 'web',
  job: 'migrate',
  database: 'app-db',
  secret: 'api-key',
  bucket: 'uploads',
};
