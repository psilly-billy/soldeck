/**
 * The settings a change preview lists under each resource the plan creates, updates or replaces:
 * "Max instances: 1 → 2", read from OpenTofu's saved plan (`before` and `after` of each resource change).
 *
 * The plain names and units come from one table shared with the fake cloud's preview
 * (packages/core/src/setting-change-words.ts). Here each OpenTofu attribute path of each resource kind
 * Soldeck manages is tied to a name in that table (FIELDS). What is never listed, and why:
 * - Output-only fields Google Cloud fills in (etag, times, URLs, conditions) and what OpenTofu keeps
 *   for itself (effective labels, timeouts) are not settings (NOISE).
 * - What Soldeck itself writes outside OpenTofu (a container image, Service traffic, a database's
 *   start and stop) and what the module ignores (IGNORED): the plan never changes them.
 * - A setting also changed outside Soldeck since the last apply (`resource_drift`): the outside-change
 *   sentences name it, with both values (outside-changes.ts, service-env.ts), so it is not listed twice.
 * - A Service's environment variables: the Service sentence names them (service-env.ts).
 * Any other attribute that changes is counted in one "and 2 other settings" line, never dropped and
 * never shown by its internal path. A sensitive value (`before_sensitive`/`after_sensitive`) is never
 * shown; a value OpenTofu only knows after applying (`after_unknown`) reads "known after the change".
 */
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import {
  createSummaryLine, databaseFlagLine, envChangeLine, labelLine, lifecycleRuleLines, lifecycleRuleWords, otherSettingsLine,
  oneLine, settingChangeLine, settingValue, SETTING_LINE_INDENT, SETTING_WORDS, type SettingName, type SettingWords,
} from '../../../packages/core/src/setting-change-words';
import { topicVariableWords } from '../../../packages/core/src/topics';
import { firewallFromPolicyRules, firewallWords } from '../../../packages/core/src/service-firewall';
import { cdnWordsFromBackend } from '../../../packages/core/src/service-cdn';

type Value = unknown;
type Block = Record<string, Value>;

/** One entry of `resource_changes` in `tofu show -json` of a saved plan. */
export type PlanResourceChange = NonNullable<TofuPlanView['resource_changes']>[number] & {
  index?: unknown;
  name?: string;
  action_reason?: string;
  change: { before_sensitive?: Value; after_sensitive?: Value; replace_paths?: Value[][] };
};
type DriftView = { resource_drift?: PlanResourceChange[] };

/**
 * A setting, with how its value is read from the plan when the attribute itself is not the value.
 * Such a reader narrows the attribute (a workload's volumes are read as their Cloud SQL connections):
 * a change to the rest of it is counted in "and N other settings", never dropped. `rest` is the part
 * the reader does not read, when the two can both change at once.
 */
type Field = SettingName | readonly [SettingName, (value: Value) => Value, ((value: Value) => Value)?];

const isObject = (value: Value): value is Block => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isEmpty = (value: Value) => value === undefined || value === null || value === '' ||
  (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);
const canonical = (value: Value): string => JSON.stringify(value, (_key, item) =>
  isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
/**
 * Equal, with lists compared as sets (OpenTofu writes sets such as flags or ranges as lists in any
 * order), unless `ordered`: a list whose order matters (a container's command or arguments) is
 * compared item by item.
 */
function same(a: Value, b: Value, ordered = false): boolean {
  if (isEmpty(a) && isEmpty(b)) return true;
  if (Array.isArray(a) && Array.isArray(b) && !ordered) {
    return a.length === b.length && a.map(canonical).sort().join('\n') === b.map(canonical).sort().join('\n');
  }
  return canonical(a) === canonical(b);
}
/** A nested block is a list of one object in plan JSON; it is read as the object. An empty block list is nothing. */
function unwrap(value: Value): Value {
  if (Array.isArray(value) && value.length === 0) return null;
  if (Array.isArray(value) && value.length === 1 && isObject(value[0])) return value[0];
  return value;
}
const within = (path: string, parent: string) => path === parent || path.startsWith(parent + '.');
/** The value at a dotted path, through blocks (the first block of a list: a workload's own container). */
function pick(root: Value, path: string): Value {
  let current = root;
  for (const key of path.split('.')) {
    if (Array.isArray(current)) current = current[0];
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}
/** The part of a sensitivity or unknown mask at a dotted path; `true` when a block around it is marked whole. */
function maskAt(mask: Value, path: string): Value {
  let current = mask;
  for (const key of path.split('.')) {
    if (current === true) return true;
    if (Array.isArray(current)) current = current[0];
    if (current === true) return true;
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}
/** True when the mask marks the value, or anything in it, sensitive. */
function marked(mask: Value): boolean {
  if (mask === true) return true;
  if (Array.isArray(mask)) return mask.some(marked);
  if (isObject(mask)) return Object.values(mask).some(marked);
  return false;
}

const presence = (value: Value) => !isEmpty(unwrap(value));
const listOf = (value: Value): Value[] => Array.isArray(value) ? value : isEmpty(value) ? [] : [value];
/** Cloud SQL connections of a workload, by instance name (`project:region:instance` → `instance`). */
const sqlInstances = (volumes: Value) => listOf(volumes).flatMap(volume =>
  listOf(isObject(volume) ? volume.cloud_sql_instance : null).flatMap(sql => listOf(isObject(sql) ? sql.instances : null)))
  .map(name => String(name).slice(String(name).lastIndexOf(':') + 1)).sort();
/** A Scheduler job's target: the Job it runs. */
const schedulerTarget = (uri: Value) => {
  const job = typeof uri === 'string' ? /\/jobs\/([^/:]+)(?::run)?$/.exec(uri) : null;
  return job ? `run Job ${job[1]}` : uri;
};
const serviceAccountName = (email: Value) => typeof email === 'string' && email.includes('@') ? email.slice(0, email.indexOf('@')) : email;
const names = (value: Value) => listOf(value).map(item => String(item).slice(String(item).lastIndexOf('/') + 1));
/** A workload's volumes other than its Cloud SQL connections. */
const otherVolumes = (volumes: Value) => listOf(volumes).filter(volume =>
  !(isObject(volume) && listOf(volume.cloud_sql_instance).length > 0));
/** A Cloud Armor policy's rules as the form words them; rules the module does not make read as set. */
const firewallRules = (rules: Value) => {
  const firewall = firewallFromPolicyRules(rules);
  return firewall ? firewallWords(firewall) : isEmpty(rules) ? null : 'set outside Soldeck';
};

const workload = (prefix: string): Record<string, Field> => ({
  [`${prefix}.containers.resources.limits.memory`]: 'memory',
  [`${prefix}.containers.resources.limits.cpu`]: 'cpu',
  [`${prefix}.containers.resources.cpu_idle`]: 'cpuAllocation',
  [`${prefix}.containers.resources.startup_cpu_boost`]: 'startupCpuBoost',
  [`${prefix}.containers.command`]: 'command',
  [`${prefix}.containers.args`]: 'args',
  [`${prefix}.containers.working_dir`]: 'workingDir',
  [`${prefix}.service_account`]: ['runtimeAccount', serviceAccountName],
  [`${prefix}.vpc_access`]: ['privateNetworkAccess', presence],
  [`${prefix}.volumes`]: ['cloudSqlConnections', sqlInstances, otherVolumes],
  [`${prefix}.execution_environment`]: 'executionEnvironment',
});

/** OpenTofu attribute path (blocks and list indexes left out) to the setting it is, per resource kind. */
export const FIELDS: Record<string, Record<string, Field>> = {
  google_cloud_run_v2_service: {
    ...workload('template'),
    'template.scaling.min_instance_count': 'minInstances',
    'template.scaling.max_instance_count': 'maxInstances',
    'template.containers.ports.container_port': 'port',
    'template.max_instance_request_concurrency': 'maxConcurrency',
    'template.timeout': 'requestTimeout',
    'template.session_affinity': 'sessionAffinity',
    ingress: 'ingress',
    name: 'name',
    location: 'region',
  },
  google_cloud_run_v2_job: {
    ...workload('template.template'),
    'template.template.max_retries': 'maxRetries',
    'template.template.timeout': 'taskTimeout',
    'template.task_count': 'taskCount',
    'template.parallelism': 'parallelism',
    name: 'name',
    location: 'region',
  },
  google_sql_database_instance: {
    name: 'name',
    region: 'region',
    database_version: 'postgresVersion',
    master_instance_name: 'primaryInstance',
    deletion_protection: 'deletionProtection',
    'settings.deletion_protection_enabled': 'deletionProtection',
    'settings.tier': 'databaseTier',
    'settings.edition': 'edition',
    'settings.disk_size': 'storage',
    'settings.disk_type': 'diskType',
    'settings.disk_autoresize': 'diskAutoresize',
    'settings.disk_autoresize_limit': 'diskAutoresizeLimit',
    'settings.availability_type': 'availability',
    'settings.location_preference.zone': 'preferredZone',
    'settings.backup_configuration.enabled': 'backups',
    'settings.backup_configuration.start_time': 'backupStartTime',
    'settings.backup_configuration.point_in_time_recovery_enabled': 'pointInTimeRecovery',
    // MySQL's point-in-time recovery is its binary log (the module sets one or the other by engine).
    'settings.backup_configuration.binary_log_enabled': 'pointInTimeRecovery',
    'settings.backup_configuration.transaction_log_retention_days': 'logRetention',
    'settings.backup_configuration.backup_retention_settings.retained_backups': 'backupsKept',
    'settings.ip_configuration.ipv4_enabled': 'publicIp',
    'settings.ip_configuration.ssl_mode': 'sslMode',
    'settings.ip_configuration.private_network': 'privateNetwork',
    'settings.ip_configuration.authorized_networks': 'authorizedNetworks',
    'settings.maintenance_window': 'maintenanceWindow',
    'settings.insights_config': 'queryInsights',
  },
  google_storage_bucket: {
    name: 'name',
    location: 'location',
    storage_class: 'storageClass',
    'versioning.enabled': 'versioning',
    public_access_prevention: 'publicAccessPrevention',
    uniform_bucket_level_access: 'uniformAccess',
    soft_delete_policy: 'softDelete',
    retention_policy: 'retentionPolicy',
    cors: 'cors',
    website: 'website',
  },
  google_secret_manager_secret: {
    secret_id: 'name',
    replication: 'replication',
    rotation: 'rotation',
    expire_time: 'expireTime',
    ttl: 'ttl',
  },
  google_cloud_scheduler_job: {
    name: 'name',
    region: 'region',
    schedule: 'schedule',
    time_zone: 'timeZone',
    paused: 'paused',
    attempt_deadline: 'attemptDeadline',
    retry_config: 'retries',
    description: 'description',
    'http_target.uri': ['target', schedulerTarget],
    'http_target.http_method': 'httpMethod',
    'http_target.oauth_token.service_account_email': ['runtimeAccount', serviceAccountName],
  },
  google_compute_network: {
    name: 'name', description: 'description', auto_create_subnetworks: 'autoSubnets', routing_mode: 'routingMode',
  },
  google_compute_subnetwork: {
    name: 'name', description: 'description', region: 'region', ip_cidr_range: 'ipRange',
    private_ip_google_access: 'privateGoogleAccess', network: 'network',
  },
  google_compute_global_address: {
    name: 'name', description: 'description', prefix_length: 'rangeSize', purpose: 'addressPurpose',
    address_type: 'addressType', address: 'address', network: 'network',
  },
  google_service_networking_connection: {
    network: 'network', service: 'name', reserved_peering_ranges: ['reservedRanges', names],
  },
  google_compute_region_network_endpoint_group: { name: 'name', description: 'description', region: 'region' },
  google_compute_backend_service: { name: 'name', description: 'description', security_policy: ['firewallAttached', presence] },
  google_compute_security_policy: { name: 'name', description: 'description', rule: ['firewallRules', firewallRules] },
  google_compute_managed_ssl_certificate: { name: 'name', description: 'description', 'managed.domains': 'domains' },
  google_compute_url_map: { name: 'name', description: 'description' },
  google_compute_target_https_proxy: { name: 'name', description: 'description' },
  google_compute_target_http_proxy: { name: 'name', description: 'description' },
  google_compute_global_forwarding_rule: { name: 'name', description: 'description', port_range: 'port' },
  google_dns_record_set: { name: 'name', managed_zone: 'dnsZone', ttl: 'ttl', rrdatas: 'address' },
  google_dns_managed_zone: {
    name: 'name', description: 'description', visibility: 'zoneVisibility', private_visibility_config: 'zoneNetworks',
  },
  google_service_account: {
    account_id: 'name', display_name: 'displayName', description: 'description', disabled: 'disabled',
  },
  google_cloud_run_v2_job_iam_member: { name: 'name', role: 'role', member: 'member' },
  google_cloud_run_v2_service_iam_member: { name: 'name', role: 'role', member: 'member' },
  google_secret_manager_secret_iam_member: { secret_id: ['name', names], role: 'role', member: 'member' },
  google_storage_bucket_iam_member: { bucket: 'name', role: 'role', member: 'member' },
  google_project_iam_member: { role: 'role', member: 'member' },
  google_pubsub_topic: {
    name: 'name', message_retention_duration: 'topicRetention', kms_key_name: 'encryptionKey', schema_settings: 'schema',
    message_storage_policy: 'storagePolicy', ingestion_data_source_settings: 'ingestion', message_transforms: 'messageTransforms',
  },
  google_pubsub_subscription: {
    name: 'name',
    topic: ['topic', names],
    ack_deadline_seconds: 'ackDeadline',
    message_retention_duration: 'messageRetention',
    retain_acked_messages: 'retainAcked',
    'expiration_policy.ttl': 'idleExpiry',
    'retry_policy.minimum_backoff': 'retryMinimumBackoff',
    'retry_policy.maximum_backoff': 'retryMaximumBackoff',
    'push_config.push_endpoint': 'pushEndpoint',
    'push_config.oidc_token.service_account_email': ['pushAccount', serviceAccountName],
    'push_config.oidc_token.audience': 'pushAudience',
    'push_config.attributes': 'pushOptions',
    'push_config.no_wrapper': 'pushOptions',
    dead_letter_policy: 'deadLetter',
    filter: 'messageFilter',
    enable_message_ordering: 'messageOrdering',
    enable_exactly_once_delivery: 'exactlyOnce',
    bigquery_config: 'exportTarget',
    cloud_storage_config: 'exportTarget',
    message_transforms: 'messageTransforms',
  },
  google_pubsub_topic_iam_member: { topic: ['name', names], role: 'role', member: 'member' },
  google_pubsub_subscription_iam_member: { subscription: ['name', names], role: 'role', member: 'member' },
  google_service_account_iam_member: { service_account_id: ['name', names], role: 'role', member: 'member' },
  // Alerts (infra/opentofu/serverless-core/monitoring.tf). Filters and channel ids mean nothing to a
  // person, so what a policy watches and where it sends say only that they change.
  google_monitoring_alert_policy: {
    display_name: 'alertTitle', enabled: 'alertEnabled', conditions: 'alertWatches', documentation: 'alertText',
    notification_channels: 'alertEmails', 'alert_strategy.auto_close': 'alertAutoClose', alert_strategy: 'alertAutoClose',
    severity: 'alertSeverity', combiner: 'alertCombiner',
  },
  google_monitoring_uptime_check_config: {
    display_name: 'alertTitle', 'http_check.path': 'uptimePath', http_check: 'uptimeRequest', monitored_resource: 'uptimeTarget',
    period: 'uptimeEvery', timeout: 'uptimeTimeout', selected_regions: 'uptimeRegions', content_matchers: 'uptimeRequest',
    checker_type: 'uptimeRequest', log_check_failures: 'uptimeRequest',
  },
  google_monitoring_notification_channel: {
    display_name: 'alertTitle', enabled: 'alertEnabled', type: 'alertEmails', 'labels.email_address': 'emailAddress',
    description: 'description',
  },
};

/**
 * Top-level attributes that are not settings: output-only fields Google Cloud fills in, which tool
 * made the last change, and what OpenTofu keeps for itself. The same list the outside-change check
 * uses (outside-changes.ts NOISE_ATTRIBUTES), except `deletion_protection`, which a Database preview
 * names, and `member`/`email`, which are a grant's setting (a service account's are in IGNORED).
 */
const NOISE = new Set([
  'id', 'etag', 'generation', 'observed_generation', 'create_time', 'update_time', 'delete_time', 'time_created', 'updated',
  'effective_time', 'state', 'project_number', 'reconciling', 'conditions', 'terminal_condition', 'latest_ready_revision',
  'latest_created_revision', 'traffic_statuses', 'uid', 'uri', 'url', 'urls', 'creator', 'last_modifier', 'self_link',
  'settings_version', 'connection_name', 'ip_address', 'public_ip_address', 'private_ip_address', 'first_ip_address',
  'server_ca_cert', 'dns_name', 'dns_names', 'psc_service_attachment_link', 'execution_count', 'latest_created_execution',
  'unique_id', 'oauth2_client_id', 'client', 'client_version', 'effective_labels', 'terraform_labels', 'effective_annotations',
  'force_destroy', 'timeouts', 'gateway_ipv4', 'fingerprint', 'available_maintenance_versions', 'maintenance_version',
  'replica_names', 'service_account_email_address', 'encryption_key_name', 'peering',
]);

/**
 * Paths a plan never changes for the user, per resource kind: what Soldeck writes outside OpenTofu or the
 * module ignores (`ignore_changes` in infra/opentofu/serverless-core/main.tf), output-only fields inside
 * blocks, and the halves of a setting named once by its other half (a Cloud SQL volume's mount).
 */
const IGNORED: Record<string, string[]> = {
  google_cloud_run_v2_service: ['template.revision', 'template.containers.image', 'traffic', 'template.containers.volume_mounts',
    'template.containers.name'],
  google_cloud_run_v2_job: ['template.template.containers.image', 'template.template.containers.volume_mounts',
    'template.template.containers.name'],
  google_sql_database_instance: ['settings.activation_policy', 'settings.user_labels', 'settings.version',
    'settings.backup_configuration.backup_retention_settings.retention_unit', 'settings.retain_backups_on_delete'],
  google_storage_bucket: ['soft_delete_policy.effective_time'],
  google_service_account: ['member', 'email', 'name'],
  // Google's own ids and records of who changed a policy last; `force_delete` is OpenTofu's only.
  google_monitoring_alert_policy: ['name', 'creation_record', 'conditions.name'],
  google_monitoring_uptime_check_config: ['name', 'uptime_check_id'],
  google_monitoring_notification_channel: ['name', 'verification_status', 'force_delete'],
};

/** Top-level attributes that are settings of one kind although NOISE holds their name: a policy's conditions. */
const SETTING_NOT_NOISE: Record<string, string> = { google_monitoring_alert_policy: 'conditions' };
const noiseAt = (type: string, path: string) => {
  const top = path.split('.')[0]!;
  return NOISE.has(top) && SETTING_NOT_NOISE[type] !== top;
};

/** Lists whose order matters, compared item by item ("Container arguments: order changed"). */
const NOT_USED = 'not used';
const ORDERED = (path: string) => /(^|\.)containers\.(command|args)$/.test(path);

/**
 * Settings that only apply while another one is on: when the change turns that one off, the
 * dependent setting is not listed (the module writes 0 or nothing for it), so "Automatic storage
 * increase: on → off" is not followed by a misleading "Storage increase limit: 50 GB → no limit".
 */
const PITR_PATH = 'settings.backup_configuration.point_in_time_recovery_enabled';
const BINARY_LOG_PATH = 'settings.backup_configuration.binary_log_enabled';
/** A Cloud SQL instance of the MySQL engine: point-in-time recovery reads its binary log switch. */
const mysqlInstance = (value: Value) => String(pick(value, 'database_version') ?? '').startsWith('MYSQL_');

const DEPENDS_ON: readonly { setting: SettingName; path: string; on: string }[] = [
  { setting: 'diskAutoresizeLimit', path: 'settings.disk_autoresize_limit', on: 'settings.disk_autoresize' },
  { setting: 'backupStartTime', path: 'settings.backup_configuration.start_time', on: 'settings.backup_configuration.enabled' },
  { setting: 'logRetention', path: 'settings.backup_configuration.transaction_log_retention_days',
    on: 'settings.backup_configuration.point_in_time_recovery_enabled' },
];

/**
 * A dependent setting once what it depends on is off: "Storage increase limit: 50 GB → not used". When it
 * was off before too, the value is not used either way: null, and the change is counted in "and N other settings".
 */
function dependentLine(change: PlanResourceChange, rule: (typeof DEPENDS_ON)[number], line: string): string | null {
  const { before, after } = change.change;
  const on = rule.on === PITR_PATH && mysqlInstance(after ?? before) ? BINARY_LOG_PATH : rule.on;
  if (pick(after, on) !== false) return line;
  if (pick(before, on) === false) return null;
  const label = SETTING_WORDS[rule.setting].label;
  if (hiddenAt(change, rule.path)) return `${SETTING_LINE_INDENT}${label}: changed`;
  return `${SETTING_LINE_INDENT}${label}: ${settingValue(rule.setting, unwrap(pick(before, rule.path)))} → ${NOT_USED}`;
}

/** Map-valued label attributes: each key is listed by name. The install id label is never listed (collapseInstallLabelOnlyUpdates). */
const LABEL_PATHS = new Set(['labels', 'template.labels']);
const INSTALL_LABEL = 'soldeck-install';
/** Environment variables, listed by name only; a Service's own sentence (service-env.ts) names some, the rest are listed here. */
const ENV_PATHS: Record<string, string> = {
  google_cloud_run_v2_service: 'template.containers.env',
  google_cloud_run_v2_job: 'template.template.containers.env',
};

/** What the Service sentences of the same preview name (service-env.ts), for one Service. */
export interface ServiceSentences {
  /** Variables a sentence names; every other changed variable is listed under the Service line. */
  namedVariables?: ReadonlySet<string>;
  /** Attribute paths a sentence names (removed sidecars, volumes, connectors). */
  covered?: readonly { path: string; exact?: boolean }[];
}

/** The main settings of something created, by resource kind. */
const CREATE_SUMMARY: Record<string, string[]> = {
  google_cloud_run_v2_service: ['template.containers.resources.limits.memory', 'template.containers.resources.limits.cpu',
    'template.containers.resources.cpu_idle',
    'template.scaling.min_instance_count', 'template.scaling.max_instance_count', 'template.containers.ports.container_port', 'ingress'],
  google_cloud_run_v2_job: ['template.template.containers.resources.limits.memory', 'template.template.containers.resources.limits.cpu',
    'template.template.max_retries', 'template.template.timeout'],
  google_sql_database_instance: ['database_version', 'settings.tier', 'settings.disk_size', 'settings.availability_type',
    'settings.backup_configuration.enabled', PITR_PATH, BINARY_LOG_PATH, 'deletion_protection'],
  google_storage_bucket: ['location', 'storage_class', 'versioning.enabled', 'public_access_prevention'],
  google_cloud_scheduler_job: ['schedule', 'time_zone'],
  google_compute_subnetwork: ['ip_cidr_range'],
  google_compute_global_address: ['prefix_length'],
  google_compute_managed_ssl_certificate: ['managed.domains'],
  google_compute_security_policy: ['rule'],
  google_dns_record_set: ['managed_zone'],
  google_dns_managed_zone: ['visibility'],
  google_pubsub_subscription: ['push_config.push_endpoint'],
};

interface FieldReader {
  setting: SettingName;
  read: (value: Value) => Value;
  /** The reader reads only part of the attribute. */
  narrows: boolean;
  rest?: (value: Value) => Value;
}

function fieldOf(type: string, path: string): FieldReader | null {
  const field = FIELDS[type]?.[path];
  if (!field) return null;
  return typeof field === 'string' ? { setting: field, read: unwrap, narrows: false }
    : { setting: field[0], read: field[1], narrows: true, ...(field[2] ? { rest: field[2] } : {}) };
}

/**
 * The plain name of the setting at an OpenTofu attribute path (the path itself or the nearest one above
 * it in FIELDS), with how its values read, for sentences that name a setting changed outside Soldeck.
 * `exact` is false when the path is inside the setting (its values are then not shown).
 */
export function plainSettingFor(type: string, path: string): { key: string; label: string; format: (value: Value) => string; exact: boolean; valuesHidden: boolean } | null {
  for (let key = path; key; key = key.includes('.') ? key.slice(0, key.lastIndexOf('.')) : '') {
    const field = fieldOf(type, key);
    if (!field) continue;
    const words: SettingWords = SETTING_WORDS[field.setting];
    return {
      key, label: settingLabel(field.setting), format: value => settingValue(field.setting, field.read(value)),
      exact: key === path && !field.narrows, valuesHidden: words.valuesHidden === true,
    };
  }
  return null;
}

/**
 * A database's disk that grew by itself: automatic storage increase is on in Google Cloud and the
 * disk is larger than Soldeck last wrote. Google Cloud did that, not a person, so it is not a change
 * made outside Soldeck; the preview lists a storage edit under the Database line as usual.
 */
export function grewByItself(type: string, path: string, stored: Value, live: Value): boolean {
  if (type !== 'google_sql_database_instance' || path !== 'settings.disk_size') return false;
  const was = Number(pick(stored, 'settings.disk_size'));
  const now = Number(pick(live, 'settings.disk_size'));
  return pick(live, 'settings.disk_autoresize') === true && Number.isFinite(was) && Number.isFinite(now) && now > was;
}

/** The dotted paths whose value differs between two values of one resource (blocks unwrapped, lists as sets). */
function changedPaths(a: Value, b: Value, path: string, out: string[]) {
  const x = unwrap(a);
  const y = unwrap(b);
  if (same(x, y)) return;
  if ((isObject(x) || isEmpty(x)) && (isObject(y) || isEmpty(y)) && (isObject(x) || isObject(y))) {
    const left = isObject(x) ? x : {};
    const right = isObject(y) ? y : {};
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      changedPaths(left[key], right[key], path ? `${path}.${key}` : key, out);
    }
    return;
  }
  out.push(path);
}

interface Walk {
  type: string;
  /** Lines by setting: a setting with two attributes (deletion protection) is listed once. */
  lines: Map<string, string>;
  other: Set<string>;
  drifted: string[];
  /** What the Service sentences name (service-env.ts `covered`); a path covers what is under it, unless exact. */
  covered: readonly { path: string; exact?: boolean }[];
  /** The resource is made again: a named setting unknown only for that reason is not listed. */
  replaced: readonly string[] | null;
}

/** True for a path that a preview never lists: output-only, written by Soldeck itself, or ignored by the module. */
export function neverListed(type: string, path: string): boolean {
  return noiseAt(type, path) || (IGNORED[type] ?? []).some(parent => within(path, parent));
}
const ignored = neverListed;
/** Named by a sentence: changed outside Soldeck (`resource_drift`), or named by a Service sentence. */
const outside = (walk: Walk, path: string) => walk.drifted.some(other => within(path, other) || within(other, path)) ||
  walk.covered.some(entry => entry.exact ? entry.path === path : within(path, entry.path));

function walkChange(walk: Walk, before: Value, after: Value, unknown: Value, masks: [Value, Value], path: string) {
  if (path && ignored(walk.type, path)) return;
  const field = path ? fieldOf(walk.type, path) : null;
  // A firewall policy the same change makes has no link yet; the backend gets it attached all the same.
  if (field?.setting === 'firewallAttached' && unknown === true) return walkChange(walk, before, 'attached', undefined, masks, path);
  const unknownHere = unknown === true;
  if (field) {
    if (outside(walk, path)) return;
    const ordered = ORDERED(path);
    const readSame = !unknownHere && same(field.read(before), field.read(after), ordered);
    // What a narrowing reader does not read is counted, never dropped.
    const restChanged = field.rest ? !same(field.rest(before), field.rest(after), true)
      : field.narrows && readSame && !same(unwrap(before), unwrap(after), true);
    if (restChanged) walk.other.add(path);
    if (readSame) return;
    // A setting the plan only knows once the resource is made again, and that this change does not set.
    if (unknownHere && walk.replaced && !walk.replaced.includes(path) && after === undefined) return;
    const sensitive = marked(masks[0]) || marked(masks[1]);
    const line = ordered && !unknownHere && !sensitive && same(field.read(before), field.read(after))
      ? `${SETTING_LINE_INDENT}${SETTING_WORDS[field.setting].label}: order changed`
      : settingChangeLine(field.setting, field.read(before), field.read(after), { unknownAfter: unknownHere, sensitive });
    if (line && !walk.lines.has(field.setting)) walk.lines.set(field.setting, line);
    return;
  }
  if (unknownHere) return; // computed by Google Cloud during the apply; a setting of the table is named above
  const x = unwrap(before);
  const y = unwrap(after);
  if (same(x, y)) return;
  const descend = (isObject(x) || isEmpty(x)) && (isObject(y) || isEmpty(y)) && (isObject(x) || isObject(y));
  if (descend) {
    const left = isObject(x) ? x : {};
    const right = isObject(y) ? y : {};
    const sub = (mask: Value, key: string) => {
      const inner = unwrap(mask);
      return mask === true ? true : isObject(inner) ? inner[key] : undefined;
    };
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const next = path ? `${path}.${key}` : key;
      // A key missing from `after` but marked unknown is set during the apply.
      walkChange(walk, left[key], right[key], sub(unknown, key), [sub(masks[0], key), sub(masks[1], key)], next);
    }
    return;
  }
  if (!outside(walk, path)) walk.other.add(path);
}

/** True when the plan marks the value at `path` (or anything in it) sensitive, before or after. */
const hiddenAt = (change: PlanResourceChange, path: string) =>
  marked(maskAt(change.change.before_sensitive, path)) || marked(maskAt(change.change.after_sensitive, path));

/** A value without its unset parts: the state writes an unset block as [] where a plan may write null. */
function withoutEmpty(value: Value): Value {
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => !isEmpty(item)).map(([key, item]) => [key, withoutEmpty(item)]));
}

/** The Secret a variable takes its value from, and which version, or null for a plain value. */
function secretOf(entry: Value): { secret: string; version: string } | null {
  const source = unwrap(isObject(entry) ? entry.value_source : null);
  const ref = unwrap(isObject(source) ? source.secret_key_ref : null);
  if (!isObject(ref) || typeof ref.secret !== 'string' || !ref.secret) return null;
  return { secret: ref.secret.slice(ref.secret.lastIndexOf('/') + 1), version: typeof ref.version === 'string' && ref.version ? ref.version : 'latest' };
}

/** What a variable is in a preview, never its value: a Secret's name and version, or Soldeck's own list of external databases. */
function envWords(name: string, was: Value, now: Value): string {
  const from = secretOf(was);
  const to = secretOf(now);
  if (was === undefined) {
    if (to) return `${name} (from the Secret ${to.secret})`;
  } else if (now === undefined) {
    if (from) return `${name} (from the Secret ${from.secret})`;
  } else if (from && to && from.secret === to.secret && from.version !== to.version) {
    return `${name} (the Secret ${to.secret}, version ${from.version} → ${to.version})`;
  } else if (to && (!from || from.secret !== to.secret)) {
    return `${name} (now from the Secret ${to.secret})`;
  } else if (from && !to) {
    return `${name} (no longer from a Secret)`;
  }
  if (name === 'SOLDECK_EXTERNAL_DATABASES') return `${name} (the external databases it connects to)`;
  // A topic's name has no underscores, so the variable gives it back (topics.ts).
  const topic = /^SOLDECK_(TOPIC|SUBSCRIPTION)_([A-Z0-9_]+)$/.exec(name);
  if (topic) return topicVariableWords(name, { topic: topic[2]!.toLowerCase().replace(/_/g, '-'), kind: topic[1] === 'TOPIC' ? 'topic' : 'subscription' });
  return name;
}

/**
 * Variables by name: entries compared whole, values never shown. Those a sentence names are left out:
 * for a Job, those changed outside Soldeck (the outside-change sentence); for a Service, those the
 * Service sentence names (`named`, service-env.ts), so every other one (a Secret pinned to another
 * version, a Secret bound or unbound) is listed here. Only the order changing reads "order changed".
 */
function envLine(change: PlanResourceChange, path: string, options: { drift?: PlanResourceChange; named?: ReadonlySet<string> }): string {
  const { drift, named } = options;
  const entries = (list: Value) => new Map(listOf(list).flatMap(item =>
    isObject(item) && typeof item.name === 'string' ? [[item.name, item] as const] : []));
  const key = (entry: Value) => entry === undefined ? undefined : canonical(withoutEmpty(entry));
  const was = entries(pick(change.change.before, path));
  const now = entries(pick(change.change.after, path));
  const driftBefore = entries(pick(drift?.change.before, path));
  const driftAfter = entries(pick(drift?.change.after, path));
  const namedElsewhere = (name: string) => named?.has(name) === true ||
    (drift !== undefined && key(driftBefore.get(name)) !== key(driftAfter.get(name)));
  const words = (name: string) => envWords(name, was.get(name), now.get(name));
  const added = [...now.keys()].filter(name => !was.has(name) && !namedElsewhere(name));
  const removed = [...was.keys()].filter(name => !now.has(name) && !namedElsewhere(name));
  // A Secret given under another variable name (its chosen name changed): one "before → after" entry.
  const renamed = new Map<string, string>();
  for (const name of added) {
    const to = secretOf(now.get(name));
    const from = to && removed.find(old => !renamed.has(old) && secretOf(was.get(old))?.secret === to.secret);
    if (from) renamed.set(from, name);
  }
  const renamedTo = new Set(renamed.values());
  const adds = added.filter(name => !renamedTo.has(name)).map(words);
  const changes = [
    ...[...now.keys()].filter(name => was.has(name) && key(was.get(name)) !== key(now.get(name)) && !namedElsewhere(name)).map(words),
    // A rename that also moves to another version says both.
    ...[...renamed].map(([from, to]) => {
      const before = secretOf(was.get(from))!;
      const after = secretOf(now.get(to))!;
      return `${from} → ${to} (from the Secret ${after.secret}`
        + `${before.version !== after.version ? `, version ${before.version} → ${after.version}` : ''})`;
    }),
  ];
  const removes = removed.filter(name => !renamed.has(name)).map(words);
  const line = envChangeLine(adds, changes, removes);
  if (line) return line;
  const list = (value: Value) => listOf(pick(value, path)).map(entry => key(entry) ?? '');
  const listBefore = list(change.change.before);
  const listAfter = list(change.change.after);
  if (canonical(listBefore) === canonical(listAfter)) return '';
  // Every difference by name is named by a sentence: nothing more to say here.
  const differs = (name: string) => key(was.get(name)) !== key(now.get(name));
  if ([...new Set([...was.keys(), ...now.keys()])].some(name => differs(name) && namedElsewhere(name))) return '';
  // The same variables in another order (the order Cloud Run reads them in), or a list the names do not show.
  const reordered = listBefore.length === listAfter.length && [...listBefore].sort().join('|') === [...listAfter].sort().join('|');
  return `${SETTING_LINE_INDENT}Environment variables: ${reordered ? 'order changed' : 'changed'}`;
}

/** Database flags by name. Flags changed outside Soldeck are named by that sentence. */
function flagLines(change: PlanResourceChange, drift?: PlanResourceChange): string[] {
  const flags = (value: Value) => new Map(listOf(pick(value, 'settings.database_flags')).flatMap(item =>
    isObject(item) && typeof item.name === 'string' ? [[item.name, String(item.value ?? '')] as const] : []));
  const was = flags(change.change.before);
  const now = flags(change.change.after);
  if (hiddenAt(change, 'settings.database_flags')) {
    return canonical([...was].sort()) === canonical([...now].sort()) ? [] : [`${SETTING_LINE_INDENT}Database flags: changed`];
  }
  const driftBefore = flags(drift?.change.before);
  const driftAfter = flags(drift?.change.after);
  return [...new Set([...was.keys(), ...now.keys()])]
    .filter(name => !(drift && driftBefore.get(name) !== driftAfter.get(name)))
    .map(name => databaseFlagLine(name, was.get(name), now.get(name))).filter(Boolean);
}

/** Labels by key, without the install id label. */
function labelLines(change: PlanResourceChange, path: string, drift?: PlanResourceChange): string[] {
  const labels = (value: Value) => { const found = pick(value, path); return isObject(found) ? found : {}; };
  const was = labels(change.change.before);
  const now = labels(change.change.after);
  if (hiddenAt(change, path)) return canonical(was) === canonical(now) ? [] : [`${SETTING_LINE_INDENT}Labels: changed`];
  const driftBefore = labels(drift?.change.before);
  const driftAfter = labels(drift?.change.after);
  return [...new Set([...Object.keys(was), ...Object.keys(now)])]
    .filter(key => key !== INSTALL_LABEL && !(drift && driftBefore[key] !== driftAfter[key]))
    .map(key => labelLine(key, was[key] as string | undefined, now[key] as string | undefined)).filter(Boolean);
}

/** A bucket lifecycle rule in plain words, and as comparable text (zero and empty conditions left out). */
function ruleOf(rule: Value): { key: string; words: string } {
  const block = isObject(rule) ? rule : {};
  const action = (unwrap(block.action) ?? {}) as Block;
  const raw = (unwrap(block.condition) ?? {}) as Block;
  // A zero condition counts only when its `send_*_if_zero` flag is on: then Google Cloud gets the zero ("age 0": every file).
  const sentZero = (field: string) => raw[`send_${field}_if_zero`] === true;
  const condition = Object.fromEntries(Object.entries(raw)
    .filter(([field, value]) => !/^send_.*_if_zero$/.test(field) && !isEmpty(value) && (value !== 0 || sentZero(field)) && value !== false &&
      !(field === 'with_state' && value === 'ANY')));
  const key = canonical({ action: { type: action.type ?? null, storage_class: isEmpty(action.storage_class) ? null : action.storage_class }, condition });
  const fields = Object.keys(condition).sort().join(',');
  const words = action.type === 'Delete' && fields === 'age' ? lifecycleRuleWords({ deleteAfterDays: Number(condition.age) })
    : action.type === 'Delete' && fields === 'num_newer_versions,with_state' && condition.with_state === 'ARCHIVED'
      ? lifecycleRuleWords({ noncurrentVersionsToKeep: Number(condition.num_newer_versions) })
      : lifecycleRuleWords({ other: `${String(action.type ?? 'a rule')}${isEmpty(action.storage_class) ? '' : ` to ${String(action.storage_class)}`}` +
        ` when ${Object.entries(condition).map(([field, value]) => `${field.replace(/_/g, ' ')} ${String(value)}`).join(', ') || 'any file'}` });
  return { key, words };
}

/**
 * Lifecycle rules added and removed, compared by what they do in any order. A rule added outside Soldeck
 * that the plan removes, or removed outside Soldeck that the plan writes again, is named by the outside-change
 * sentence; a rule kept from outside Soldeck is in both and is not listed.
 */
function lifecycleLines(change: PlanResourceChange, drift?: PlanResourceChange): string[] {
  const rules = (value: Value) => listOf(isObject(value) ? value.lifecycle_rule : null).map(ruleOf);
  const count = (list: { key: string }[]) => list.reduce((map, rule) => map.set(rule.key, (map.get(rule.key) ?? 0) + 1), new Map<string, number>());
  const was = rules(change.change.before);
  const now = rules(change.change.after);
  const driftBefore = count(rules(drift?.change.before));
  const driftAfter = count(rules(drift?.change.after));
  const wasCount = count(was);
  const nowCount = count(now);
  const words = new Map([...was, ...now].map(rule => [rule.key, rule.words]));
  const added: string[] = [];
  const removed: string[] = [];
  for (const key of new Set([...wasCount.keys(), ...nowCount.keys()])) {
    const difference = (nowCount.get(key) ?? 0) - (wasCount.get(key) ?? 0);
    const removedOutside = (driftBefore.get(key) ?? 0) > (driftAfter.get(key) ?? 0);
    const addedOutside = (driftAfter.get(key) ?? 0) > (driftBefore.get(key) ?? 0);
    if (difference > 0 && !removedOutside) added.push(...Array<string>(difference).fill(words.get(key)!));
    if (difference < 0 && !addedOutside) removed.push(...Array<string>(-difference).fill(words.get(key)!));
  }
  return lifecycleRuleLines(added, removed);
}

/** A load balancer backend's caching (service-cdn.ts): whether it is on, and how Google caches. */
const CDN_PATHS = ['enable_cdn', 'cdn_policy'];

/**
 * "  Caching on its domains: off → files and what the service marks, kept 1 hour". Read from the
 * values the module sets, which the plan knows before the apply. Caching changed outside Soldeck is
 * named by the outside-change sentence, so it is not listed twice.
 */
function cdnLine(change: PlanResourceChange, drift?: PlanResourceChange): string {
  const was = cdnWordsFromBackend(change.change.before);
  const now = cdnWordsFromBackend(change.change.after);
  if (drift && cdnWordsFromBackend(drift.change.before) !== cdnWordsFromBackend(drift.change.after)) return '';
  return settingChangeLine('cdn', was, now);
}

/** Plain words for why OpenTofu replaces a resource, from the plan's `action_reason` and `replace_paths`. */
function replaceReason(change: PlanResourceChange): string {
  if (change.action_reason === 'replace_because_tainted') {
    return `${SETTING_LINE_INDENT}Replaced because an earlier change did not finish making it.`;
  }
  if (change.action_reason === 'replace_by_request') return `${SETTING_LINE_INDENT}Replaced because Soldeck asked for it.`;
  const paths = (change.change.replace_paths ?? []).map(path => path.filter(segment => typeof segment === 'string').join('.'));
  if (!paths.length) return '';
  const labels = [...new Set(paths.map(path => {
    const field = fieldOf(change.type, path);
    return field ? settingLabel(field.setting) : 'a setting Soldeck does not show by name';
  }))];
  return `${SETTING_LINE_INDENT}Replaced because Google Cloud cannot change ${labels.join(', ')} in place.`;
}

/** "Max instances" → "max instances"; a name that starts with an abbreviation ("CPU") keeps its case. */
function settingLabel(setting: SettingName): string {
  const { label } = SETTING_WORDS[setting];
  return /^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label;
}

/**
 * The setting lines under one resource's "+ Create", "~ Update" or "-/+ Replace" line. Empty for a
 * delete, and for an update that changes only what is never listed or what an outside-change
 * sentence names.
 */
export function describePlannedSettings(change: PlanResourceChange, drift?: PlanResourceChange, service: ServiceSentences = {}): string[] {
  const actions = change.change.actions;
  const creates = actions.includes('create');
  const deletes = actions.includes('delete');
  if (creates && !deletes) return createLines(change);
  if (!actions.includes('update') && !(creates && deletes)) return [];
  const drifted: string[] = [];
  if (drift?.change.before && drift.change.after) changedPaths(drift.change.before, drift.change.after, '', drifted);
  const outsideDrift = drifted.filter(path => !grewByItself(change.type, path, drift?.change.before, drift?.change.after));
  const replaced = creates && deletes
    ? (change.change.replace_paths ?? []).map(path => path.filter(segment => typeof segment === 'string').join('.')) : null;
  const walk: Walk = {
    type: change.type, lines: new Map(), other: new Set(), drifted: outsideDrift,
    // The Service sentence always covers the variables; they are listed below by name.
    covered: (service.covered ?? []).filter(entry => !within(entry.path, 'template.containers.env')), replaced,
  };
  const special = new Set<string>([...LABEL_PATHS, 'settings.database_flags', 'lifecycle_rule']);
  const backend = change.type === 'google_compute_backend_service';
  // A backend's caching is two attributes read as one setting, in the words of the form.
  if (backend) CDN_PATHS.forEach(path => special.add(path));
  const envPath = ENV_PATHS[change.type];
  if (envPath) special.add(envPath);
  const { before, after } = change.change;
  // The special settings are taken out of the general walk and listed by name below.
  const without = (value: Value) => strip(value, [...special]);
  walkChange(walk, without(before), without(after), without(change.change.after_unknown ?? {}),
    [change.change.before_sensitive, change.change.after_sensitive], '');
  for (const rule of DEPENDS_ON) {
    const line = walk.lines.get(rule.setting);
    if (line === undefined) continue;
    const shown = dependentLine(change, rule, line);
    if (shown === null) {
      walk.lines.delete(rule.setting);
      walk.other.add(rule.path);
    } else walk.lines.set(rule.setting, shown);
  }
  const lines = [...walk.lines.values()];
  if (envPath) {
    lines.push(change.type === 'google_cloud_run_v2_service'
      ? envLine(change, envPath, { named: service.namedVariables ?? new Set() })
      : envLine(change, envPath, { drift }));
  }
  // A setting listed by name below that changes in a way the names do not show (a flag written twice) is counted.
  const counted = (path: string, found: string[]) => {
    if (!found.some(Boolean) && !same(pick(before, path), pick(after, path)) && !outside(walk, path)) walk.other.add(path);
    return found;
  };
  if (change.type === 'google_sql_database_instance') lines.push(...counted('settings.database_flags', flagLines(change, drift)));
  if (change.type === 'google_storage_bucket') lines.push(...counted('lifecycle_rule', lifecycleLines(change, drift)));
  if (backend) {
    const line = cdnLine(change, drift);
    lines.push(line);
    for (const path of CDN_PATHS) counted(path, [line]);
  }
  for (const path of LABEL_PATHS) lines.push(...labelLines(change, path, drift));
  const named = lines.filter(Boolean);
  const result = [...named, otherSettingsLine(walk.other.size, named.length > 0)];
  if (creates && deletes) result.push(replaceReason(change));
  // A value set outside Soldeck with a line break in it must never start a line that reads as a plan line.
  return result.filter(Boolean).map(oneLine);
}

/** A copy of a plan value without the given dotted paths (blocks followed through their first element). */
function strip(value: Value, paths: readonly string[]): Value {
  if (!isObject(value) && !Array.isArray(value)) return value;
  const copy = structuredClone(value);
  for (const path of paths) {
    const keys = path.split('.');
    let current: Value = copy;
    for (const key of keys.slice(0, -1)) {
      if (Array.isArray(current)) current = current[0];
      current = isObject(current) ? current[key] : undefined;
    }
    if (Array.isArray(current)) current = current[0];
    if (isObject(current)) delete current[keys[keys.length - 1]!];
  }
  return copy;
}

function createLines(change: PlanResourceChange): string[] {
  const after = change.change.after ?? {};
  const unknown = change.change.after_unknown ?? {};
  const settings = (CREATE_SUMMARY[change.type] ?? []).flatMap(path => {
    const field = fieldOf(change.type, path);
    if (!field) return [];
    if (marked(maskAt(change.change.after_sensitive, path))) return [];
    // A whole block unknown at creation (`versioning` with no `enabled` given) is one the configuration
    // leaves out: Google picks its default. Only a value set but not yet known reads "known after the change".
    const parent = path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : null;
    if (parent && maskAt(unknown, parent) === true && pick(after, parent) === undefined) return [];
    // Point-in-time recovery is the switch of the instance's engine; the other one is not set.
    if (path === (mysqlInstance(after) ? PITR_PATH : BINARY_LOG_PATH)) return [];
    // Only a private range has a size. A public address (the load balancer's) is one address.
    if (field.setting === 'rangeSize' && pick(after, 'address_type') !== 'INTERNAL') return [];
    // Only a domain's record sits in the person's zone; the run.app records are in Soldeck's own zone, named by their label.
    if (field.setting === 'dnsZone' && change.name !== 'lb') return [];
    // A job saved without a task timeout gets Google's default, which is not a value the person is still owed.
    if (field.setting === 'taskTimeout' && maskAt(unknown, path) === true) return [];
    const value = field.read(pick(after, path));
    // CPU allocation is named only when it is not Cloud Run's default (CPU only while handling requests).
    if (field.setting === 'cpuAllocation' && value !== false) return [];
    return [[field.setting, value, { unknown: maskAt(unknown, path) === true }] as const];
  });
  // A backend made with caching on says so; off is the default and goes unsaid.
  const cdn = change.type === 'google_compute_backend_service' ? cdnWordsFromBackend(after) : null;
  const line = createSummaryLine(cdn ? [...settings, ['cdn', cdn] as const] : settings);
  return line ? [line] : [];
}

/** What the Service sentences name, by resource address (service-env.ts `describeServiceChanges`). */
export interface ServiceSentencesByAddress {
  namedVariables?: ReadonlyMap<string, ReadonlySet<string>>;
  covered?: ReadonlyMap<string, readonly { path: string; exact?: boolean }[]>;
}

/** Each managed resource change of a plan by address, and its drift, for describePlannedSettings. */
export function plannedSettingsByAddress(view: (TofuPlanView & DriftView) | undefined, services: ServiceSentencesByAddress = {}): Map<string, string[]> {
  const drift = new Map(((view?.resource_drift ?? []) as PlanResourceChange[]).filter(change => change.mode === 'managed')
    .map(change => [change.address, change]));
  const lines = new Map<string, string[]>();
  for (const change of (view?.resource_changes ?? []) as PlanResourceChange[]) {
    if (change.mode !== 'managed' || change.deposed) continue;
    const namedVariables = services.namedVariables?.get(change.address);
    const covered = services.covered?.get(change.address);
    lines.set(change.address, describePlannedSettings(change, drift.get(change.address), {
      ...(namedVariables ? { namedVariables } : {}), ...(covered ? { covered } : {}),
    }));
  }
  return lines;
}
