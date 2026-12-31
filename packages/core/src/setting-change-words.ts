/**
 * How a change preview words a setting that changes: "Max instances: 1 → 2", "Memory: 512 MiB → 1 GiB".
 *
 * One table of plain names and units, shared by the real preview (apps/worker/src/plan-setting-changes.ts,
 * read from OpenTofu's saved plan) and the fake cloud's preview (fakes/managed-resources.ts, read from
 * the spec before and after), so both modes read alike. Rules that hold for every line:
 * - A value that is sensitive, or a setting whose values are never shown (an environment variable,
 *   a container command), reads "changed", never the value.
 * - A value OpenTofu only knows after applying reads "known after the change".
 * - A setting that is not in the table is never shown by its internal path: it is counted in one
 *   "and 2 other settings" line per resource.
 */

/** Indent of a setting line under its "~ Update Service web" line. Never starts with +, - or ~. */
export const SETTING_LINE_INDENT = '  ';
export const UNKNOWN_AFTER_CHANGE = 'known after the change';

type Format = (value: unknown) => string;

const isEmpty = (value: unknown) => value === undefined || value === null || value === '' ||
  (Array.isArray(value) && value.length === 0);

/** A value in plain words; long text is cut short, a block of settings is never printed. */
export function plainValue(value: unknown): string {
  if (isEmpty(value)) return 'not set';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (Array.isArray(value)) return value.every(item => ['string', 'number'].includes(typeof item)) ? cut(value.join(', ')) : 'set';
  if (typeof value === 'object') return 'set';
  return cut(String(value));
}

function cut(text: string): string {
  const flat = oneLine(text);
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

/**
 * Text on one line. A value set outside Soldeck can hold a line break ("x" + newline + "- Delete
 * Database prod"); in a preview it must never start a line of its own that reads as a plan line.
 */
export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ');
}

const number = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  return null;
};

const onOff: Format = value => value === true ? 'on' : value === false ? 'off' : plainValue(value);

/** "512Mi" → "512 MiB", "1Gi" → "1 GiB", "4G" → "4 GB". */
const memory: Format = value => {
  const match = typeof value === 'string' ? /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(value) : null;
  if (!match) return plainValue(value);
  const unit = match[2] ? `${match[2][0]}${match[2].length === 2 ? 'iB' : 'B'}` : 'bytes';
  return `${match[1]} ${unit}`;
};

/** "1" → "1 vCPU", "1000m" → "1 vCPU", "500m" → "0.5 vCPU". */
const cpu: Format = value => {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string') return plainValue(value);
  const milli = /^(\d+)m$/.exec(text);
  const count = milli ? Number(milli[1]) / 1000 : number(text);
  return count === null ? plainValue(value) : `${count} vCPU`;
};

/** 600 or "600s" → "10 minutes"; 45 → "45 seconds". */
const duration: Format = value => {
  const seconds = typeof value === 'string' && /^\d+(\.\d+)?s$/.test(value) ? Number(value.slice(0, -1)) : number(value);
  if (seconds === null) return plainValue(value);
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? '' : 's'}`;
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? '' : 's'}`;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
};

const unitOf = (unit: string): Format => value => {
  const count = number(value);
  return count === null ? plainValue(value) : `${count} ${unit}${count === 1 ? '' : 's'}`;
};
const gigabytes: Format = value => number(value) === null ? plainValue(value) : `${number(value)} GB`;
const growthLimit: Format = value => number(value) === 0 ? 'no limit' : gigabytes(value);

// Ingress says where requests may come from, not who may call: a Service open to all traffic can still
// require sign-in (that is publicAccess), so it is "reachable", never "public".
const INGRESS: Record<string, string> = {
  INGRESS_TRAFFIC_ALL: 'all traffic (reachable from the internet)',
  INGRESS_TRAFFIC_INTERNAL_ONLY: 'internal only',
  // A service that answers only on its domains: still reachable from the internet, through them.
  INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER: 'only through its domains (the load balancer)',
  public: 'all traffic (reachable from the internet)',
  private: 'internal only',
};
const ingress: Format = value => typeof value === 'string' && INGRESS[value] ? INGRESS[value] : plainValue(value);

const AVAILABILITY: Record<string, string> = { ZONAL: 'one zone', REGIONAL: 'two zones (high availability)' };
const availability: Format = value => typeof value === 'string' && AVAILABILITY[value] ? AVAILABILITY[value] : plainValue(value);

/** "POSTGRES_16" → "16". */
const postgres: Format = value => typeof value === 'string' && /^POSTGRES_\d+$/.test(value) ? value.slice('POSTGRES_'.length) : plainValue(value);
/** "MYSQL_8_4" → "8.4". */
const mysql: Format = value => typeof value === 'string' && /^MYSQL_\d+(?:_\d+)*$/.test(value)
  ? value.slice('MYSQL_'.length).replaceAll('_', '.') : plainValue(value);
const cpuIdle: Format = value => value === true ? 'only while handling requests' : value === false ? 'always' : plainValue(value);
const lastSegment: Format = value => typeof value === 'string' && value ? value.slice(value.lastIndexOf('/') + 1) : plainValue(value);
const presence: Format = value => value === true ? 'on' : value === false ? 'off' : plainValue(value);
const prefix: Format = value => number(value) === null ? plainValue(value) : `/${number(value)}`;
/** "604800s" → "7 days"; shorter or uneven durations as `duration` reads them. */
const keptFor: Format = value => {
  const seconds = typeof value === 'string' && /^\d+s$/.test(value) ? Number(value.slice(0, -1)) : number(value);
  if (seconds !== null && seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400} day${seconds === 86400 ? '' : 's'}`;
  return duration(value);
};
/** An empty time to live: the subscription is never deleted for being idle. */
const idleExpiry: Format = value => value === '' ? 'never' : keptFor(value);
const utcTime: Format = value => typeof value === 'string' && /^\d{2}:\d{2}$/.test(value) ? `${value} UTC` : plainValue(value);

export interface SettingWords {
  /** The plain name, as the line starts: "Max instances". */
  label: string;
  format?: Format;
  /** The values are never shown, only that the setting changes (a command can hold anything). */
  valuesHidden?: boolean;
}

/** Every setting a preview names, by a name both previews share. */
export const SETTING_WORDS = {
  // Services and Jobs
  minInstances: { label: 'Min instances' },
  maxInstances: { label: 'Max instances' },
  memory: { label: 'Memory', format: memory },
  cpu: { label: 'CPU', format: cpu },
  cpuAllocation: { label: 'CPU allocated', format: cpuIdle },
  startupCpuBoost: { label: 'Startup CPU boost', format: onOff },
  port: { label: 'Port' },
  maxConcurrency: { label: 'Max concurrent requests per instance' },
  requestTimeout: { label: 'Request timeout', format: duration },
  ingress: { label: 'Ingress', format: ingress },
  publicAccess: { label: 'Public access (anyone on the internet)', format: onOff },
  callers: { label: 'Services that may call it' },
  domains: { label: 'Domains on the load balancer' },
  dnsZone: { label: 'Cloud DNS zone for the domains' },
  runtimeAccount: { label: 'Runtime service account' },
  privateNetworkAccess: { label: 'Private network access', format: presence },
  cloudSqlConnections: { label: 'Cloud SQL connections' },
  externalDatabases: { label: 'External databases', valuesHidden: true },
  command: { label: 'Container command', valuesHidden: true },
  args: { label: 'Container arguments', valuesHidden: true },
  workingDir: { label: 'Working directory' },
  maxRetries: { label: 'Max retries' },
  taskTimeout: { label: 'Task timeout', format: duration },
  taskCount: { label: 'Tasks' },
  parallelism: { label: 'Tasks at a time' },
  executionEnvironment: { label: 'Execution environment' },
  sessionAffinity: { label: 'Session affinity', format: onOff },
  // Scheduler jobs
  schedule: { label: 'Schedule' },
  timeZone: { label: 'Time zone' },
  paused: { label: 'Paused', format: onOff },
  target: { label: 'Target' },
  httpMethod: { label: 'HTTP method' },
  attemptDeadline: { label: 'Attempt deadline', format: duration },
  retries: { label: 'Retry settings', valuesHidden: true },
  // Databases
  postgresVersion: { label: 'PostgreSQL version', format: postgres },
  mysqlVersion: { label: 'MySQL version', format: mysql },
  databaseTier: { label: 'Database tier' },
  edition: { label: 'Edition' },
  storage: { label: 'Storage', format: gigabytes },
  diskType: { label: 'Disk type' },
  diskAutoresize: { label: 'Automatic storage increase', format: onOff },
  diskAutoresizeLimit: { label: 'Storage increase limit', format: growthLimit },
  availability: { label: 'Availability', format: availability },
  preferredZone: { label: 'Preferred zone' },
  deletionProtection: { label: 'Deletion protection', format: onOff },
  backups: { label: 'Automatic backups', format: onOff },
  backupStartTime: { label: 'Backup start time', format: utcTime },
  backupsKept: { label: 'Backups kept' },
  pointInTimeRecovery: { label: 'Point-in-time recovery', format: onOff },
  logRetention: { label: 'Transaction log retention', format: unitOf('day') },
  publicIp: { label: 'Public IP address', format: onOff },
  sslMode: { label: 'SSL mode' },
  privateNetwork: { label: 'Private network', format: lastSegment },
  authorizedNetworks: { label: 'Authorized networks', valuesHidden: true },
  maintenanceWindow: { label: 'Maintenance window', valuesHidden: true },
  queryInsights: { label: 'Query Insights', valuesHidden: true },
  primaryInstance: { label: 'Primary database' },
  readReplicas: { label: 'Read replicas' },
  // Buckets
  location: { label: 'Location' },
  storageClass: { label: 'Storage class' },
  versioning: { label: 'Object versioning', format: onOff },
  publicAccessPrevention: { label: 'Public access prevention' },
  uniformAccess: { label: 'Uniform bucket-level access', format: onOff },
  lifecycleRules: { label: 'Lifecycle rules' },
  softDelete: { label: 'Soft delete policy', valuesHidden: true },
  retentionPolicy: { label: 'Retention policy', valuesHidden: true },
  cors: { label: 'CORS rules', valuesHidden: true },
  website: { label: 'Website settings', valuesHidden: true },
  usedBy: { label: 'Used by' },
  // Secrets (metadata only: a secret's value is never in a plan or a preview)
  replication: { label: 'Replication', valuesHidden: true },
  rotation: { label: 'Rotation', valuesHidden: true },
  expireTime: { label: 'Expiry time' },
  ttl: { label: 'Time to live', format: duration },
  secretValue: { label: 'Value', valuesHidden: true },
  // Networks, ranges, service accounts, grants
  region: { label: 'Region' },
  name: { label: 'Name' },
  description: { label: 'Description' },
  displayName: { label: 'Display name' },
  disabled: { label: 'Disabled', format: onOff },
  ipRange: { label: 'IP range' },
  privateGoogleAccess: { label: 'Private Google access', format: onOff },
  autoSubnets: { label: 'Automatic subnets', format: onOff },
  routingMode: { label: 'Routing mode' },
  rangeSize: { label: 'Range size', format: prefix },
  addressPurpose: { label: 'Purpose' },
  addressType: { label: 'Address type' },
  address: { label: 'Address' },
  network: { label: 'Network', format: lastSegment },
  reservedRanges: { label: 'Reserved ranges' },
  // The private DNS zone for run.app (calls to Internal services)
  zoneVisibility: { label: 'Zone visibility' },
  zoneNetworks: { label: 'Networks that use the zone', valuesHidden: true },
  role: { label: 'Role' },
  member: { label: 'Member' },
  // Topics and their subscriptions
  topic: { label: 'Topic', format: lastSegment },
  topicRetention: { label: 'Messages kept by the topic', format: keptFor },
  encryptionKey: { label: 'Encryption key', valuesHidden: true },
  schema: { label: 'Schema', valuesHidden: true },
  storagePolicy: { label: 'Message storage regions', valuesHidden: true },
  ingestion: { label: 'Import from another source', valuesHidden: true },
  messageTransforms: { label: 'Message transforms', valuesHidden: true },
  ackDeadline: { label: 'Time to acknowledge a message', format: duration },
  messageRetention: { label: 'Messages kept', format: keptFor },
  retainAcked: { label: 'Keep acknowledged messages', format: onOff },
  idleExpiry: { label: 'Deleted when unused for', format: idleExpiry },
  retryMinimumBackoff: { label: 'First retry after', format: duration },
  retryMaximumBackoff: { label: 'Longest wait between retries', format: duration },
  pushEndpoint: { label: 'Sends each message to' },
  pushAccount: { label: 'Signs in to the service as' },
  pushAudience: { label: 'Sign-in audience' },
  pushOptions: { label: 'Push request options', valuesHidden: true },
  deadLetter: { label: 'Dead-letter topic', valuesHidden: true },
  messageFilter: { label: 'Message filter', valuesHidden: true },
  messageOrdering: { label: 'Message ordering', format: onOff },
  exactlyOnce: { label: 'Exactly-once delivery', format: onOff },
  exportTarget: { label: 'Export to BigQuery or Cloud Storage', valuesHidden: true },
  publishers: { label: 'May publish' },
  pushTargets: { label: 'Gets each message' },
  pullers: { label: 'Fetches messages' },
  // Alerts: the policy, its uptime check and the email channels (infra/opentofu/serverless-core/monitoring.tf)
  alertTitle: { label: 'Name in Google Cloud' },
  alertEnabled: { label: 'Turned on', format: onOff },
  alertWatches: { label: 'What it watches', valuesHidden: true },
  alertText: { label: 'Text of the alert', valuesHidden: true },
  alertEmails: { label: 'Email addresses it sends to', valuesHidden: true },
  alertAutoClose: { label: 'Closes by itself after', format: duration },
  alertSeverity: { label: 'Severity' },
  alertCombiner: { label: 'How its conditions combine' },
  alertTarget: { label: 'Watches' },
  alertThreshold: { label: 'Threshold' },
  uptimePath: { label: 'Checked path' },
  uptimeTarget: { label: 'What the check opens', valuesHidden: true },
  uptimeEvery: { label: 'Checked every', format: duration },
  uptimeTimeout: { label: 'Waits for an answer', format: duration },
  uptimeRegions: { label: 'Checked from' },
  uptimeRequest: { label: 'How the check asks', valuesHidden: true },
  emailAddress: { label: 'Email address' },
  // Firewall rules of a service's domains (infra/opentofu/serverless-core/firewall.tf), in the words of
  // `firewallWords`, never cut short: two sets of rules that differ must never read the same.
  firewallRules: { label: 'Firewall rules', format: value => typeof value === 'string' && value ? oneLine(value) : plainValue(value) },
  firewallAttached: { label: 'Firewall rules attached', format: onOff },
  // Caching on a service's domains (`cdnSummary`, service-cdn.ts), on its load balancer backend.
  cdn: { label: 'Caching on its domains', format: value => typeof value === 'string' && value ? oneLine(value) : 'off' },
} satisfies Record<string, SettingWords>;

export type SettingName = keyof typeof SETTING_WORDS;

/**
 * A database's version is one attribute for both engines (`database_version`); its line names the
 * engine the value belongs to, so a MySQL database reads "MySQL version: 8.0 → 8.4".
 */
function engineSetting(setting: SettingName, ...values: unknown[]): SettingName {
  return setting === 'postgresVersion' && values.some(value => typeof value === 'string' && value.startsWith('MYSQL_'))
    ? 'mysqlVersion' : setting;
}

/** How one setting's value reads, in the setting's own units. */
export function settingValue(setting: SettingName, value: unknown): string {
  const words: SettingWords = SETTING_WORDS[setting];
  return (words.format ?? plainValue)(value);
}

export interface SettingLineOptions {
  /** The value after the change is only known once it is applied. */
  unknownAfter?: boolean;
  /** Either value is sensitive: neither is shown. */
  sensitive?: boolean;
  /** A label in place of the table's, for a setting with its own key ("Database flag max_connections"). */
  label?: string;
}

/** "  Max instances: 1 → 2". Empty when the two values read the same. */
export function settingChangeLine(named: SettingName, before: unknown, after: unknown, options: SettingLineOptions = {}): string {
  const setting = engineSetting(named, before, after);
  const words: SettingWords = SETTING_WORDS[setting];
  const label = options.label ?? words.label;
  if (options.sensitive || words.valuesHidden) return `${SETTING_LINE_INDENT}${label}: changed`;
  const was = settingValue(setting, before);
  if (options.unknownAfter) return `${SETTING_LINE_INDENT}${label}: ${was} → ${UNKNOWN_AFTER_CHANGE}`;
  const now = settingValue(setting, after);
  if (was === now) return was === 'set' ? `${SETTING_LINE_INDENT}${label}: changed` : '';
  return `${SETTING_LINE_INDENT}${label}: ${was} → ${now}`;
}

/** A database flag by its own name: "  Database flag max_connections: 100 → 200". Flag values are settings, not secrets. */
export function databaseFlagLine(flag: string, before: string | undefined, after: string | undefined): string {
  if ((before ?? null) === (after ?? null)) return '';
  return `${SETTING_LINE_INDENT}Database flag ${flag}: ${plainValue(before)} → ${plainValue(after)}`;
}

/** A label by its key: "  Label team: web → shop". Labels are names, never secrets. */
export function labelLine(key: string, before: string | undefined, after: string | undefined): string {
  if ((before ?? null) === (after ?? null)) return '';
  return `${SETTING_LINE_INDENT}Label ${key}: ${plainValue(before)} → ${plainValue(after)}`;
}

/** Environment variables by name only, never by value: "  Environment variables: adds A; changes B; removes C". */
export function envChangeLine(adds: readonly string[], changes: readonly string[], removes: readonly string[]): string {
  const parts = [
    adds.length ? `adds ${adds.join(', ')}` : '',
    changes.length ? `changes ${changes.join(', ')}` : '',
    removes.length ? `removes ${removes.join(', ')}` : '',
  ].filter(Boolean);
  return parts.length ? `${SETTING_LINE_INDENT}Environment variables: ${parts.join('; ')}` : '';
}

/** One lifecycle rule in plain words; a rule of another kind (set outside Soldeck) reads generically. */
export function lifecycleRuleWords(rule: { deleteAfterDays?: number; noncurrentVersionsToKeep?: number; other?: string }): string {
  if (rule.deleteAfterDays !== undefined) return `delete files older than ${unitOf('day')(rule.deleteAfterDays)}`;
  if (rule.noncurrentVersionsToKeep !== undefined) {
    return `keep ${rule.noncurrentVersionsToKeep} older version${rule.noncurrentVersionsToKeep === 1 ? '' : 's'} of each file`;
  }
  return rule.other ?? 'a rule set outside Soldeck';
}

/** "  Lifecycle rule added: delete files older than 30 days". */
export function lifecycleRuleLines(added: readonly string[], removed: readonly string[]): string[] {
  return [
    ...removed.map(rule => `${SETTING_LINE_INDENT}Lifecycle rule removed: ${rule}`),
    ...added.map(rule => `${SETTING_LINE_INDENT}Lifecycle rule added: ${rule}`),
  ];
}

/** The settings a preview does not name, counted: "  and 2 other settings", or "  2 settings change" ("  1 setting changes") when none is named. */
export function otherSettingsLine(count: number, anyNamed: boolean): string {
  if (count <= 0) return '';
  const noun = count === 1 ? 'setting' : 'settings';
  return anyNamed ? `${SETTING_LINE_INDENT}and ${count} other ${noun}` : `${SETTING_LINE_INDENT}${count} ${noun} ${count === 1 ? 'changes' : 'change'}`;
}

/** The main settings of something being created, on one line: "  Memory 512 MiB, CPU 1 vCPU, Max instances 2". */
export function createSummaryLine(settings: readonly (readonly [SettingName, unknown, { unknown?: boolean }?])[]): string {
  const parts = settings.flatMap(([named, value, options]) => {
    const setting = engineSetting(named, value);
    const words: SettingWords = SETTING_WORDS[setting];
    if (words.valuesHidden) return [];
    if (options?.unknown) return [`${words.label}: ${UNKNOWN_AFTER_CHANGE}`];
    if (isEmpty(value)) return [];
    return [`${words.label}: ${settingValue(setting, value)}`];
  });
  return parts.length ? `${SETTING_LINE_INDENT}${parts.join(', ')}` : '';
}
