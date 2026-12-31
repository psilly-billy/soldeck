/**
 * The fake cloud's change preview, in the same words as the real one: "+ Create Service web",
 * "~ Update Service web" with "  Max instances: 1 → 2" under it, "- Delete Service web". Read from the
 * spec before and after (the real preview reads OpenTofu's saved plan, apps/worker/src/plan-setting-changes.ts);
 * both take the names and units from ../setting-change-words.ts. No spec is ever printed whole, and
 * variable values never appear.
 */
import { DATABASE_MACHINES } from '../cost-estimate';
import type { PlannedResource, WorkloadEnvVar } from '../managed-resources';
import { secretVariableName } from '../managed-extras';
import { DEFAULT_SCHEDULE_TIME_ZONE } from '../schedule-time-zones';
import { databaseEngine, iamAuthenticationFlag } from '../database-engines';
import {
  createSummaryLine, databaseFlagLine, envChangeLine, labelLine, lifecycleRuleLines, lifecycleRuleWords, otherSettingsLine,
  settingChangeLine, settingValue, SETTING_LINE_INDENT, SETTING_WORDS, type SettingName,
} from '../setting-change-words';

type Spec = Record<string, unknown>;
type Kind = PlannedResource['resourceType'];

const KIND_LABELS: Record<Kind, string> = { service: 'Service', job: 'Job', database: 'Database', secret: 'Secret', bucket: 'Bucket', topic: 'Topic', alert: 'Alert' };

const tier = (preset: unknown) => typeof preset === 'string' && preset in DATABASE_MACHINES
  ? DATABASE_MACHINES[preset as keyof typeof DATABASE_MACHINES].machineType : preset;
const replicaNames = (replicas: unknown) => Array.isArray(replicas) ? replicas.map(replica => (replica as { name?: unknown }).name) : replicas;
const sorted = (list: unknown) => Array.isArray(list) ? [...list].sort() : list;

/** Spec field to the setting it is, with how the spec value reads as the real one (a preset as its machine type). */
const FIELDS: Record<Kind, Record<string, SettingName | readonly [SettingName, (value: unknown) => unknown]>> = {
  service: {
    port: 'port', cpuPreset: 'cpu', memoryPreset: 'memory', maxConcurrency: 'maxConcurrency', requestTimeoutSeconds: 'requestTimeout',
    minInstances: 'minInstances', maxInstances: 'maxInstances', ingress: 'ingress', allowUnauthenticated: 'publicAccess',
    invokers: ['callers', sorted], externalDatabaseIds: 'externalDatabases',
    // As Cloud Run's `cpu_idle`: true while CPU is allocated only while handling requests.
    cpuAlwaysAllocated: ['cpuAllocation', value => value !== true],
    domains: ['domains', sorted], dnsZone: 'dnsZone',
  },
  job: {
    command: 'command', args: 'args', cpuPreset: 'cpu', memoryPreset: 'memory', maxRetries: 'maxRetries',
    taskTimeoutSeconds: 'taskTimeout', schedule: 'schedule', externalDatabaseIds: 'externalDatabases',
    // A Job without a time zone runs its schedule in Etc/UTC, as the real Scheduler job does.
    timeZone: ['timeZone', value => value ?? DEFAULT_SCHEDULE_TIME_ZONE],
  },
  database: {
    // Both are the one `database_version` of the real preview, whose words name the engine by the value.
    postgresVersion: 'postgresVersion', mysqlVersion: 'postgresVersion', tierPreset: ['databaseTier', tier], storageGb: 'storage', availabilityType: 'availability',
    preferredZone: 'preferredZone', backupEnabled: 'backups', backupStartTime: 'backupStartTime', backupRetentionCount: 'backupsKept',
    backupRetention: 'backupsKept', pointInTimeRecovery: 'pointInTimeRecovery', diskAutoresize: 'diskAutoresize',
    diskAutoresizeLimitGb: 'diskAutoresizeLimit', deletionProtection: 'deletionProtection', readReplicas: ['readReplicas', replicaNames],
    boundWorkloads: ['usedBy', sorted],
  },
  bucket: {
    storageClass: 'storageClass', versioning: 'versioning', boundWorkloads: ['usedBy', sorted],
    publicAccessPrevention: ['publicAccessPrevention', value => value ?? 'enforced'],
  },
  secret: { boundWorkloads: ['usedBy', sorted], hasValue: 'secretValue', version: 'secretValue' },
  // Who publishes, gets and fetches messages are grants and subscriptions of their own in the preview
  // (managed-resources.ts), never settings of the topic.
  topic: {},
  // What an alert watches is its policy's conditions, whose values the real preview hides; its addresses
  // are channels of their own there, and the policy's list of them changes.
  alert: { target: 'alertWatches', condition: 'alertWatches', threshold: 'alertWatches', emails: 'alertEmails', path: 'uptimePath' },
};

/**
 * Fields that are not settings (the name is on the plan line; the compute driver has one value). A
 * Service's firewall is a policy of its own in the preview (managed-resources.ts), and its caching a
 * setting of its load balancer backend there, never a Service setting.
 */
const NOT_SETTINGS = new Set(['name', 'computeDriver', 'privateNetworking', 'firewall', 'cdn']);

/** The database flags a spec sets, by flag name, as the OpenTofu module writes them. */
function databaseFlags(spec: Spec): Map<string, string> {
  const flags = new Map(Object.entries((spec.databaseFlags ?? {}) as Record<string, string>));
  if (spec.iamAuthEnabled === true) flags.set(iamAuthenticationFlag(databaseEngine(spec)), 'on');
  if (typeof spec.maxConnections === 'number') flags.set('max_connections', String(spec.maxConnections));
  if (typeof spec.logMinDurationMs === 'number') flags.set('log_min_duration_statement', String(spec.logMinDurationMs));
  if (typeof spec.pgStatStatements === 'boolean') flags.set('pg_stat_statements.track', spec.pgStatStatements ? 'top' : 'none');
  return flags;
}
const FLAG_FIELDS = new Set(['databaseFlags', 'iamAuthEnabled', 'maxConnections', 'logMinDurationMs', 'pgStatStatements']);

function lifecycleRules(spec: Spec): string[] {
  const lifecycle = (spec.lifecycle ?? {}) as { deleteAfterDays?: number; noncurrentVersionsToKeep?: number };
  return [
    ...lifecycle.deleteAfterDays !== undefined ? [lifecycleRuleWords({ deleteAfterDays: lifecycle.deleteAfterDays })] : [],
    ...lifecycle.noncurrentVersionsToKeep !== undefined ? [lifecycleRuleWords({ noncurrentVersionsToKeep: lifecycle.noncurrentVersionsToKeep })] : [],
  ];
}

/**
 * "  Variable name on web: DB_PASSWORD → DB_PASS", for each workload bound before and after whose
 * variable name changes. A workload bound or unbound is on the "Used by" line instead.
 */
function secretVariableLines(before: Spec, after: Spec): string[] {
  const name = String(after.name ?? before.name ?? '');
  const bound = (spec: Spec) => Array.isArray(spec.boundWorkloads) ? spec.boundWorkloads as string[] : [];
  return bound(after).filter(workload => bound(before).includes(workload)).sort().flatMap(workload => {
    const was = secretVariableName({ name, variables: before.variables }, workload);
    const now = secretVariableName({ name, variables: after.variables }, workload);
    return was === now ? [] : [`${SETTING_LINE_INDENT}Variable name on ${workload}: ${was} → ${now}`];
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * A Service spec as the real plan sees its reach: answering only on its domains is Cloud Run's
 * ingress for internal and load balancer traffic, so it reads as an ingress line, as in the real
 * preview, and never as a setting of its own.
 */
function asPlanned(kind: Kind, spec: Spec): Spec {
  if (kind !== 'service') return spec;
  const { domainsOnly, ...rest } = spec;
  const onlyDomains = domainsOnly === true && spec.ingress === 'public' && Array.isArray(spec.domains) && spec.domains.length > 0;
  return onlyDomains ? { ...rest, ingress: 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' } : rest;
}

/** Settings that apply only while another is on; once it is off they read "not used" (as in the real preview). */
const DEPENDS_ON: Partial<Record<string, string>> = { diskAutoresizeLimitGb: 'diskAutoresize', backupStartTime: 'backupEnabled' };

function dependentLine(field: string, setting: SettingName, before: Spec, after: Spec, line: string): string {
  const on = DEPENDS_ON[field];
  if (!on || after[on] !== false) return line;
  if (before[on] === false) return '';
  return `${SETTING_LINE_INDENT}${SETTING_WORDS[setting].label}: ${settingValue(setting, before[field])} → not used`;
}

/**
 * The setting lines of an update, from the spec Soldeck last applied and the spec now. Empty when
 * nothing the real plan would change differs (a list Soldeck keeps in any order, such as the services
 * that may call this one, only reordered): the fake then lists no update, as a real plan would not.
 */
export function fakeSettingLines(kind: Kind, specBefore: Spec, specAfter: Spec): string[] {
  const before = asPlanned(kind, specBefore);
  const after = asPlanned(kind, specAfter);
  const lines: string[] = [];
  let other = 0;
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (NOT_SETTINGS.has(field) || same(before[field], after[field])) continue;
    if (field === 'env' || FLAG_FIELDS.has(field) || field === 'labels' || field === 'lifecycle' || field === 'variables') continue;
    if (kind === 'topic' && (field === 'publishers' || field === 'push' || field === 'pullers')) continue;
    // A schedule added or removed creates or deletes the Scheduler job, time zone and all: no line of its own.
    if (field === 'timeZone' && (before.schedule === undefined || after.schedule === undefined)) continue;
    const mapped = FIELDS[kind][field];
    if (!mapped) { other += 1; continue; }
    const [setting, read] = typeof mapped === 'string' ? [mapped, (value: unknown) => value] as const : mapped;
    const line = dependentLine(field, setting, before, after, settingChangeLine(setting, read(before[field]), read(after[field])));
    if (line && !lines.includes(line)) lines.push(line);
    // Read replicas are named by name: a change to a replica's own settings is counted, never dropped.
    else if (!line && field === 'readReplicas') other += 1;
  }
  if (!same(before.env, after.env)) {
    const values = (list: unknown) => new Map((Array.isArray(list) ? list as WorkloadEnvVar[] : []).map(item => [item.name, item.value]));
    const was = values(before.env);
    const now = values(after.env);
    const line = envChangeLine(
      [...now.keys()].filter(name => !was.has(name)),
      [...now.keys()].filter(name => was.has(name) && was.get(name) !== now.get(name)),
      [...was.keys()].filter(name => !now.has(name)),
    );
    // The same variables in another order (the order is what Cloud Run reads them in).
    lines.push(line || `${SETTING_LINE_INDENT}Environment variables: order changed`);
  }
  if (kind === 'database') {
    const was = databaseFlags(before);
    const now = databaseFlags(after);
    for (const flag of new Set([...was.keys(), ...now.keys()])) lines.push(databaseFlagLine(flag, was.get(flag), now.get(flag)));
  }
  if (kind === 'secret') lines.push(...secretVariableLines(before, after));
  if (kind === 'bucket') {
    const was = (before.labels ?? {}) as Record<string, string>;
    const now = (after.labels ?? {}) as Record<string, string>;
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) lines.push(labelLine(key, was[key], now[key]));
    const rulesBefore = lifecycleRules(before);
    const rulesAfter = lifecycleRules(after);
    lines.push(...lifecycleRuleLines(rulesAfter.filter(rule => !rulesBefore.includes(rule)), rulesBefore.filter(rule => !rulesAfter.includes(rule))));
  }
  const named = lines.filter(Boolean);
  return [...named, otherSettingsLine(other, named.length > 0)].filter(Boolean);
}

const CREATE_SUMMARY: Record<Kind, string[]> = {
  service: ['memoryPreset', 'cpuPreset', 'cpuAlwaysAllocated', 'minInstances', 'maxInstances', 'port', 'ingress'],
  job: ['memoryPreset', 'cpuPreset', 'maxRetries', 'taskTimeoutSeconds'],
  database: ['postgresVersion', 'mysqlVersion', 'tierPreset', 'storageGb', 'availabilityType', 'backupEnabled', 'pointInTimeRecovery', 'deletionProtection'],
  bucket: ['storageClass', 'versioning', 'publicAccessPrevention'],
  secret: [],
  topic: [],
  alert: [],
};

/** The main settings of a resource being created, on one line. */
export function fakeCreateLines(kind: Kind, specAsSaved: Spec): string[] {
  const spec = asPlanned(kind, specAsSaved);
  const line = createSummaryLine(CREATE_SUMMARY[kind].flatMap(field => {
    const mapped = FIELDS[kind][field];
    if (!mapped) return [];
    const [setting, read] = typeof mapped === 'string' ? [mapped, (value: unknown) => value] as const : mapped;
    // Named only when CPU is always allocated, as in the real preview.
    if (field === 'cpuAlwaysAllocated' && spec[field] !== true) return [];
    return [[setting, read(spec[field])] as const];
  }));
  return line ? [line] : [];
}

/** "Service", "Database": the label the real preview gives the kind. */
export function fakeKindLabel(kind: Kind): string {
  return KIND_LABELS[kind];
}
