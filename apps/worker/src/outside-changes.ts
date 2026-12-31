/**
 * Settings changed outside Soldeck (Cloud Console, gcloud) that a change would set back.
 *
 * OpenTofu refreshes every resource from Google Cloud before it plans, and its saved plan records
 * what the refresh found that differs from what Soldeck's last apply wrote (`resource_drift`: the
 * stored value `before`, the live value `after`). Its planned changes (`resource_changes`) compare
 * the live value with what the plan will set. An attribute is a setting changed outside Soldeck that
 * this change sets back when both hold: it changed in Google Cloud since Soldeck's last apply, and the
 * plan changes it again. This works for every resource kind Soldeck manages and for every attribute,
 * including ones Soldeck does not show (the runtime service account, CPU allocation, a database flag,
 * a bucket lifecycle rule).
 *
 * The user's own edit in Soldeck is not drift, so it is never named here; a provider default is
 * written to the state when the resource is created, so it is not drift either; output-only fields
 * that change on every update (etag, generation, timestamps) are never set back by a plan. What is
 * still filtered, and why, is listed in NOISE below.
 */
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import type { CoveredPaths } from './service-env';
import { planNameMap, planResourceLabel, planResourceName } from './plan-names';
import { grewByItself, plainSettingFor } from './plan-setting-changes';
import { oneLine, settingValue } from '../../../packages/core/src/setting-change-words';
import { firewallFromPolicyRules, firewallWords, serviceFirewall } from '../../../packages/core/src/service-firewall';
import { cdnSummary, cdnWordsFromBackend, serviceCdn } from '../../../packages/core/src/service-cdn';
import type { PlannedResource } from '../../../packages/core/src/managed-resources';

type Value = unknown;
type Segment = string | number;
type Change = NonNullable<TofuPlanView['resource_changes']>[number] & {
  index?: unknown;
  name?: string;
  change: { before_sensitive?: unknown; after_sensitive?: unknown };
};
/** `resource_drift` in OpenTofu's plan JSON: the stored state (`before`) and the refreshed state (`after`). */
export type PlanViewWithDrift = TofuPlanView & { resource_drift?: Change[] };

/**
 * Top-level attributes that are never named as changed outside Soldeck, with the reason. Only the
 * attribute of the resource itself is matched: a setting nested in a block that happens to share a
 * name (a Scheduler job's `http_target.uri`) is a setting and is compared like any other.
 * - Output-only fields Google Cloud updates on every change (etag, generation, times, conditions,
 *   addresses, URLs, self links): they differ after any update, and a plan never sets them.
 * - `client`, `client_version`: which tool made the last change (gcloud, the console). Not a setting.
 * - `effective_labels`, `terraform_labels`, `effective_annotations`: copies of the labels and
 *   annotations the provider keeps for itself; the labels themselves are compared.
 * - `deletion_protection`, `force_destroy`, `timeouts`: OpenTofu-only settings, never in Google Cloud.
 */
const NOISE_ATTRIBUTES = new Set([
  'etag', 'generation', 'observed_generation', 'create_time', 'update_time', 'delete_time', 'time_created', 'updated',
  'effective_time', 'state', 'project_number',
  'reconciling', 'conditions', 'terminal_condition', 'latest_ready_revision', 'latest_created_revision', 'traffic_statuses',
  'uid', 'uri', 'url', 'urls', 'creator', 'last_modifier', 'self_link', 'settings_version', 'connection_name',
  'ip_address', 'public_ip_address', 'private_ip_address', 'first_ip_address', 'server_ca_cert', 'dns_name', 'dns_names',
  'psc_service_attachment_link', 'execution_count', 'latest_created_execution', 'unique_id', 'member', 'email', 'oauth2_client_id',
  'client', 'client_version', 'effective_labels', 'terraform_labels', 'effective_annotations',
  'deletion_protection', 'force_destroy', 'timeouts',
]);

/**
 * Attributes Soldeck itself changes outside OpenTofu, per resource kind. They are not changes made
 * outside Soldeck.
 * - A Service's `template.revision`: Soldeck's deploys name each new revision; the module never sets
 *   it, so the next change lets Cloud Run name the revision again.
 * - Container images and Service traffic: Soldeck's deploys and traffic controls set them, and the
 *   module ignores them (`ignore_changes`), so a plan never sets them back.
 * - A Database's activation policy (start and stop) and labels: Soldeck's operations set them, and
 *   the module ignores them. "Keep existing backups" (`retain_backups_on_delete`) is set by Soldeck's
 *   database deletion just before it deletes the instance.
 */
const SOLDECK_WRITES: Record<string, string[]> = {
  google_cloud_run_v2_service: ['template.revision', 'template.containers.image', 'traffic'],
  google_cloud_run_v2_job: ['template.template.containers.image'],
  google_sql_database_instance: ['settings.activation_policy', 'settings.user_labels', 'settings.retain_backups_on_delete'],
};

/** Output-only fields inside a block, per resource kind: a Database's settings version, a bucket's soft delete start. */
const OUTPUT_ONLY: Record<string, string[]> = {
  google_sql_database_instance: ['settings.version'],
  google_storage_bucket: ['soft_delete_policy.effective_time'],
  // Google's own ids and its record of who changed a policy last.
  google_monitoring_alert_policy: ['name', 'creation_record', 'conditions.name'],
  google_monitoring_uptime_check_config: ['name', 'uptime_check_id'],
  google_monitoring_notification_channel: ['name', 'verification_status'],
  // What Google changes on every edit of a firewall policy.
  google_compute_security_policy: ['fingerprint', 'label_fingerprint'],
};

/** A policy's `conditions` are its settings, not Cloud Run's output-only conditions of the same name. */
const SETTING_NOT_NOISE: Record<string, string> = { google_monitoring_alert_policy: 'conditions' };
function noiseAttribute(type: string, path: string) {
  const top = path.split('.')[0]!;
  return NOISE_ATTRIBUTES.has(top) && SETTING_NOT_NOISE[type] !== top;
}

type Format = (value: Value) => string;
interface Setting {
  /** How the preview names the setting, after "Service api: ". */
  label: string;
  /** Plural nouns read "were changed"; their values are never shown. */
  plural?: boolean;
  /** A map whose keys are each named ("the label team"); `label` is the singular noun. */
  map?: boolean;
  /** Variables: named by variable name, never by value. */
  env?: boolean;
  format?: Format;
  /** The values are not shown (a plain name read from the preview's table for a setting whose values it hides). */
  hideValues?: boolean;
}

const onOff: Format = value => value === true ? 'on' : value === false ? 'off' : shown(value);
const cpuAllocation: Format = value => value === true ? 'only during requests' : value === false ? 'always on' : shown(value);
const disabledFlag: Format = value => value === true ? 'off' : value === false ? 'on' : shown(value);

const serviceTemplate: Record<string, Setting> = {
  service_account: { label: 'the runtime service account' },
  'containers.resources.cpu_idle': { label: 'CPU allocation', format: cpuAllocation },
  'containers.resources.startup_cpu_boost': { label: 'startup CPU boost', format: onOff },
  'containers.resources.limits.cpu': { label: 'CPU' },
  'containers.resources.limits.memory': { label: 'memory' },
  'containers.resources': { label: 'the container resources', plural: true },
  'containers.ports.container_port': { label: 'port' },
  'containers.ports': { label: 'the container port settings', plural: true },
  'containers.env': { label: 'environment variables', env: true },
  'containers.command': { label: 'the container command' },
  'containers.args': { label: 'the container arguments', plural: true },
  'containers.working_dir': { label: 'the working directory' },
  'containers.startup_probe': { label: 'the startup probe' },
  'containers.liveness_probe': { label: 'the liveness probe' },
  'containers.volume_mounts': { label: 'the volume mounts', plural: true },
  containers: { label: 'the containers', plural: true },
  'scaling.min_instance_count': { label: 'minimum instances' },
  'scaling.max_instance_count': { label: 'maximum instances' },
  scaling: { label: 'the scaling settings', plural: true },
  max_instance_request_concurrency: { label: 'maximum concurrency' },
  timeout: { label: 'request timeout' },
  execution_environment: { label: 'the execution environment' },
  session_affinity: { label: 'session affinity', format: onOff },
  encryption_key: { label: 'the encryption key' },
  vpc_access: { label: 'the VPC access settings', plural: true },
  volumes: { label: 'the volumes', plural: true },
  annotations: { label: 'revision annotation', map: true },
  labels: { label: 'revision label', map: true },
  node_selector: { label: 'the GPU settings', plural: true },
};

const SETTINGS: Record<string, Record<string, Setting>> = {
  google_cloud_run_v2_service: {
    ...Object.fromEntries(Object.entries(serviceTemplate).map(([path, setting]) => [`template.${path}`, setting])),
    ingress: { label: 'ingress', format: value => settingValue('ingress', value) },
    invoker_iam_disabled: { label: 'the invoker check (IAM)', format: disabledFlag },
    default_uri_disabled: { label: 'the default run.app URL', format: disabledFlag },
    binary_authorization: { label: 'the Binary Authorization settings', plural: true },
    custom_audiences: { label: 'the custom audiences', plural: true },
    'scaling.min_instance_count': { label: 'service-level minimum instances' },
    scaling: { label: 'the service-level scaling settings', plural: true },
    description: { label: 'the description' },
    launch_stage: { label: 'the launch stage' },
    labels: { label: 'label', map: true },
    annotations: { label: 'annotation', map: true },
  },
  google_cloud_run_v2_job: {
    ...Object.fromEntries(Object.entries(serviceTemplate)
      .filter(([path]) => !['timeout', 'max_instance_request_concurrency', 'session_affinity', 'scaling', 'scaling.min_instance_count',
        'scaling.max_instance_count', 'containers.resources.cpu_idle', 'annotations', 'labels'].includes(path))
      .map(([path, setting]) => [`template.template.${path}`, setting])),
    'template.template.timeout': { label: 'task timeout' },
    'template.template.max_retries': { label: 'maximum retries' },
    'template.task_count': { label: 'tasks' },
    'template.parallelism': { label: 'parallelism' },
    'template.labels': { label: 'execution label', map: true },
    'template.annotations': { label: 'execution annotation', map: true },
    labels: { label: 'label', map: true },
    annotations: { label: 'annotation', map: true },
    binary_authorization: { label: 'the Binary Authorization settings', plural: true },
    launch_stage: { label: 'the launch stage' },
  },
  google_sql_database_instance: {
    database_version: { label: 'the database version' },
    'settings.tier': { label: 'the machine type' },
    'settings.edition': { label: 'the edition' },
    'settings.availability_type': { label: 'availability' },
    'settings.database_flags': { label: 'the database flags', plural: true },
    'settings.backup_configuration.enabled': { label: 'automatic backups', format: onOff },
    'settings.backup_configuration.point_in_time_recovery_enabled': { label: 'point-in-time recovery', format: onOff },
    'settings.backup_configuration.start_time': { label: 'the backup start time' },
    'settings.backup_configuration.transaction_log_retention_days': { label: 'transaction log retention (days)' },
    'settings.backup_configuration.backup_retention_settings.retained_backups': { label: 'backups kept' },
    'settings.backup_configuration': { label: 'the backup settings', plural: true },
    'settings.ip_configuration.ipv4_enabled': { label: 'the public IP address', format: onOff },
    'settings.ip_configuration.ssl_mode': { label: 'the SSL mode' },
    'settings.ip_configuration.private_network': { label: 'the private network' },
    'settings.ip_configuration.authorized_networks': { label: 'the authorized networks', plural: true },
    'settings.ip_configuration': { label: 'the network settings', plural: true },
    'settings.maintenance_window': { label: 'the maintenance window' },
    'settings.deny_maintenance_period': { label: 'the maintenance deny period' },
    'settings.disk_autoresize': { label: 'automatic storage increase', format: onOff },
    'settings.disk_autoresize_limit': { label: 'the storage increase limit (GB)' },
    'settings.disk_type': { label: 'the disk type' },
    'settings.deletion_protection_enabled': { label: 'deletion protection in Google Cloud', format: onOff },
    'settings.insights_config': { label: 'the Query Insights settings', plural: true },
    'settings.location_preference': { label: 'the zone' },
    'settings.password_validation_policy': { label: 'the password policy' },
    'settings.data_cache_config': { label: 'the data cache' },
    'settings.connector_enforcement': { label: 'connector enforcement' },
  },
  google_storage_bucket: {
    lifecycle_rule: { label: 'the lifecycle rules', plural: true },
    'versioning.enabled': { label: 'object versioning', format: onOff },
    versioning: { label: 'the versioning settings', plural: true },
    cors: { label: 'the CORS rules', plural: true },
    retention_policy: { label: 'the retention policy' },
    soft_delete_policy: { label: 'the soft delete policy' },
    public_access_prevention: { label: 'public access prevention' },
    uniform_bucket_level_access: { label: 'uniform bucket-level access', format: onOff },
    storage_class: { label: 'the default storage class' },
    autoclass: { label: 'the Autoclass settings', plural: true },
    website: { label: 'the website settings', plural: true },
    logging: { label: 'the access log settings', plural: true },
    encryption: { label: 'the encryption settings', plural: true },
    labels: { label: 'label', map: true },
  },
  google_secret_manager_secret: {
    labels: { label: 'label', map: true },
    annotations: { label: 'annotation', map: true },
    replication: { label: 'the replication settings', plural: true },
    rotation: { label: 'the rotation settings', plural: true },
    topics: { label: 'the notification topics', plural: true },
    version_aliases: { label: 'version alias', map: true },
    expire_time: { label: 'the expiry time' },
    ttl: { label: 'the time to live' },
    version_destroy_ttl: { label: 'the delayed destruction period' },
  },
  google_cloud_scheduler_job: {
    schedule: { label: 'the schedule' },
    time_zone: { label: 'the time zone' },
    paused: { label: 'pausing', format: onOff },
    attempt_deadline: { label: 'the attempt deadline' },
    retry_config: { label: 'the retry settings', plural: true },
    http_target: { label: 'the target', plural: false },
    description: { label: 'the description' },
  },
  google_service_account: {
    display_name: { label: 'the display name' },
    description: { label: 'the description' },
    disabled: { label: 'disabling', format: onOff },
  },
  google_pubsub_topic: {
    labels: { label: 'label', map: true },
    message_retention_duration: { label: 'how long the topic keeps messages' },
    kms_key_name: { label: 'the encryption key' },
    schema_settings: { label: 'the schema settings', plural: true },
    message_storage_policy: { label: 'the message storage regions', plural: true },
    ingestion_data_source_settings: { label: 'the import settings', plural: true },
    message_transforms: { label: 'the message transforms', plural: true },
  },
  google_pubsub_subscription: {
    labels: { label: 'label', map: true },
    ack_deadline_seconds: { label: 'the time to acknowledge a message (seconds)' },
    message_retention_duration: { label: 'how long messages are kept' },
    retain_acked_messages: { label: 'keeping acknowledged messages', format: onOff },
    expiration_policy: { label: 'the expiry when unused' },
    retry_policy: { label: 'the retry settings', plural: true },
    push_config: { label: 'the push settings', plural: true },
    dead_letter_policy: { label: 'the dead-letter topic' },
    filter: { label: 'the message filter' },
    enable_message_ordering: { label: 'message ordering', format: onOff },
    enable_exactly_once_delivery: { label: 'exactly-once delivery', format: onOff },
    bigquery_config: { label: 'the BigQuery export', plural: false },
    cloud_storage_config: { label: 'the Cloud Storage export', plural: false },
    message_transforms: { label: 'the message transforms', plural: true },
  },
  // The private run.app zone of calls to Internal services ("Calls to Internal services" in main.tf).
  google_dns_managed_zone: {
    labels: { label: 'label', map: true },
    description: { label: 'the description' },
    private_visibility_config: { label: 'the networks that use the zone', plural: true },
    dnssec_config: { label: 'the DNSSEC settings', plural: true },
    cloud_logging_config: { label: 'the query logging settings', plural: true },
  },
  google_dns_record_set: {
    rrdatas: { label: 'the record\'s addresses', plural: true },
    ttl: { label: 'the time to live' },
  },
  // Firewall rules of a service's domains (firewall.tf): rules edited or a policy detached in the Cloud Console are set back.
  google_compute_security_policy: {
    rule: { label: 'the firewall rules', plural: true },
    description: { label: 'the description' },
    labels: { label: 'label', map: true },
    adaptive_protection_config: { label: 'the adaptive protection settings', plural: true },
    advanced_options_config: { label: 'the advanced firewall options', plural: true },
  },
  google_compute_backend_service: {
    security_policy: { label: 'the firewall rules it uses', plural: true },
    // Caching on the service's domains (service-cdn.ts): turned on or off, or its policy edited, in the Cloud Console.
    enable_cdn: { label: 'caching on its domains', format: onOff },
    cdn_policy: { label: 'the caching settings', plural: true },
  },
  // Alerts (monitoring.tf): a policy turned off or edited in the Cloud Console is set back.
  google_monitoring_alert_policy: {
    user_labels: { label: 'label', map: true },
    enabled: { label: 'turning the alert on or off', format: onOff },
    display_name: { label: 'the alert\'s name' },
    conditions: { label: 'what the alert watches', plural: false, hideValues: true },
    notification_channels: { label: 'where the alert sends', plural: false, hideValues: true },
    documentation: { label: 'the alert\'s text', plural: false, hideValues: true },
    alert_strategy: { label: 'the alert\'s closing and repeat settings', plural: true },
    severity: { label: 'the severity' },
    combiner: { label: 'how its conditions combine' },
  },
  google_monitoring_uptime_check_config: {
    user_labels: { label: 'label', map: true },
    display_name: { label: 'the uptime check\'s name' },
    period: { label: 'how often it checks' },
    timeout: { label: 'how long it waits for an answer' },
    selected_regions: { label: 'where it checks from', plural: false, hideValues: true },
    http_check: { label: 'the request settings', plural: true },
    content_matchers: { label: 'the content checks', plural: true },
  },
  google_monitoring_notification_channel: {
    user_labels: { label: 'label', map: true },
    enabled: { label: 'turning the email address on or off', format: onOff },
    display_name: { label: 'the name' },
    labels: { label: 'the email address', plural: false, hideValues: true },
    description: { label: 'the description' },
  },
};

/** A value as a sentence shows it, on one line (a line break set outside Soldeck never starts a line of its own). */
function shown(value: Value): string {
  if (value === undefined || value === null || value === '') return 'not set';
  return oneLine(String(value));
}

/** Settings with no entry in SETTINGS and no plain name, counted: never shown by their internal path. */
function unnamedSettings(count: number): string {
  return count === 1 ? 'a setting Soldeck does not show by name was' : `${count} settings Soldeck does not show by name were`;
}

const isObject = (value: Value): value is Record<string, Value> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Unset in any form: null, an empty string, an empty list or an empty block. */
const isEmpty = (value: Value) => value === undefined || value === null || value === '' ||
  (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);
const canonical = (value: Value): string => JSON.stringify(value, (_key, item) =>
  isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

/**
 * Paths whose value differs between `a` and `b`. Lists compare as sets first (OpenTofu writes sets,
 * such as environment variables or database flags, as lists in any order); a key missing from `b`
 * or marked unknown is left out (OpenTofu only knows it after applying).
 */
function changedPaths(a: Value, b: Value, unknown: Value, path: Segment[], out: Segment[][]) {
  if (unknown === true || b === undefined) return;
  if (isEmpty(a) && isEmpty(b)) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length === b.length && a.map(canonical).sort().join('\n') === b.map(canonical).sort().join('\n')) return;
    if (a.length !== b.length) out.push(path);
    for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
      changedPaths(a[index], b[index], Array.isArray(unknown) ? unknown[index] : undefined, [...path, index], out);
    }
    return;
  }
  if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      changedPaths(a[key], b[key], isObject(unknown) ? unknown[key] : undefined, [...path, key], out);
    }
    return;
  }
  if (canonical(a) !== canonical(b)) out.push(path);
}

/** Conditions that only say how a zero is sent: the provider does not read them from Google Cloud. */
const SEND_IF_ZERO = /^send_.*_if_zero$/;
const firstBlock = (value: Value): Record<string, Value> => Array.isArray(value) && isObject(value[0]) ? value[0] : {};

/**
 * A bucket lifecycle rule as comparable text: what it does and which objects it matches. Left out:
 * conditions that are zero or empty, `with_state` "ANY" or empty (both mean any object), and the
 * `send_*_if_zero` flags. Real Cloud Storage answers make these differ for one and the same rule:
 * after an apply the provider stores `with_state` "" for a rule that did not set it, and the next
 * refresh reads "ANY"; and the state stores 0 both for a numeric condition that is 0 and for one
 * that is not set, so two rules that differ only there ("prefix tmp/, days since noncurrent 0" and
 * "prefix tmp/") read the same in a plan. A plan cannot see that difference; it is settled from Cloud
 * Storage's own answer before a kept rule is written back (resolveKeptRuleZeros in outside-settings.ts).
 */
function lifecycleRuleKey(rule: Value): string {
  const block = isObject(rule) ? rule : {};
  const action = firstBlock(block.action);
  const condition = firstBlock(block.condition);
  const kept = Object.entries(condition).filter(([field, value]) => !SEND_IF_ZERO.test(field) && !isEmpty(value) &&
    value !== 0 && value !== false && !(field === 'with_state' && value === 'ANY'));
  return canonical({ action: { type: action.type ?? null, storage_class: isEmpty(action.storage_class) ? null : action.storage_class },
    condition: Object.fromEntries(kept) });
}

/** A resource as it is compared: a bucket's lifecycle rules become their keys, in sorted order (their order does not matter). */
function comparable(type: string, value: Value): Value {
  if (type !== 'google_storage_bucket' || !isObject(value) || !Array.isArray(value.lifecycle_rule)) return value;
  return { ...value, lifecycle_rule: value.lifecycle_rule.map(lifecycleRuleKey).sort() };
}

/** Each key with how often it occurs. */
function counted(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/**
 * True when a plan sets back a bucket's lifecycle rules changed outside Soldeck: it leaves out a rule
 * added (or changed) outside Soldeck since the last apply, or writes again a rule removed outside
 * Soldeck. Rules are compared by what they do (`lifecycleRuleKey`), in any order. A rule of a kind
 * Soldeck sets that the person changes or removes in Soldeck is their own change, not named here.
 */
function lifecycleRulesSetBack(stored: Value, live: Value, planned: Value): boolean {
  const keys = (rules: Value) => (Array.isArray(rules) ? rules : []).map(lifecycleRuleKey);
  const was = counted(keys(stored));
  const now = counted(keys(live));
  const next = counted(keys(planned));
  for (const [key, count] of now) {
    if (count > (was.get(key) ?? 0) && (next.get(key) ?? 0) < count) return true;
  }
  for (const [key, count] of was) {
    if (count > (now.get(key) ?? 0) && (next.get(key) ?? 0) > (now.get(key) ?? 0)) return true;
  }
  return false;
}

const display = (path: readonly Segment[]) => path.filter(segment => typeof segment === 'string').join('.');
const within = (path: string, parent: string) => path === parent || path.startsWith(parent + '.');

function at(value: Value, path: readonly Segment[]): Value {
  let current = value;
  for (const segment of path) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string | number, Value>)[segment];
  }
  return current;
}

/** True when the value, or any value around it, is marked sensitive: it is never shown. */
function sensitive(mask: Value, path: readonly Segment[]) {
  let current = mask;
  for (const segment of path) {
    if (current === true) return true;
    if (current === null || current === undefined || typeof current !== 'object') return false;
    current = (current as Record<string | number, Value>)[segment];
  }
  return current === true || (current !== undefined && current !== null && typeof current === 'object' &&
    JSON.stringify(current).includes('true'));
}

function noise(type: string, path: string) {
  if (noiseAttribute(type, path)) return true;
  return [...SOLDECK_WRITES[type] ?? [], ...OUTPUT_ONLY[type] ?? []].some(parent => within(path, parent));
}

/**
 * The setting that names `path`: its own entry, or the nearest entry above it; else the plain name the
 * change preview uses for it (plan-setting-changes.ts FIELDS, words from setting-change-words.ts), so a
 * sentence never shows an internal path such as `settings.disk_size`.
 */
function settingFor(type: string, path: string): { key: string; setting: Setting } | null {
  const settings = SETTINGS[type] ?? {};
  let best: string | null = null;
  for (const key of Object.keys(settings)) {
    if (within(path, key) && (best === null || key.length > best.length)) best = key;
  }
  if (best !== null) return { key: best, setting: settings[best] };
  const plain = plainSettingFor(type, path);
  if (!plain) return null;
  return { key: plain.key, setting: { label: plain.label, format: plain.format, ...(plain.valuesHidden || !plain.exact ? { plural: false, hideValues: true } : {}) } };
}

const SCALAR = (value: Value) => value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value);
const shortEnough = (value: Value) => shown(value).length <= 200;

/** Variable name to its comparable entry (never shown). */
function envEntries(list: Value): Map<string, string> {
  const entries = new Map<string, string>();
  for (const variable of Array.isArray(list) ? list : []) {
    if (isObject(variable) && typeof variable.name === 'string') entries.set(variable.name, canonical(variable));
  }
  return entries;
}

function covers(paths: readonly { path: string; exact?: boolean }[] | undefined, path: string) {
  return (paths ?? []).some(entry => entry.exact ? entry.path === path : within(path, entry.path));
}

/**
 * Plain sentences naming every setting changed outside Soldeck that this plan sets back, and every
 * resource deleted outside Soldeck that it creates again. `covered` holds what the Service
 * sentences (service-env.ts) already name; `alreadyNamed` holds those sentences.
 */
export function describeOutsideChanges(
  view: PlanViewWithDrift, names: ReadonlyMap<string, string>, covered: CoveredPaths = new Map(),
  alreadyNamed: readonly string[] = [],
): string[] {
  const sentences: string[] = [];
  const add = (sentence: string) => {
    if (!sentences.includes(sentence) && !alreadyNamed.includes(sentence)) sentences.push(sentence);
  };
  const drift = new Map((view.resource_drift ?? []).filter(change => change.mode === 'managed')
    .map(change => [change.address, change]));
  for (const change of (view.resource_changes ?? []) as Change[]) {
    if (change.mode !== 'managed') continue;
    const outside = drift.get(change.address);
    if (!outside) continue;
    const actions = change.change.actions;
    const shownName = planResourceName(names, change.index, change.name ?? '');
    const resource = `${planResourceLabel(change.type, change.name)}${shownName ? ' ' + shownName : ''}`;

    // Deleted outside Soldeck, created again by this change.
    if (outside.change.actions.includes('delete') && actions.includes('create') && !outside.change.after) {
      add(`${resource} was deleted outside Soldeck. This change creates it again.`);
      continue;
    }
    if (!actions.includes('update') && !(actions.includes('create') && actions.includes('delete'))) continue;
    const { before, after } = change.change;
    if (!before || !after || !outside.change.before || !outside.change.after) continue;

    const drifted: Segment[][] = [];
    changedPaths(comparable(change.type, outside.change.before), comparable(change.type, outside.change.after), undefined, [], drifted);
    // A disk that grew by itself (automatic storage increase) was not changed by a person.
    const driftedPaths = drifted.map(display)
      .filter(path => !grewByItself(change.type, path, outside.change.before, outside.change.after));
    if (!driftedPaths.length) continue;
    const planned: Segment[][] = [];
    changedPaths(before, after, change.change.after_unknown, [], planned);
    // A bucket's lifecycle rules are a list in any order, compared rule by rule (lifecycleRulesSetBack).
    const rulesByWhatTheyDo = change.type === 'google_storage_bucket';
    const rulesSetBack = rulesByWhatTheyDo && !covers(covered.get(change.address), 'lifecycle_rule') &&
      lifecycleRulesSetBack(at(outside.change.before, ['lifecycle_rule']), at(outside.change.after, ['lifecycle_rule']),
        at(after, ['lifecycle_rule']));

    // Each setting once, in plan order: the attribute paths that both changed outside and are set back.
    const groups = new Map<string, { setting: Setting | null; key: string; paths: Segment[][] }>();
    for (const segments of planned) {
      const path = display(segments);
      if (!path || noise(change.type, path) || covers(covered.get(change.address), path)) continue;
      if (rulesByWhatTheyDo && within(path, 'lifecycle_rule')) {
        if (rulesSetBack) groups.set('lifecycle_rule', { setting: SETTINGS.google_storage_bucket.lifecycle_rule, key: 'lifecycle_rule', paths: [['lifecycle_rule']] });
        continue;
      }
      if (!driftedPaths.some(other => within(path, other) || within(other, path))) continue;
      const found = settingFor(change.type, path);
      const key = found?.setting.map && path !== found.key ? `${found.key}.${path.slice(found.key.length + 1).split('.')[0]}`
        : found ? found.key : path;
      const group = groups.get(key) ?? { setting: found?.setting ?? null, key, paths: [] };
      group.paths.push(segments);
      groups.set(key, group);
    }

    // Settings with no name at all are counted in one sentence, never shown by their internal path.
    const unnamed = [...groups.values()].filter(group => !group.setting).length;
    if (unnamed) {
      add(`${resource}: ${unnamedSettings(unnamed)} changed outside Soldeck. ` +
        `This change sets ${unnamed === 1 ? 'it' : 'them'} back to what Soldeck has saved.`);
    }
    for (const { setting, key, paths } of groups.values()) {
      if (!setting) continue;
      const first = paths[0];
      const hidden = sensitive(change.change.before_sensitive, first) || sensitive(change.change.after_sensitive, first);
      if (setting?.env) {
        const parent = first.slice(0, first.findIndex((segment, index) => display(first.slice(0, index + 1)) === key) + 1);
        const was = envEntries(at(before, parent));
        const now = envEntries(at(after, parent));
        const removed = [...was.keys()].filter(name => !now.has(name));
        const reset = [...now.keys()].filter(name => was.has(name) && was.get(name) !== now.get(name));
        const back = [...now.keys()].filter(name => !was.has(name));
        if (removed.length) {
          add(`${resource}: removes the ${removed.length === 1 ? 'variable' : 'variables'} ${removed.join(', ')}, set outside Soldeck.`);
        }
        if (reset.length) {
          add(`${resource}: the ${reset.length === 1 ? 'variable' : 'variables'} ${reset.join(', ')} ` +
            `${reset.length === 1 ? 'was' : 'were'} changed outside Soldeck. This change sets ${reset.length === 1 ? 'it' : 'them'} ` +
            'back to the value saved in Soldeck.');
        }
        if (back.length) {
          add(`${resource}: the ${back.length === 1 ? 'variable' : 'variables'} ${back.join(', ')} ` +
            `${back.length === 1 ? 'was' : 'were'} removed outside Soldeck. This change sets ${back.length === 1 ? 'it' : 'them'} again.`);
        }
        continue;
      }
      const wholeMap = setting?.map === true && settingFor(change.type, key)?.key === key;
      const plural = setting?.plural === true || wholeMap;
      const label = wholeMap ? `the ${setting.label}${setting.label.endsWith('s') ? 'es' : 's'}` : setting.map ? `the ${setting.label} ${key.split('.').pop()}` : setting.label;
      const exact = display(first) === key;
      const live = at(before, first);
      const planned = at(after, first);
      if (!setting.hideValues && !hidden && exact && paths.length === 1 && !plural && SCALAR(live) && SCALAR(planned) &&
          shortEnough(live) && shortEnough(planned)) {
        const format = setting?.format ?? shown;
        add(`${resource}: ${label} is ${format(live)} in Google Cloud, changed outside Soldeck. This change sets it to ${format(planned)}.`);
      } else {
        add(`${resource}: ${label} ${plural ? 'were' : 'was'} changed outside Soldeck. ` +
          `This change sets ${plural ? 'them' : 'it'} back to what Soldeck has saved.`);
      }
    }
  }
  return sentences;
}

/**
 * The plan with the firewall rules Soldeck itself wrote taken out of `resource_drift`. When an apply
 * that changed a firewall policy fails, OpenTofu's records keep the rules that apply tried while
 * Google still has the ones before it; the refresh then reads that difference as drift. Rules in
 * Google that are the firewall of the service's last applied spec, or of an apply that did not finish
 * (`owned`), were set by Soldeck, not outside it: they are neither named as an outside change nor left
 * out of the preview's own "Firewall rules: A → B" line. Every other attribute of the policy is
 * compared as before. A load balancer backend's caching (`enable_cdn`, `cdn_policy`) is taken out the
 * same way, when Google has the caching of such a spec.
 */
export function withoutOwnFirewallDrift<T extends TofuPlanView>(view: T, owned: readonly PlannedResource[]): T {
  const drift = (view as PlanViewWithDrift).resource_drift;
  if (!drift?.length) return view;
  let changed = false;
  const next = drift.map(change => {
    const { before, after } = change.change;
    if (change.type === 'google_compute_backend_service' && isObject(before) && isObject(after)) {
      const live = cdnWordsFromBackend(after);
      const own = owned.some(resource => resource.id === change.index && resource.resourceType === 'service'
        && live === (serviceCdn(resource.spec) ? cdnSummary(serviceCdn(resource.spec)!) : null));
      if (!own || live === cdnWordsFromBackend(before)) return change;
      changed = true;
      return { ...change, change: { ...change.change, after: { ...after, enable_cdn: before.enable_cdn, cdn_policy: before.cdn_policy } } };
    }
    if (change.type !== 'google_compute_security_policy' || !isObject(before) || !isObject(after)) return change;
    const live = firewallFromPolicyRules(after.rule);
    const own = owned.some(resource => resource.id === change.index && resource.resourceType === 'service'
      && live !== null && serviceFirewall(resource.spec) !== null && firewallWords(serviceFirewall(resource.spec)!) === firewallWords(live));
    if (!own) return change;
    changed = true;
    return { ...change, change: { ...change.change, after: { ...after, rule: before.rule } } };
  });
  return changed ? { ...view, resource_drift: next } : view;
}

/**
 * Resources whose live settings differ between the preview (`saved`, made earlier from the same
 * configuration) and a plan made now: someone changed them in Google Cloud after the preview was
 * made, so applying the saved preview would undo or remove what they did without naming it. Output-
 * only fields and what Soldeck itself writes outside OpenTofu (deploys, traffic) are not compared.
 * Returns each resource's label and name, in plan order.
 *
 * `unread`: the preview was made without reading Google Cloud (`tofu plan -refresh=false`, an API
 * its resources need was off), from what OpenTofu stored at Soldeck's last apply. Then what Soldeck
 * writes outside OpenTofu is compared too: OpenTofu ignores a Job's or Service's image, a Service's
 * traffic and a Database's activation policy and labels, so it plans the value it has, which for an
 * unread preview is the stored one (the image of the last structural apply, a database that was
 * running then). What each resource would be set to (`after`) and what the plan does to it are
 * compared as well, so the saved plan is applied only when it is exactly what a plan made now would do.
 */
export function changedSincePreview(saved: TofuPlanView, now: TofuPlanView, unread = false): string[] {
  const managed = (view: TofuPlanView) => new Map(((view.resource_changes ?? []) as Change[])
    .filter(change => change.mode === 'managed').map(change => [change.address, change]));
  const before = managed(saved);
  const after = managed(now);
  const names = planNameMap([], saved);
  const changed: string[] = [];
  const ignored = (type: string, path: string) => unread
    ? noiseAttribute(type, path) || (OUTPUT_ONLY[type] ?? []).some(parent => within(path, parent))
    : noise(type, path);
  for (const address of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(address);
    const current = after.get(address);
    const change = previous ?? current!;
    let differs = !previous || !current;
    if (!differs) {
      const paths: Segment[][] = [];
      changedPaths(comparable(change.type, previous!.change.before ?? null), comparable(change.type, current!.change.before ?? null), undefined, [], paths);
      if (unread) {
        changedPaths(comparable(change.type, previous!.change.after ?? null), comparable(change.type, current!.change.after ?? null),
          current!.change.after_unknown, [], paths);
        differs = previous!.change.actions.join(',') !== current!.change.actions.join(',');
      }
      differs ||= paths.some(path => !ignored(change.type, display(path)));
    }
    if (!differs) continue;
    const shownName = planResourceName(names, change.index, change.name ?? '');
    const label = `${planResourceLabel(change.type, change.name)}${shownName ? ' ' + shownName : ''}`;
    if (!changed.includes(label)) changed.push(label);
  }
  return changed;
}

/** What a plan is compared with to find what an earlier change that did not finish left behind. */
export interface UnfinishedChangeContext {
  /** Ids of the resources this plan configures. */
  planned: ReadonlySet<string>;
  /** Ids of the resources with settings Soldeck applied successfully. */
  applied: ReadonlySet<string>;
  /** Id to resource kind (`job`, `bucket`) of the resources an apply tried to set and did not finish. */
  attempted: ReadonlyMap<string, string>;
  /** The resource this change is for, and whether the change deletes it. */
  target: { id: string; destroy: boolean };
  /** What the Service sentences (service-env.ts) already name. */
  covered?: CoveredPaths;
  /**
   * The same plan with the settings each unfinished change tried (`attempted`, except the resource
   * this change is for) in place of the last successful ones: what Google Cloud would hold had those
   * changes finished. 'unavailable' when that plan could not be made. Left out when there is no such
   * change.
   */
  attemptedPlan?: PlanViewWithDrift | 'unavailable';
}

const RESOURCE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const KIND_LABELS: Record<string, string> = {
  service: 'Service', job: 'Job', database: 'Database', secret: 'Secret', bucket: 'Bucket', topic: 'Topic', alert: 'Alert',
};

function listed(items: readonly string[]) {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The sentence when Soldeck could not make the plan of what the unfinished changes tried. */
export const UNFINISHED_CHANGES_UNKNOWN = 'An earlier change that did not finish may have left pieces or settings in Google Cloud that this change ' +
  'deletes or sets back, and Soldeck could not work out which. Check the plan below before you approve it.';

/**
 * Plain sentences for what this plan does to what an earlier change that failed, stopped or was
 * abandoned left in Google Cloud. Neither is a change made outside Soldeck, so `resource_drift`
 * does not show them. Two sources:
 * - A resource Soldeck never finished making (no successful apply) and that this plan does not
 *   configure: every piece of it this plan deletes was made by such a change.
 * - Every other piece and setting: the plan is compared with `attemptedPlan`, the plan of what the
 *   unfinished changes tried. A piece this plan deletes that the attempt keeps, a piece it makes
 *   that the attempt removes, a piece it replaces that the attempt does not, and a setting it
 *   changes from exactly the value the attempt sets, are what such a change wrote. Anything this
 *   plan changes that the attempt changes the same way (the person's own edit, a binding added to
 *   another resource) is not named.
 * Each sentence says how to keep what the earlier change made: discard this change and save that
 * resource again in Soldeck. A plan with any of these waits for approval in every environment
 * (`UNFINISHED_CHANGES_REVIEW_NOTE`).
 */
export function describeUnfinishedChanges(
  view: PlanViewWithDrift, names: ReadonlyMap<string, string>, context: UnfinishedChangeContext,
  alreadyNamed: readonly string[] = [],
): string[] {
  const sentences: string[] = [];
  const add = (sentence: string) => {
    if (!sentences.includes(sentence) && !alreadyNamed.includes(sentence)) sentences.push(sentence);
  };
  const attemptedIds = [...context.attempted.keys()].filter(id => id !== context.target.id);
  const label = (id: string | undefined) => {
    const name = id ? names.get(id) : undefined;
    return id && name ? `${KIND_LABELS[context.attempted.get(id) ?? ''] ?? 'the resource'} ${name}` : null;
  };
  // Whose unfinished change a piece belongs to: the id in its key, or the only such change there is.
  const ownerOf = (ids: readonly string[]) => ids.find(id => attemptedIds.includes(id)) ?? (attemptedIds.length === 1 ? attemptedIds[0] : undefined);
  const keepAdvice = (owner: string | null, what: string) =>
    owner ? ` To keep ${what}, discard this change and save ${owner} again in Soldeck.` : '';
  const attemptedPlan = context.attemptedPlan === 'unavailable' ? null : context.attemptedPlan;
  if (context.attemptedPlan === 'unavailable' && attemptedIds.length) add(UNFINISHED_CHANGES_UNKNOWN);
  const tried = new Map(((attemptedPlan?.resource_changes ?? []) as Change[]).filter(change => change.mode === 'managed')
    .map(change => [change.address, change]));
  const drift = new Map((view.resource_drift ?? []).filter(change => change.mode === 'managed')
    .map(change => [change.address, change]));
  const neverMade = new Map<string, string[]>();
  const deleted = new Map<string, string[]>();
  for (const change of (view.resource_changes ?? []) as Change[]) {
    if (change.mode !== 'managed') continue;
    const ids: string[] = typeof change.index === 'string' ? change.index.match(RESOURCE_ID) ?? [] : [];
    const actions = change.change.actions;
    const shownName = planResourceName(names, change.index, change.name ?? '');
    const resource = `${planResourceLabel(change.type, change.name)}${shownName ? ' ' + shownName : ''}`;
    const attempt = tried.get(change.address);
    const deletes = actions.includes('delete') && !actions.includes('create');
    // Deleting what this change is for is what was asked.
    if (deletes && context.target.destroy && ids.includes(context.target.id)) continue;
    const unmade = ids.find(id => !context.planned.has(id) && !context.applied.has(id));
    if (deletes && unmade) {
      neverMade.set(unmade, [...neverMade.get(unmade) ?? [], resource]);
      continue;
    }
    if (!attemptedPlan) continue;
    const owner = ownerOf(ids);
    if (deletes) {
      // The attempt keeps this piece: an unfinished change made it.
      if (attempt?.change.after) deleted.set(owner ?? '', [...deleted.get(owner ?? '') ?? [], resource]);
      continue;
    }
    if (actions.includes('create') && actions.includes('delete')) {
      const replaced = attempt?.change.actions;
      if (attempt?.change.after && !(replaced?.includes('create') && replaced.includes('delete'))) {
        add(`This change replaces ${resource} (deletes it and makes it again) to set back what an earlier change that did not finish set` +
          `${label(owner) ? ` for ${label(owner)}` : ''}.${keepAdvice(label(owner), 'what the earlier change set')}`);
      }
      continue;
    }
    if (actions.includes('create')) {
      // The attempt has no such piece (it deletes it, or it is in neither its settings nor the records):
      // an unfinished change removed it, and this plan makes it again.
      if (!attempt?.change.after) {
        add(`This change makes ${resource} again in Google Cloud. An earlier change that did not finish removed it` +
          `${label(owner) ? ` for ${label(owner)}` : ''}, and Soldeck's last successful change has it.${keepAdvice(label(owner), 'it removed')}`);
      }
      continue;
    }
    if (!actions.includes('update')) continue;
    const { before, after } = change.change;
    const goal = attempt?.change.after;
    if (!before || !after || !goal) continue;
    const outside = drift.get(change.address);
    const drifted: Segment[][] = [];
    if (outside?.change.before && outside.change.after) {
      changedPaths(comparable(change.type, outside.change.before), comparable(change.type, outside.change.after), undefined, [], drifted);
    }
    const driftedPaths = drifted.map(display);
    const planned: Segment[][] = [];
    changedPaths(comparable(change.type, before), comparable(change.type, after), change.change.after_unknown, [], planned);
    const live = comparable(change.type, before);
    const wanted = comparable(change.type, goal);
    const groups = new Map<string, { setting: Setting | null; paths: Segment[][] }>();
    for (const segments of planned) {
      const path = display(segments);
      // A setting changed outside Soldeck is named by describeOutsideChanges. A setting is the
      // unfinished change's only when Google Cloud holds exactly what that change set.
      if (!path || noise(change.type, path) || covers(context.covered?.get(change.address), path) ||
          driftedPaths.some(other => within(path, other) || within(other, path)) ||
          canonical(at(live, segments) ?? null) !== canonical(at(wanted, segments) ?? null)) continue;
      const found = settingFor(change.type, path);
      const key = found?.setting.map && path !== found.key ? `${found.key}.${path.slice(found.key.length + 1).split('.')[0]}`
        : found ? found.key : path;
      const group = groups.get(key) ?? { setting: found?.setting ?? null, paths: [] };
      group.paths.push(segments);
      groups.set(key, group);
    }
    const keep = keepAdvice(label(owner), 'what the earlier change set').trim();
    const unnamed = [...groups.values()].filter(group => !group.setting).length;
    if (unnamed) {
      add(`${resource}: ${unnamedSettings(unnamed)} set by an earlier change that did not finish. ` +
        `This change sets ${unnamed === 1 ? 'it' : 'them'} back to Soldeck's last successful change.${keep ? ` ${keep}` : ''}`);
    }
    for (const [key, { setting, paths }] of groups) {
      if (!setting) continue;
      const first = paths[0];
      const hidden = setting?.env === true || sensitive(change.change.before_sensitive, first) || sensitive(change.change.after_sensitive, first);
      const wholeMap = setting?.map === true && settingFor(change.type, key)?.key === key;
      const plural = setting?.plural === true || setting?.env === true || wholeMap;
      const named = wholeMap ? `the ${setting.label}${setting.label.endsWith('s') ? 'es' : 's'}` : setting.map ? `the ${setting.label} ${key.split('.').pop()}` : setting.label;
      const now = at(before, first);
      const next = at(after, first);
      if (!setting.hideValues && !hidden && display(first) === key && paths.length === 1 && !plural && SCALAR(now) && SCALAR(next) &&
          shortEnough(now) && shortEnough(next)) {
        const format = setting?.format ?? shown;
        add(`${resource}: ${named} is ${format(now)} in Google Cloud, set by an earlier change that did not finish. ` +
          `This change sets it back to ${format(next)}, the value of Soldeck's last successful change.${keep ? ` ${keep}` : ''}`);
      } else {
        add(`${resource}: ${named} ${plural ? 'were' : 'was'} set by an earlier change that did not finish. ` +
          `This change sets ${plural ? 'them' : 'it'} back to Soldeck's last successful change.${keep ? ` ${keep}` : ''}`);
      }
    }
  }
  for (const [owner, pieces] of deleted) {
    const who = label(owner || undefined);
    add(`This change deletes ${listed(pieces)} from Google Cloud. An earlier change that did not finish made ` +
      `${pieces.length === 1 ? 'it' : 'them'}${who ? ` for ${who}` : ''}, and Soldeck's last successful change does not have ` +
      `${pieces.length === 1 ? 'it' : 'them'}.${keepAdvice(who, pieces.length === 1 ? 'it' : 'them')}`);
  }
  for (const [owner, pieces] of neverMade) {
    const who = label(owner);
    const what = who ?? 'a resource Soldeck no longer lists';
    add(`This change deletes ${listed(pieces)} from Google Cloud. An earlier change that did not finish made ` +
      `${pieces.length === 1 ? 'it' : 'them'} for ${what}, which Soldeck never finished making, so nothing of it is kept.` +
      `${keepAdvice(who, pieces.length === 1 ? 'it' : 'them')}`);
  }
  return sentences;
}
