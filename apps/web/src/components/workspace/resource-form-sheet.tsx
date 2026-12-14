'use client';

/**
 * Create and edit sheet for Managed Resources of every kind.
 *
 * Saving never touches GCP directly: it queues a structural plan, and the live
 * activity bar takes over from there. The sheet only collects a valid spec.
 */
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, LoaderCircle, ShieldCheck, Workflow } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import {
  databaseAvailabilityTypes, databaseDefaults, defaultDiskGrowthLimitGb, parseBucketSpec, parseDatabaseSpec, parseJobSpec,
  postgresMajorVersion, secretEnvVarName, secretNameProblem, type BucketSpec, type JobSpec,
} from '../../../../../packages/core/src/managed-extras';
import {
  bucketEditRisks, jobEditRisks, sameManagedSpec, type EditRisk,
} from '../../../../../packages/core/src/managed-edits';
import { serviceUrlEnvVarName } from '../../../../../packages/core/src/managed-resources';
import { useProjectAccess } from '@/components/project-access';
import {
  BucketSettingsFields, EditRiskConfirmations, JobRunSettingsFields, type JobBucketValues, type KeyValueRow,
  type SetField,
} from './job-bucket-fields';
import { Textarea } from '@/components/ui/textarea';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import {
  RESOURCE_KINDS, bucketStorageClasses, cpuPresets, databaseTiers, memoryPresets,
  type ManageableKind as ResourceKind, type WorkspaceResource,
} from './model';
import { generateNextReplicaName } from './database-manage-model';
import { Field, InlineAlert, KindIcon } from './primitives';
import { CostEstimatePanel } from './cost-estimate-panel';
import { NEW_SERVICE_DEFAULTS } from './service-defaults';
import { serviceEnvFromRows, serviceEnvProblem, ServiceEnvFields } from './service-env-fields';
import { ExposureChoice } from '@/components/services/exposure-choice';
import {
  DEFAULT_EXPOSURE, PUBLIC_ACCESS_STATEMENT, exposureFromSpec, exposureSpec, publicExposureGate, turnsPublicOn,
  type ServiceExposure,
} from '@/components/services/service-exposure';
import { postgresLabel, specList, specNumber, specText, storageClassLabel } from './resource-list';
import { resolveBoundWorkloads } from './bound-workloads-model';
import { useWorkspace, type ResourceFormState } from './workspace-context';

/* ------------------------------------------------------------------ */
/* Pieces shared with the Rotate sheet and the Remove dialog           */
/* ------------------------------------------------------------------ */

/**
 * Returns `value`, or the last non-null value once it becomes null, so a sheet
 * keeps its content on screen while it animates out.
 */
export function useLastPresent<T>(value: T | null): T | null {
  const [last, setLast] = useState(value);
  if (value !== null && value !== last) setLast(value);
  return value ?? last;
}

/** Icon tile, title, and one-sentence description. Leaves room for the sheet's close button. */
export function SheetHeading({ icon, title, description, className }: {
  icon: ReactNode; title: ReactNode; description: ReactNode; className?: string;
}) {
  return (
    <div className={cn('flex items-start gap-3 pr-10', className)}>
      <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border bg-muted/60 text-primary">
        {icon}
      </span>
      <div className="min-w-0">
        <SheetTitle className="break-words text-base font-semibold leading-6 tracking-tight">{title}</SheetTitle>
        <SheetDescription className="mt-0.5 text-[13px] leading-relaxed">{description}</SheetDescription>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Form values                                                         */
/* ------------------------------------------------------------------ */

const NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
/** Same rule for the `pattern` attribute, which browsers compile with the `v` flag. */
const NAME_PATTERN_ATTRIBUTE = '[a-z]([a-z0-9\\-]{0,46}[a-z0-9])?';
const CRON_PATTERN = /^[0-9*,/\-]+(?:\s+[0-9*,/\-]+){4}$/;
const CRON_PATTERN_ATTRIBUTE = '\\s*[0-9*,\\/\\-]+(\\s+[0-9*,\\/\\-]+){4}\\s*';
const POSTGRES_VERSIONS = ['POSTGRES_18', 'POSTGRES_17', 'POSTGRES_16', 'POSTGRES_15', 'POSTGRES_14', 'POSTGRES_13'] as const;

/** Machine size behind each tier preset, as provisioned on Cloud SQL. */
const TIER_DETAIL: Record<typeof databaseTiers[number], string> = {
  micro: 'shared vCPU',
  small: '1 vCPU, 3.75 GB',
  medium: '2 vCPU, 7.5 GB',
};

interface ReadReplicaFormRow {
  name: string;
  region: string;
  tierPreset: 'small' | 'medium';
  storageGb: string;
  availabilityType: 'ZONAL' | 'REGIONAL';
  appliedRegion?: string;
  appliedStorageGb?: number;
}

interface FormValues extends JobBucketValues {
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
  minInstances: string;
  maxInstances: string;
  command: string;
  args: string;
  schedule: string;
  postgresVersion: string;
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
}

function pick<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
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
      tierPreset: rec.tierPreset === 'medium' ? 'medium' : 'small',
      storageGb: String(specNumber(rec.storageGb) ?? fallbackStorageGb),
      availabilityType: rec.availabilityType === 'REGIONAL' ? 'REGIONAL' : 'ZONAL',
      ...(applied?.region !== undefined ? { appliedRegion: applied.region } : {}),
      ...(applied?.storageGb !== undefined ? { appliedStorageGb: applied.storageGb } : {}),
    });
  }
  return rows;
}

/** Defaults for a new resource, or the current spec when editing. Every spec field may be missing. */
function initialValues(resource?: WorkspaceResource): FormValues {
  const spec = resource?.managed?.spec ?? {};
  const appliedSpec = resource?.managed?.appliedSpec ?? {};
  const cpuPreset = pick(spec.cpuPreset, cpuPresets, NEW_SERVICE_DEFAULTS.cpuPreset);
  const memoryPreset = pick(spec.memoryPreset, memoryPresets, NEW_SERVICE_DEFAULTS.memoryPreset);
  const primaryStorage = specNumber(spec.storageGb) ?? 10;
  return {
    name: resource?.name ?? '',
    port: String(specNumber(spec.port) ?? NEW_SERVICE_DEFAULTS.port),
    exposure: exposureFromSpec(spec.ingress === undefined ? { ...spec, ingress: NEW_SERVICE_DEFAULTS.ingress } : spec) ?? DEFAULT_EXPOSURE,
    publicConfirmed: false,
    cpuPreset,
    memoryPreset: cpuPreset === '1' && memoryPreset === '4Gi' ? '2Gi' : memoryPreset,
    maxConcurrency: specNumber(spec.maxConcurrency)?.toString() ?? '',
    requestTimeoutSeconds: specNumber(spec.requestTimeoutSeconds)?.toString() ?? '',
    minInstances: String(specNumber(spec.minInstances) ?? NEW_SERVICE_DEFAULTS.minInstances),
    maxInstances: String(specNumber(spec.maxInstances) ?? NEW_SERVICE_DEFAULTS.maxInstances),
    command: specList(spec.command).join('\n'),
    args: specList(spec.args).join('\n'),
    schedule: specText(spec.schedule) ?? '',
    postgresVersion: pick(spec.postgresVersion, POSTGRES_VERSIONS, 'POSTGRES_16'),
    tierPreset: pick(spec.tierPreset, databaseTiers, 'micro'),
    storageGb: String(primaryStorage),
    availabilityType: pick(spec.availabilityType, databaseAvailabilityTypes, databaseDefaults.availabilityType),
    preferredZone: specText(spec.preferredZone) ?? '',
    backupEnabled: typeof spec.backupEnabled === 'boolean' ? spec.backupEnabled : databaseDefaults.backupEnabled,
    backupStartTime: specText(spec.backupStartTime) ?? databaseDefaults.backupStartTime,
    backupRetention: String(specNumber(spec.backupRetentionCount) ?? specNumber(spec.backupRetention) ?? databaseDefaults.backupRetentionCount),
    pointInTimeRecovery: spec.pointInTimeRecovery === true,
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
    deletionProtection: spec.deletionProtection === true,
    readReplicas: parseInitialReplicas(spec.readReplicas, appliedSpec.readReplicas, primaryStorage),
    storageClass: pick(spec.storageClass, bucketStorageClasses, 'STANDARD'),
    boundWorkloads: [...new Set(specList(spec.boundWorkloads))],
    externalDatabaseIds: [...new Set(specList(spec.externalDatabaseIds))],
    invokers: [...new Set(specList(spec.invokers))],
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
function lines(text: string): string[] {
  return text.split(/\r?\n/).filter(line => line.trim() !== '');
}

function wholeNumber(text: string): number {
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
}

/** The default growth limit for the size in the form, or undefined while the size is not a number. */
function defaultGrowthLimit(storageGb: string): number | undefined {
  const size = wholeNumber(storageGb);
  return Number.isFinite(size) ? defaultDiskGrowthLimitGb(size) : undefined;
}

function signedWholeNumber(text: string): number {
  return /^-?\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
}

/** Request body for the kind's API route. Field names and shapes are the existing contract. */
function buildSpec(kind: ResourceKind, values: FormValues): Record<string, unknown> {
  const { name, boundWorkloads, cpuPreset, memoryPreset } = values;
  switch (kind) {
    case 'service':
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
        // Always sent, so clearing the last one removes its permission too. Internal allows none.
        invokers: values.exposure === 'internal' ? [] : values.invokers,
      };
    case 'job': {
      const schedule = values.schedule.trim();
      const env = filledRows(values.env).map(row => ({ name: row.key.trim(), value: row.value }));
      const maxRetries = optionalWholeNumber(values.maxRetries);
      const taskTimeoutSeconds = optionalWholeNumber(values.taskTimeoutSeconds);
      return {
        name, command: lines(values.command), args: lines(values.args),
        ...(schedule ? { schedule } : {}), cpuPreset, memoryPreset,
        ...(values.externalDatabaseIds.length > 0 ? { externalDatabaseIds: values.externalDatabaseIds } : {}),
        ...(env.length > 0 ? { env } : {}),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        ...(taskTimeoutSeconds === undefined ? {} : { taskTimeoutSeconds }),
      };
    }
    case 'database': {
      const maxConnectionsText = values.maxConnections.trim();
      const logMinDurationText = values.logMinDurationMs.trim();
      const workMemText = values.flagWorkMem.trim();
      const maintenanceWorkMemText = values.flagMaintenanceWorkMem.trim();
      const databaseFlags: Record<string, string> = {};
      if (workMemText !== '') databaseFlags.work_mem = workMemText;
      if (maintenanceWorkMemText !== '') databaseFlags.maintenance_work_mem = maintenanceWorkMemText;
      return {
        name, boundWorkloads, postgresVersion: values.postgresVersion, tierPreset: values.tierPreset,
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
        logMinDurationMs: logMinDurationText === '' ? undefined : signedWholeNumber(logMinDurationText),
        pgStatStatements: values.pgStatStatements === '' ? undefined : values.pgStatStatements === 'true',
        ...(Object.keys(databaseFlags).length > 0 ? { databaseFlags } : {}),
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
      return { name, boundWorkloads };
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
function parseJobOrBucket(kind: 'job' | 'bucket', values: FormValues, stored: Record<string, unknown> | undefined):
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
  minPostgresMajor?: number;
  knownExternalDatabaseIds?: ReadonlySet<string>;
}

/** Mirrors the server's rules so a bad spec never leaves the browser. Returns the first problem. */
function validate(kind: ResourceKind, values: FormValues, databaseContext?: DatabaseValidationContext): string | null {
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
  }
  if ((kind === 'service' || kind === 'job') && values.cpuPreset === '1' && values.memoryPreset === '4Gi') {
    return '4Gi of memory needs 2 vCPU. Choose 2 vCPU or less memory.';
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
  if (kind === 'job' && values.schedule.trim() && !CRON_PATTERN.test(values.schedule.trim())) {
    return 'Enter a five-field cron schedule, for example 0 2 * * *.';
  }
  if (kind === 'database') {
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
    try {
      const parsed = parseDatabaseSpec(buildSpec(kind, values));
      if (databaseContext?.region && parsed.preferredZone && !parsed.preferredZone.startsWith(databaseContext.region + '-')) {
        return `Choose a zone in ${databaseContext.region}.`;
      }
      if (databaseContext?.minStorageGb !== undefined && parsed.storageGb < databaseContext.minStorageGb) {
        return 'Cloud SQL storage cannot be reduced.';
      }
      const nextMajor = postgresMajorVersion(parsed.postgresVersion);
      if (databaseContext?.minPostgresMajor !== undefined && nextMajor !== null && nextMajor < databaseContext.minPostgresMajor) {
        return 'PostgreSQL major version cannot be downgraded.';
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

const CREATE_DESCRIPTION: Record<ResourceKind, string> = {
  service: 'Creates an empty Cloud Run Service that runs a placeholder container. To put your code on it, open the Service and use Deploy: stage an image digest or set up a Git source. To deploy a new app in one step, use Deploy in the header instead.',
  job: 'A task that runs to completion on Cloud Run, on demand or on a schedule.',
  database: 'Managed PostgreSQL on Cloud SQL, reachable only over private networking.',
  secret: 'A versioned, sensitive value in Secret Manager for your Services and Jobs.',
  bucket: 'Object storage on Cloud Storage with public access blocked.',
};

const BINDING_HINT: Record<'database' | 'secret' | 'bucket', string> = {
  database: 'Bound Services and Jobs are connected to this Database’s private network.',
  secret: 'Bound Services and Jobs can read this Secret at runtime.',
  bucket: 'Bound Services and Jobs can read and write objects in this Bucket.',
};

/** Identifiers are typed in mono. Placeholders stay faint so an example never reads as a filled-in value. */
const MONO_INPUT = 'font-mono text-[13px] placeholder:text-muted-foreground/55 md:text-[13px]';

/* ------------------------------------------------------------------ */
/* Bound workloads                                                     */
/* ------------------------------------------------------------------ */

interface WorkloadOption {
  name: string;
  /** Null when a bound name no longer matches any Managed Service or Job. */
  kind: 'service' | 'job' | null;
}

/** Checkbox chips for the Services and Jobs a data resource is bound to. */
function BoundWorkloads({ options, selected, onChange, hint, disabled, label = 'Bound workloads', empty }: {
  options: WorkloadOption[];
  selected: string[];
  onChange: (names: string[]) => void;
  hint: ReactNode;
  disabled: boolean;
  label?: string;
  /** Shown instead of the hint when there is nothing to choose. */
  empty?: string;
}) {
  const labelId = useId();
  const hintId = useId();

  function toggle(name: string, checked: boolean) {
    onChange(checked ? [...selected, name] : selected.filter(item => item !== name));
  }

  return (
    <div role="group" aria-labelledby={labelId} aria-describedby={hintId} className="grid min-w-0 gap-2 sm:col-span-2">
      <span id={labelId} className="text-[13px] font-medium text-foreground">
        {label}
        <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
      </span>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => {
            const checked = selected.includes(option.name);
            return (
              <label
                key={option.name}
                title={option.kind
                  ? `${RESOURCE_KINDS[option.kind].label} ${option.name}`
                  : `No Service or Job named ${option.name} exists in this Environment. Clear it to remove the binding.`}
                className={cn(
                  'relative inline-flex h-7 min-w-0 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2 font-mono text-xs font-medium transition-colors',
                  'has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/30',
                  checked
                    ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  !option.kind && 'border-dashed',
                  disabled && 'cursor-not-allowed opacity-60',
                )}
              >
                {/* The real checkbox covers the chip, so pointer, touch, and keyboard all reach it. */}
                <input
                  type="checkbox"
                  className="absolute inset-0 size-full cursor-pointer appearance-none rounded-lg opacity-0 disabled:cursor-not-allowed"
                  checked={checked}
                  disabled={disabled}
                  onChange={event => toggle(option.name, event.target.checked)}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'grid size-3.5 shrink-0 place-items-center rounded-[4px] border transition-colors',
                    checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40',
                  )}
                >
                  {checked && <Check size={10} strokeWidth={3} />}
                </span>
                <span className="truncate">{option.name}</span>
                {option.kind
                  ? <KindIcon kind={option.kind} size={12} className="shrink-0 text-muted-foreground" />
                  : <span className="shrink-0 font-sans text-[10px] font-medium text-warning">removed</span>}
              </label>
            );
          })}
        </div>
      )}
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        {options.length > 0
          ? hint
          : empty ?? 'There are no Managed Services or Jobs in this Environment yet. Create one first, then edit this resource to bind it.'}
      </span>
    </div>
  );
}

interface ExternalDatabaseOption {
  id: string;
  name: string;
  region?: string;
  resolved: boolean;
}

/** Checkbox chips for External Cloud SQL Databases bound to a Cloud Run Service or Job. */
function ExternalDatabaseBindings({
  options,
  selected,
  onChange,
  disabled,
}: {
  options: ExternalDatabaseOption[];
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
}) {
  const labelId = useId();
  const hintId = useId();

  function toggle(id: string, checked: boolean) {
    onChange(checked ? [...selected, id] : selected.filter(item => item !== id));
  }

  return (
    <div role="group" aria-labelledby={labelId} aria-describedby={hintId} className="grid min-w-0 gap-2 sm:col-span-2">
      <span id={labelId} className="text-[13px] font-medium text-foreground">
        External databases
        <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
      </span>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => {
            const checked = selected.includes(option.id);
            return (
              <label
                key={option.id}
                title={option.resolved
                  ? `Existing GCP database ${option.name}${option.region ? ` (${option.region})` : ''}`
                  : `Existing GCP database ${option.id} is no longer synced in this project. Clear it before saving.`}
                className={cn(
                  'relative inline-flex h-7 min-w-0 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2 font-mono text-xs font-medium transition-colors',
                  'has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/30',
                  checked
                    ? option.resolved
                      ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                      : 'border-destructive/50 bg-destructive/[0.08] text-destructive'
                    : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  !option.resolved && 'border-dashed',
                  disabled && 'cursor-not-allowed opacity-60',
                )}
              >
                <input
                  type="checkbox"
                  className="absolute inset-0 size-full cursor-pointer appearance-none rounded-lg opacity-0 disabled:cursor-not-allowed"
                  checked={checked}
                  disabled={disabled}
                  onChange={event => toggle(option.id, event.target.checked)}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'grid size-3.5 shrink-0 place-items-center rounded-[4px] border transition-colors',
                    checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40',
                  )}
                >
                  {checked && <Check size={10} strokeWidth={3} />}
                </span>
                <span className="truncate">{option.name}</span>
                {option.resolved
                  ? <KindIcon kind="database" size={12} className="shrink-0 text-muted-foreground" />
                  : <span className="shrink-0 font-sans text-[10px] font-medium text-destructive">unresolved</span>}
              </label>
            );
          })}
        </div>
      )}
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        {options.length > 0
          ? 'Grants runtime Cloud SQL IAM access and mounts non-secret connection metadata (SOLDECK_EXTERNAL_DATABASES). Binding does not choose a logical database, create external SQL users, grant SQL privileges, or use static JSON keys.'
          : 'No existing Cloud SQL databases have been synced in this project yet.'}
      </span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Form                                                                */
/* ------------------------------------------------------------------ */

const CUSTOM_SENTINEL = '__custom__';

interface PresetOption {
  value: string;
  label: string;
  disabled?: boolean;
}

function PresetSelectField({
  label,
  hint,
  value,
  options,
  onChange,
  disabled,
  customInputProps,
}: {
  label: string;
  hint?: string;
  value: string;
  options: readonly PresetOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  customInputProps?: {
    type?: 'text' | 'number';
    min?: number;
    max?: number;
    placeholder?: string;
    required?: boolean;
  };
}) {
  const selectId = useId();
  const isPreset = options.some(option => option.value === value);
  const [customMode, setCustomMode] = useState(!isPreset);
  const showCustom = customMode || !isPreset;
  const selectValue = showCustom ? CUSTOM_SENTINEL : value;
  const inputType = customInputProps?.type ?? 'number';

  return (
    <div className="grid min-w-0 gap-1.5 text-[13px] font-medium text-foreground">
      <label htmlFor={selectId}>{label}</label>
      <div className="grid gap-2">
        <NativeSelect
          id={selectId}
          value={selectValue}
          disabled={disabled}
          onChange={event => {
            const next = event.target.value;
            if (next === CUSTOM_SENTINEL) {
              setCustomMode(true);
            } else {
              setCustomMode(false);
              onChange(next);
            }
          }}
        >
          {options.map(option => (
            <NativeSelectOption key={option.value} value={option.value} disabled={option.disabled && option.value !== value}>
              {option.label}
            </NativeSelectOption>
          ))}
          <NativeSelectOption value={CUSTOM_SENTINEL}>Custom…</NativeSelectOption>
        </NativeSelect>
        {showCustom && (
          <Input
            type={inputType}
            inputMode={inputType === 'number' && (customInputProps?.min === undefined || customInputProps.min >= 0) ? 'numeric' : undefined}
            step={inputType === 'number' ? 1 : undefined}
            min={customInputProps?.min}
            max={customInputProps?.max}
            required={customInputProps?.required}
            disabled={disabled}
            aria-label={`${label} (custom)`}
            placeholder={customInputProps?.placeholder}
            autoComplete={inputType === 'text' ? 'off' : undefined}
            autoCapitalize={inputType === 'text' ? 'none' : undefined}
            spellCheck={inputType === 'text' ? false : undefined}
            className={MONO_INPUT}
            value={value}
            onChange={event => onChange(event.target.value)}
          />
        )}
      </div>
      {hint && <span className="text-xs font-normal leading-relaxed text-muted-foreground">{hint}</span>}
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={cn(
      'flex items-start gap-2.5 rounded-md border border-border/80 bg-muted/20 px-3 py-2.5 text-sm transition-colors',
      disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/40',
    )}>
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={event => onChange(event.target.checked)}
      />
      <span className="grid gap-0.5">
        <span className="font-medium leading-snug text-foreground">{label}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

const STORAGE_LIMIT_PRESETS: readonly PresetOption[] = [
  { value: '0', label: 'No limit' },
  { value: '25', label: '25 GB' },
  { value: '50', label: '50 GB' },
  { value: '100', label: '100 GB' },
  { value: '250', label: '250 GB' },
  { value: '500', label: '500 GB' },
  { value: '1024', label: '1 TB (1024 GB)' },
];

const MAX_CONNECTIONS_PRESETS: readonly PresetOption[] = [
  { value: '', label: 'Cloud SQL default' },
  { value: '25', label: '25 connections' },
  { value: '50', label: '50 connections' },
  { value: '100', label: '100 connections' },
  { value: '200', label: '200 connections' },
  { value: '500', label: '500 connections' },
  { value: '1000', label: '1,000 connections' },
];

const SLOW_QUERY_PRESETS: readonly PresetOption[] = [
  { value: '', label: 'Disabled (default)' },
  { value: '250', label: 'Slower than 250 ms' },
  { value: '500', label: 'Slower than 500 ms' },
  { value: '1000', label: 'Slower than 1 second' },
  { value: '5000', label: 'Slower than 5 seconds' },
  { value: '0', label: 'Every query (0 ms)' },
];

const BACKUP_RETENTION_PRESETS: readonly PresetOption[] = [
  { value: '7', label: '7 backups (default)' },
  { value: '14', label: '14 backups' },
  { value: '30', label: '30 backups' },
];

function DatabaseSettingsFields({ values, set, region, protectedEnvironment }: {
  values: FormValues;
  set: <K extends keyof FormValues>(field: K, value: FormValues[K]) => void;
  region: string;
  protectedEnvironment: boolean;
}) {
  const zonePresets: readonly PresetOption[] = [
    { value: '', label: 'Automatic (Google chooses)' },
    { value: `${region}-a`, label: `${region}-a` },
    { value: `${region}-b`, label: `${region}-b` },
    { value: `${region}-c`, label: `${region}-c` },
  ];
  const requestedStorage = wholeNumber(values.storageGb);
  const defaultLimit = defaultGrowthLimit(values.storageGb);
  const storageLimitPresets: readonly PresetOption[] = [
    { value: '', label: defaultLimit === undefined ? 'Default (twice the size, at least 100 GB)' : `Default: ${defaultLimit} GB (twice the size, at least 100 GB)` },
    ...STORAGE_LIMIT_PRESETS.map(option => {
      const gb = Number(option.value);
      return gb > 0 && Number.isFinite(requestedStorage) && gb < requestedStorage
        ? { ...option, disabled: true }
        : option;
    }),
  ];

  return (
    <div className="space-y-4 sm:col-span-2">
      {/* Availability & zone */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Availability & zone</h4>
        </div>
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <Field label="Deployment" hint="Regional HA keeps a standby in a second zone, lets you recover to a point in time, and costs about twice as much.">
            <NativeSelect value={values.availabilityType} onChange={event => {
              const availability = pick(event.target.value, databaseAvailabilityTypes, 'ZONAL');
              set('availabilityType', availability);
              if (availability === 'REGIONAL') {
                if (values.tierPreset === 'micro') set('tierPreset', 'small');
                set('backupEnabled', true);
                set('pointInTimeRecovery', true);
              }
            }}>
              <NativeSelectOption value="ZONAL">Zonal (single zone)</NativeSelectOption>
              <NativeSelectOption value="REGIONAL">Regional HA (multi-zone)</NativeSelectOption>
            </NativeSelect>
          </Field>
          <PresetSelectField
            label="Preferred zone"
            hint="Pin to a specific zone or let Google choose."
            value={values.preferredZone}
            options={zonePresets}
            onChange={next => set('preferredZone', next)}
            customInputProps={{ type: 'text', placeholder: `${region}-d` }}
          />
        </div>
      </section>

      {/* Backup & recovery */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Backups & recovery</h4>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <ToggleRow
            label="Automated daily backups"
            description={values.readReplicas.length > 0
              ? 'Scheduled Cloud SQL snapshots for recovery. Required while Managed Read Replicas are configured.'
              : 'Scheduled Cloud SQL snapshots for recovery.'}
            checked={values.backupEnabled}
            disabled={values.availabilityType === 'REGIONAL' || values.readReplicas.length > 0}
            onChange={checked => {
              if (!checked && (values.availabilityType === 'REGIONAL' || values.readReplicas.length > 0)) return;
              set('backupEnabled', checked);
              if (!checked) set('pointInTimeRecovery', false);
            }}
          />
          <ToggleRow
            label="Point-in-time recovery"
            description="Enables Cloud SQL point-in-time recovery within the available transaction-log window. Required for read replicas and for cloning to a point in time."
            checked={values.pointInTimeRecovery}
            disabled={!values.backupEnabled || values.availabilityType === 'REGIONAL' || values.readReplicas.length > 0}
            onChange={checked => set('pointInTimeRecovery', checked)}
          />
        </div>
        {values.backupEnabled && (
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field label="Backup window (UTC)">
              <Input
                type="time"
                required
                value={values.backupStartTime}
                onChange={event => set('backupStartTime', event.target.value)}
              />
            </Field>
            <PresetSelectField
              label="Backups retained"
              hint="Number of automated backup snapshots retained."
              value={values.backupRetention}
              options={BACKUP_RETENTION_PRESETS}
              onChange={next => set('backupRetention', next)}
              customInputProps={{ type: 'number', min: 1, max: 365, required: true, placeholder: 'Backup count (1–365)' }}
            />
          </div>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Soldeck configures transaction-log retention to the smaller of the backup count and 7 days. Snapshot retention is a count, not a duration.
        </p>
      </section>

      {/* Storage & database flags */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Storage & database flags</h4>
        </div>
        <div className="grid gap-2">
          <ToggleRow
            label="Automatic storage increases"
            description="Automatically expand disk capacity before running out of space."
            checked={values.diskAutoresize}
            onChange={checked => set('diskAutoresize', checked)}
          />
          {values.diskAutoresize && (
            <div className="sm:max-w-xs">
              <PresetSelectField
                label="Storage growth limit"
                hint="How large automatic increases may make the disk. Cloud SQL storage can never be made smaller. 0 means no limit."
                value={values.diskAutoresizeLimitGb}
                options={storageLimitPresets}
                onChange={next => set('diskAutoresizeLimitGb', next)}
                customInputProps={{ type: 'number', min: 0, max: 65536, required: true, placeholder: 'GB (0 = unlimited)' }}
              />
            </div>
          )}
          <ToggleRow
            label="IAM database authentication"
            description="Allow Cloud Run services and GCP identities to connect without passwords."
            checked={values.iamAuthEnabled}
            onChange={checked => set('iamAuthEnabled', checked)}
          />
          <ToggleRow
            label="Deletion protection"
            description={protectedEnvironment
              ? 'Always enabled while this Environment is Protected. Switch the Environment to Standard to manage deletion protection per database.'
              : 'Prevents accidental deletion of this Cloud SQL instance and its read replicas. Disable and apply before removing the database.'}
            checked={protectedEnvironment || values.deletionProtection}
            disabled={protectedEnvironment}
            onChange={checked => {
              if (!protectedEnvironment) set('deletionProtection', checked);
            }}
          />
        </div>
        <div className="grid items-start gap-3 border-t border-border/70 pt-3 sm:grid-cols-2">
          <PresetSelectField
            label="Maximum connections"
            hint="Override PostgreSQL max_connections."
            value={values.maxConnections}
            options={MAX_CONNECTIONS_PRESETS}
            onChange={next => set('maxConnections', next)}
            customInputProps={{ type: 'number', min: 14, max: 262140, placeholder: 'e.g. 150' }}
          />
          <PresetSelectField
            label="Slow query logging"
            hint="Record slow queries to Cloud Logging."
            value={values.logMinDurationMs}
            options={SLOW_QUERY_PRESETS}
            onChange={next => set('logMinDurationMs', next)}
            customInputProps={{ type: 'number', min: -1, max: 2147483647, placeholder: 'Milliseconds (-1 disables)' }}
          />
          <Field label="Work memory (work_mem, KB)" optional hint="Per-operation sort/hash memory (64–2147483647 KB).">
            <Input
              type="number"
              inputMode="numeric"
              min={64}
              max={2147483647}
              step={1}
              value={values.flagWorkMem}
              onChange={event => set('flagWorkMem', event.target.value)}
              placeholder="Cloud SQL default"
              className={MONO_INPUT}
            />
          </Field>
          <Field label="Maintenance work memory (maintenance_work_mem, KB)" optional hint="VACUUM/index memory (1024–2147483647 KB).">
            <Input
              type="number"
              inputMode="numeric"
              min={1024}
              max={2147483647}
              step={1}
              value={values.flagMaintenanceWorkMem}
              onChange={event => set('flagMaintenanceWorkMem', event.target.value)}
              placeholder="Cloud SQL default"
              className={MONO_INPUT}
            />
          </Field>
          <div className="sm:col-span-2 sm:max-w-xs">
            <Field label="Query statistics (pg_stat_statements)" hint="Track execution stats across queries.">
              <NativeSelect value={values.pgStatStatements} onChange={event => set('pgStatStatements', event.target.value)}>
                <NativeSelectOption value="">Cloud SQL default</NativeSelectOption>
                <NativeSelectOption value="true">Top-level statements</NativeSelectOption>
                <NativeSelectOption value="false">Disabled</NativeSelectOption>
              </NativeSelect>
            </Field>
          </div>
        </div>
      </section>

      {/* Managed read replicas */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Read replicas</h4>
            <p className="text-xs text-muted-foreground">
              Created by Soldeck on the private network with encrypted connections only. Requires automated backups and point-in-time recovery.
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              if (!values.backupEnabled) set('backupEnabled', true);
              if (!values.pointInTimeRecovery) set('pointInTimeRecovery', true);
              const defaultName = generateNextReplicaName(
                values.name,
                values.readReplicas.map(item => item.name),
              );
              set('readReplicas', [
                ...values.readReplicas,
                {
                  name: defaultName,
                  region: '',
                  tierPreset: 'small',
                  storageGb: String(Number.isFinite(requestedStorage) && requestedStorage >= 10 ? requestedStorage : 10),
                  availabilityType: 'ZONAL',
                },
              ]);
            }}
          >
            Add read replica
          </Button>
        </div>

        {values.readReplicas.length === 0 ? (
          <p className="text-xs text-muted-foreground">No read replicas configured.</p>
        ) : (
          <div className="grid gap-3">
            {values.readReplicas.map((replica, index) => {
              const updateReplica = (patch: Partial<ReadReplicaFormRow>) => {
                set(
                  'readReplicas',
                  values.readReplicas.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
                );
              };
              const minReplicaStorage = Math.max(
                Number.isFinite(requestedStorage) ? requestedStorage : 10,
                replica.appliedStorageGb ?? 10,
              );
              const isApplied = replica.appliedStorageGb !== undefined;
              return (
                <div key={`${index}-${replica.appliedRegion ?? 'new'}`} className="grid gap-2.5 rounded-md border border-border bg-background p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Replica #{index + 1}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => set('readReplicas', values.readReplicas.filter((_, idx) => idx !== index))}
                    >
                      Remove
                    </Button>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <Field label="Replica instance name">
                      <Input
                        value={replica.name}
                        onChange={event => updateReplica({ name: event.target.value })}
                        required
                        maxLength={48}
                        className={MONO_INPUT}
                      />
                    </Field>
                    <Field
                      label="Region"
                      optional
                      hint={isApplied ? 'Region cannot be changed in place on an applied replica.' : `Defaults to ${region}.`}
                    >
                      <Input
                        value={replica.region}
                        onChange={event => updateReplica({ region: event.target.value })}
                        placeholder={region}
                        readOnly={isApplied}
                        className={cn(MONO_INPUT, isApplied && 'cursor-default text-muted-foreground')}
                      />
                    </Field>
                    <Field label="Dedicated machine size">
                      <NativeSelect
                        value={replica.tierPreset}
                        onChange={event => updateReplica({ tierPreset: event.target.value === 'medium' ? 'medium' : 'small' })}
                      >
                        <NativeSelectOption value="small">small · {TIER_DETAIL.small}</NativeSelectOption>
                        <NativeSelectOption value="medium">medium · {TIER_DETAIL.medium}</NativeSelectOption>
                      </NativeSelect>
                    </Field>
                    <Field label="Storage (GB)" hint={`At least ${minReplicaStorage} GB.`}>
                      <Input
                        type="number"
                        inputMode="numeric"
                        min={minReplicaStorage}
                        max={65536}
                        step={1}
                        required
                        value={replica.storageGb}
                        onChange={event => updateReplica({ storageGb: event.target.value })}
                        className={MONO_INPUT}
                      />
                    </Field>
                    <Field label="Availability" className="sm:col-span-2">
                      <NativeSelect
                        value={replica.availabilityType}
                        onChange={event => updateReplica({ availabilityType: event.target.value === 'REGIONAL' ? 'REGIONAL' : 'ZONAL' })}
                      >
                        <NativeSelectOption value="ZONAL">Zonal (default)</NativeSelectOption>
                        <NativeSelectOption value="REGIONAL">Regional HA</NativeSelectOption>
                      </NativeSelect>
                    </Field>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

function ResourceForm({ state, submitting, setSubmitting }: {
  state: ResourceFormState;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
}) {
  const {
    managed, external, environment, target, protectedEnvironment, locked, lockReason, saveResource, closeForm, liveDatabaseStates,
  } = useWorkspace();
  const { gate } = useProjectAccess();
  const { kind, resource } = state;
  const { label } = RESOURCE_KINDS[kind];
  const editing = resource !== undefined;
  const isData = kind === 'database' || kind === 'secret' || kind === 'bucket';

  const [values, setValues] = useState(() => {
    const initial = initialValues(resource);
    // "Remove binding": the removed workloads start unticked; saving is the normal reviewed edit.
    return state.unbind?.length
      ? { ...initial, boundWorkloads: initial.boundWorkloads.filter(name => !state.unbind?.includes(name)) }
      : initial;
  });
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  // Who can reach the service when the sheet opened: turning Public on needs the confirmation.
  const [initialExposure] = useState(() => (resource?.managed ? exposureFromSpec(resource.managed.spec) : null));
  const confirmsPublic = kind === 'service' && turnsPublicOn(values.exposure, initialExposure);

  // Job and Bucket: the risky changes in this edit (same rules as the server) and the user's confirmations.
  const [confirmedRisks, setConfirmedRisks] = useState<EditRisk[]>([]);
  const storedSpec = resource?.managed?.spec;
  const jobOrBucket = kind === 'job' || kind === 'bucket' ? parseJobOrBucket(kind, values, storedSpec) : null;
  const parsedSpec = jobOrBucket && 'spec' in jobOrBucket ? jobOrBucket.spec : null;
  const risks: EditRisk[] = !parsedSpec ? []
    : kind === 'bucket' ? bucketEditRisks(parsedSpec as BucketSpec, storedSpec ? [storedSpec as Partial<BucketSpec>] : [])
      : jobEditRisks(parsedSpec as JobSpec, storedSpec ? [storedSpec as Partial<JobSpec>] : []);
  const unconfirmed = risks.filter(risk => !confirmedRisks.includes(risk));
  // Saving the same configuration again would create an empty plan, so it is not offered.
  const unchanged = editing && parsedSpec !== null && resource.managed?.status === 'healthy' && sameManagedSpec(parsedSpec, storedSpec);

  function set<K extends keyof FormValues>(field: K, value: FormValues[K]) {
    setValues(current => ({ ...current, [field]: value }));
  }
  const setJobBucket: SetField = (field, value) => setValues(current => ({ ...current, [field]: value }));

  // Names bound when the sheet opened stay listed, even if that Service or Job is gone.
  const [initiallyBound] = useState(() => [...new Set([...values.boundWorkloads, ...(state.unbind ?? [])])]);
  // The same resolver as the Resources row and detail pages, so "removed" agrees everywhere.
  const workloads = new Map<string, WorkloadOption>();
  for (const item of managed) {
    if ((item.resourceType === 'service' || item.resourceType === 'job') && !item.releasedAt && !workloads.has(item.name)) {
      workloads.set(item.name, { name: item.name, kind: item.resourceType });
    }
  }
  for (const bound of resolveBoundWorkloads(initiallyBound, managed)) {
    if (!workloads.has(bound.name)) workloads.set(bound.name, { name: bound.name, kind: bound.kind });
  }
  const workloadOptions = [...workloads.values()].sort((a, b) => a.name.localeCompare(b.name));

  // Services that may call this one: the other services Soldeck created here, and any chosen before
  // (shown as removed when that service is gone).
  const [initialInvokers] = useState(values.invokers);
  const callers = new Map<string, WorkloadOption>();
  for (const item of managed) {
    if (item.resourceType === 'service' && !item.releasedAt && !item.adoption && item.name !== values.name) {
      callers.set(item.name, { name: item.name, kind: 'service' });
    }
  }
  for (const caller of initialInvokers) if (!callers.has(caller)) callers.set(caller, { name: caller, kind: null });
  const callerOptions = [...callers.values()].sort((a, b) => a.name.localeCompare(b.name));
  // Allowing a service to call this one is an IAM grant on this service, as Public is.
  const callersReason = publicExposureGate(gate);
  // Each newly chosen caller gets a new variable, so it changes too (a new revision, which the preview describes).
  const addedCallers = values.exposure === 'internal' ? []
    : values.invokers.filter(caller => !initialInvokers.includes(caller) && callers.get(caller)?.kind === 'service');

  // External databases on the active Cloud Target plus any retained unresolved selections.
  const [initiallyBoundExternal] = useState(values.externalDatabaseIds);
  const externalDatabasesMap = new Map<string, ExternalDatabaseOption>();
  const knownExternalDatabaseIds = new Set<string>();
  for (const item of external) {
    if (item.resourceType === 'database' && item.cloudTargetId === target.id && !externalDatabasesMap.has(item.id)) {
      externalDatabasesMap.set(item.id, {
        id: item.id,
        name: item.nativeName,
        region: item.region,
        resolved: true,
      });
      knownExternalDatabaseIds.add(item.id);
    }
  }
  for (const externalId of [...initiallyBoundExternal, ...values.externalDatabaseIds]) {
    if (!externalDatabasesMap.has(externalId)) {
      externalDatabasesMap.set(externalId, {
        id: externalId,
        name: externalId,
        resolved: false,
      });
    }
  }
  const externalDatabaseOptions = [...externalDatabasesMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  const name = values.name;
  // Variable names this Service's bound Secrets are injected under; a plain variable may not take one.
  const boundSecretEnvNames = new Map(managed.flatMap(item => item.resourceType === 'secret' && !item.releasedAt &&
    specList(item.spec.boundWorkloads).includes(name) ? [[secretEnvVarName(item.name), item.name] as const] : []));
  const managedTwin = !editing && managed.some(item => item.resourceType === kind && item.name === name);
  const externalTwin = !editing && !managedTwin && external.some(item => item.resourceType === kind && item.nativeName === name);
  const minInstances = wholeNumber(values.minInstances);
  const maxInstances = wholeNumber(values.maxInstances);
  const scaleConflict = minInstances > maxInstances;
  const editingProvisionedDatabase = editing && resource.provisioned && kind === 'database';
  const appliedDatabase = resource?.managed?.appliedSpec ?? resource?.managed?.spec;
  const minStorageGb = editingProvisionedDatabase
    ? Math.max(specNumber(appliedDatabase?.storageGb) ?? 10, liveDatabaseStates[resource.id]?.diskSizeGb ?? 10) : undefined;
  const minPostgresMajor = editingProvisionedDatabase ? postgresMajorVersion(appliedDatabase?.postgresVersion) ?? undefined : undefined;

  function fail(message: string) {
    setError(message);
    scroller.current?.scrollTo({ top: 0 });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || locked) return;
    if (managedTwin) {
      fail(`A ${label} named ${name} already exists in this Environment. Close this sheet and edit it instead.`);
      return;
    }
    const problem = validate(
      kind,
      values,
      kind === 'database'
        ? { region: target.defaultRegion, minStorageGb, minPostgresMajor }
        : kind === 'service' || kind === 'job'
          ? { region: target.defaultRegion, knownExternalDatabaseIds, secretEnvNames: kind === 'service' ? boundSecretEnvNames : undefined }
          : undefined,
    );
    if (problem) {
      fail(problem);
      return;
    }
    // A new Secret is injected under a variable named after it, which may not be a reserved name.
    const secretProblem = kind === 'secret' && !editing ? secretNameProblem(name) : null;
    if (secretProblem) {
      fail(secretProblem);
      return;
    }
    if (confirmsPublic && !values.publicConfirmed) {
      fail(`Confirm "${PUBLIC_ACCESS_STATEMENT}" to make this Service Public, or choose who can reach it again.`);
      return;
    }
    if (jobOrBucket && 'problem' in jobOrBucket) {
      fail(jobOrBucket.problem);
      return;
    }
    if (unchanged) {
      fail(`Nothing changed. Edit a setting before saving, or close this sheet.`);
      return;
    }
    if (unconfirmed.length > 0) {
      fail('Confirm each risky change below before saving, or undo it.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await saveResource(kind, {
        ...buildSpec(kind, values),
        // Sent only for the risks this edit has; the server checks them again.
        ...(risks.length > 0 ? { confirmedRisks: risks } : {}),
      });
      closeForm();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      fail(errorMessage(failure, `Could not save this ${label}. Try again.`));
    } finally {
      setSubmitting(false);
    }
  }

  const nameHint = editing
    ? 'The name cannot be changed after creation.'
    : managedTwin
      ? <span className="text-destructive">A {label} named {name} already exists in this Environment. Edit it instead.</span>
      : externalTwin
        ? <span className="text-warning">An External {label} named {name} already exists in this GCP project, so creating it may fail.</span>
        : kind === 'bucket'
          ? '3 to 48 lowercase letters, numbers or hyphens, starting with a letter. Bucket names are shared across all of Google Cloud, so pick a unique one.'
          : 'Up to 48 lowercase letters, numbers or hyphens, starting with a letter.';

  const sizing = (
    <>
      <Field label="CPU">
        <NativeSelect
          value={values.cpuPreset}
          onChange={event => {
            const cpuPreset = pick(event.target.value, cpuPresets, '1');
            setValues(current => ({
              ...current,
              cpuPreset,
              // 1 vCPU cannot be combined with 4Gi.
              memoryPreset: cpuPreset === '1' && current.memoryPreset === '4Gi' ? '2Gi' : current.memoryPreset,
            }));
          }}
        >
          {cpuPresets.map(cpu => <NativeSelectOption key={cpu} value={cpu}>{cpu} vCPU</NativeSelectOption>)}
        </NativeSelect>
      </Field>
      <Field label="Memory" hint={values.cpuPreset === '1' ? '4Gi needs 2 vCPU.' : undefined}>
        <NativeSelect
          value={values.memoryPreset}
          onChange={event => set('memoryPreset', pick(event.target.value, memoryPresets, '512Mi'))}
        >
          {memoryPresets.map(memory => (
            <NativeSelectOption key={memory} value={memory} disabled={memory === '4Gi' && values.cpuPreset === '1'}>
              {memory}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
    </>
  );

  return (
    <form onSubmit={event => void submit(event)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeading
        className="border-b border-border px-6 py-5 pr-16"
        icon={<KindIcon kind={kind} size={17} />}
        title={editing ? <>Edit <span className="font-mono">{resource.name}</span></> : `New ${label}`}
        description={editing
          ? `Change how this ${label} is configured in ${environment.name}. Soldeck updates it in place where GCP allows.`
          : CREATE_DESCRIPTION[kind]}
      />

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="grid gap-5">
          {error && <InlineAlert title={editing ? `Could not save ${resource.name}` : `Could not create this ${label}`}>{error}</InlineAlert>}
          {locked && (
            <InlineAlert tone="warning" title="Changes are paused">
              {lockReason} You can save this {label} once that finishes.
            </InlineAlert>
          )}

          <div className="grid items-start gap-x-4 gap-y-5 sm:grid-cols-2">
            <Field label="Name" hint={nameHint} className="sm:col-span-2">
              <Input
                value={name}
                onChange={event => set('name', event.target.value)}
                readOnly={editing}
                // Keeps initial focus on the first field that can actually be changed.
                tabIndex={editing ? -1 : undefined}
                required
                minLength={kind === 'bucket' ? 3 : undefined}
                maxLength={48}
                pattern={NAME_PATTERN_ATTRIBUTE}
                title="Lowercase letters, numbers and hyphens. Start with a letter and end with a letter or number."
                placeholder={kind === 'bucket' ? `${target.projectId}-uploads`.slice(0, 48) : PLACEHOLDER[kind]}
                aria-invalid={managedTwin || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className={cn(MONO_INPUT, editing && 'cursor-default text-muted-foreground focus-visible:ring-0')}
              />
            </Field>

            {kind === 'service' && (
              <>
                <Field label="Port" hint="The port your container listens on.">
                  <Input
                    type="number" inputMode="numeric" min={1} max={65535} step={1} required
                    value={values.port}
                    onChange={event => set('port', event.target.value)}
                    className={MONO_INPUT}
                  />
                </Field>
                <div className="sm:col-span-2">
                  <ExposureChoice
                    value={values.exposure}
                    onChange={exposure => setValues(current => ({ ...current, exposure, publicConfirmed: false }))}
                    disabled={submitting}
                    publicReason={initialExposure === 'public' ? null : publicExposureGate(gate)}
                    confirmPublic={values.publicConfirmed}
                    onConfirmPublicChange={confirmsPublic ? confirmed => set('publicConfirmed', confirmed) : undefined}
                    help={editing
                      ? 'Saving a change here previews and applies it like any other setting.'
                      : 'Authenticated is the default: the service gets a URL, and callers must sign in with Google Cloud permission to call it.'}
                  />
                </div>
                {sizing}
                <Field label="Maximum concurrency" optional hint="Requests per instance. Leave blank to use the Cloud Run setting.">
                  <Input type="number" inputMode="numeric" min={1} max={1000} step={1}
                    value={values.maxConcurrency} onChange={event => set('maxConcurrency', event.target.value)}
                    className={MONO_INPUT} />
                </Field>
                <Field label="Request timeout" optional hint="Seconds. Leave blank to use the Cloud Run setting.">
                  <Input type="number" inputMode="numeric" min={1} max={3600} step={1}
                    value={values.requestTimeoutSeconds} onChange={event => set('requestTimeoutSeconds', event.target.value)}
                    className={MONO_INPUT} />
                </Field>
                <Field label="Minimum instances" hint="0 scales to zero when idle. Each instance above 0 is kept warm and charged all month.">
                  <Input
                    type="number" inputMode="numeric" min={0} max={1000} step={1} required
                    value={values.minInstances}
                    onChange={event => set('minInstances', event.target.value)}
                    aria-invalid={scaleConflict || undefined}
                    className={MONO_INPUT}
                  />
                </Field>
                <Field
                  label="Maximum instances"
                  hint={scaleConflict
                    ? <span className="text-destructive">Must be at least the minimum, {minInstances}.</span>
                    : 'From 1 to 1000.'}
                >
                  <Input
                    type="number" inputMode="numeric" min={Math.max(1, Number.isNaN(minInstances) ? 1 : minInstances)} max={1000} step={1} required
                    value={values.maxInstances}
                    onChange={event => set('maxInstances', event.target.value)}
                    aria-invalid={scaleConflict || undefined}
                    className={MONO_INPUT}
                  />
                </Field>
                <ServiceEnvFields rows={values.env} onChange={rows => set('env', rows)} disabled={submitting} />
                <ExternalDatabaseBindings
                  options={externalDatabaseOptions}
                  selected={values.externalDatabaseIds}
                  onChange={ids => set('externalDatabaseIds', ids)}
                  disabled={submitting}
                />
                {values.exposure === 'internal' ? (
                  <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" data-testid="invokers-internal">
                    Other services cannot call an Internal service: it accepts requests only from the project&apos;s network.
                    Choose Authenticated to let services of this environment call it.
                  </p>
                ) : (
                  <>
                    <BoundWorkloads
                      label="Services that may call it"
                      options={callerOptions}
                      selected={values.invokers}
                      onChange={names => set('invokers', names)}
                      hint={callersReason
                        ? <span data-testid="invokers-denied">{callersReason}</span>
                        : <>Each one may call this service: its service account gets the Cloud Run invoker role on this service only. It finds the address in <span className="font-mono">{serviceUrlEnvVarName(values.name || 'name')}</span> and sends a Google ID token for that address.</>}
                      empty="There are no other services in this environment yet."
                      disabled={submitting || callersReason !== null}
                    />
                    {addedCallers.length > 0 && (
                      <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" role="status" data-testid="invokers-traffic-warning">
                        {addedCallers.map(caller => (
                          <span key={caller} className="block">
                            Service <span className="font-mono">{caller}</span> gets the variable{' '}
                            <span className="font-mono">{serviceUrlEnvVarName(values.name || 'name')}</span>, so this change gives it a new
                            revision too. Once that revision is ready it gets the traffic, like a deploy of the same image; the preview
                            says when it stays where it is instead.
                          </span>
                        ))}
                      </p>
                    )}
                  </>
                )}
              </>
            )}

            {kind === 'job' && (
              <>
                <Field label="Command" optional hint="One element per line. Leave empty to use the image entrypoint." className="sm:col-span-2">
                  <Textarea
                    rows={3}
                    value={values.command}
                    onChange={event => set('command', event.target.value)}
                    placeholder={'node\ndist/migrate.js'}
                    spellCheck={false}
                    autoCapitalize="none"
                    className={cn(MONO_INPUT, 'min-h-[4.5rem] leading-relaxed')}
                  />
                </Field>
                <Field label="Arguments" optional hint="One argument per line." className="sm:col-span-2">
                  <Textarea
                    rows={3}
                    value={values.args}
                    onChange={event => set('args', event.target.value)}
                    spellCheck={false}
                    autoCapitalize="none"
                    className={cn(MONO_INPUT, 'min-h-[4.5rem] leading-relaxed')}
                  />
                </Field>
                <Field
                  label="Schedule"
                  optional
                  hint="Five-field cron in UTC, such as 0 2 * * * for every day at 02:00. Leave blank to run on demand only."
                  className="sm:col-span-2"
                >
                  <Input
                    value={values.schedule}
                    onChange={event => set('schedule', event.target.value)}
                    pattern={CRON_PATTERN_ATTRIBUTE}
                    title="Five cron fields separated by spaces, for example 0 2 * * *"
                    placeholder="0 2 * * *"
                    autoComplete="off"
                    spellCheck={false}
                    className={MONO_INPUT}
                  />
                </Field>
                {sizing}
                <JobRunSettingsFields values={values} set={setJobBucket} disabled={submitting} />
                <ExternalDatabaseBindings
                  options={externalDatabaseOptions}
                  selected={values.externalDatabaseIds}
                  onChange={ids => set('externalDatabaseIds', ids)}
                  disabled={submitting}
                />
                <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2">
                  The container image is not set here: deploy an image from the Job&apos;s Settings, or connect a Git source.
                </p>
              </>
            )}

            {kind === 'database' && (
              <>
                <Field label="PostgreSQL version" hint={minPostgresMajor !== undefined ? 'Major versions cannot be downgraded.' : undefined}>
                  <NativeSelect value={values.postgresVersion} onChange={event => set('postgresVersion', event.target.value)}>
                    {POSTGRES_VERSIONS.map(version => {
                      const major = postgresMajorVersion(version);
                      return (
                        <NativeSelectOption
                          key={version}
                          value={version}
                          disabled={minPostgresMajor !== undefined && major !== null && major < minPostgresMajor}
                        >
                          {postgresLabel(version)}
                        </NativeSelectOption>
                      );
                    })}
                  </NativeSelect>
                </Field>
                <Field label="Machine size">
                  <NativeSelect value={values.tierPreset} onChange={event => set('tierPreset', pick(event.target.value, databaseTiers, 'micro'))}>
                    {databaseTiers.map(tier => (
                      <NativeSelectOption key={tier} value={tier} disabled={tier === 'micro' && values.availabilityType === 'REGIONAL'}>{tier} · {TIER_DETAIL[tier]}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <Field
                  label="Storage (GB)"
                  hint={minStorageGb !== undefined ? `From ${minStorageGb} to 65536 GB. Cloud SQL storage cannot be reduced.` : 'From 10 to 65536 GB.'}
                >
                  <Input
                    type="number" inputMode="numeric" min={Math.max(10, minStorageGb ?? 10)} max={65536} step={1} required
                    value={values.storageGb}
                    onChange={event => set('storageGb', event.target.value)}
                    className={MONO_INPUT}
                  />
                </Field>
                <Field label="Networking" hint="Databases never get a public IP address.">
                  <Input value="Private" readOnly tabIndex={-1} className="cursor-default text-muted-foreground focus-visible:ring-0" />
                </Field>
                <DatabaseSettingsFields
                  values={values}
                  set={set}
                  region={target.defaultRegion}
                  protectedEnvironment={protectedEnvironment}
                />
              </>
            )}

            {kind === 'bucket' && (
              <>
                <Field label="Storage class" hint="Standard suits frequently read data. Nearline and Archive cost less to store and more to read." className="sm:col-span-2">
                  <NativeSelect value={values.storageClass} onChange={event => set('storageClass', pick(event.target.value, bucketStorageClasses, 'STANDARD'))}>
                    {bucketStorageClasses.map(storageClass => (
                      <NativeSelectOption key={storageClass} value={storageClass}>{storageClassLabel(storageClass)}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <BucketSettingsFields values={values} set={setJobBucket} disabled={submitting} />
              </>
            )}

            {isData && (
              <BoundWorkloads
                options={workloadOptions}
                selected={values.boundWorkloads}
                onChange={names => set('boundWorkloads', names)}
                hint={BINDING_HINT[kind]}
                disabled={submitting}
              />
            )}
          </div>

          <EditRiskConfirmations risks={risks} confirmed={confirmedRisks} onChange={setConfirmedRisks} disabled={submitting} />

          <CostEstimatePanel
            region={target.defaultRegion}
            resources={[{ resourceType: kind, spec: { ...storedSpec, ...buildSpec(kind, values) } }]}
            before={editing && resource.managed?.appliedSpec ? [{ resourceType: kind, spec: resource.managed.appliedSpec }] : undefined}
          />

          {kind === 'secret' && !editing && (
            <InlineAlert tone="info" title="The value is set afterwards">
              Soldeck creates the Secret empty. Once it is provisioned, use Set value on its row or its page to add the first value.
            </InlineAlert>
          )}
        </div>
      </div>

      <div className="grid gap-3.5 border-t border-border px-6 py-4">
        <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          {protectedEnvironment
            ? <ShieldCheck size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            : <Workflow size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
          <span>
            {protectedEnvironment
              ? <><span className="font-medium text-foreground">{environment.name}</span> is a Protected Environment. Soldeck prepares a preview of changes, then waits for your typed approval on the Activity tab before anything is applied.</>
              : environment.reviewChanges === true
                ? 'Soldeck prepares a preview of changes, then waits for you to apply it on the Activity tab. Nothing changes in Google Cloud before that.'
                : 'Soldeck prepares a preview of changes and applies it as soon as it is ready, unless it would undo something changed outside Soldeck: then it waits for you. Follow its progress on the Activity tab.'}
          </span>
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" disabled={submitting} onClick={closeForm}>Cancel</Button>
          <span title={locked ? lockReason ?? undefined : undefined} className={cn('inline-flex', locked && 'cursor-not-allowed')}>
            <Button type="submit" disabled={submitting || locked} aria-busy={submitting || undefined}>
              {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {submitting ? 'Preparing preview…' : editing ? 'Save changes' : `Create ${label}`}
            </Button>
          </span>
        </div>
      </div>
    </form>
  );
}

const PLACEHOLDER: Record<ResourceKind, string> = {
  service: 'web',
  job: 'migrate',
  database: 'app-db',
  secret: 'api-key',
  bucket: 'uploads',
};

/** Right-hand sheet that creates or edits one Managed Resource. Mounted once by the workspace shell. */
export function ResourceFormSheet() {
  const { form, closeForm } = useWorkspace();
  const shown = useLastPresent(form);
  const [submitting, setSubmitting] = useState(false);
  // A new `form` object means the sheet was opened again, so the form starts fresh.
  const [session, setSession] = useState({ form, id: 0 });
  if (form && form !== session.form) setSession({ form, id: session.id + 1 });

  return (
    <Sheet open={form !== null} onOpenChange={open => { if (!open && !submitting) closeForm(); }}>
      <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        {shown && (
          <ResourceForm key={session.id} state={shown} submitting={submitting} setSubmitting={setSubmitting} />
        )}
      </SheetContent>
    </Sheet>
  );
}
