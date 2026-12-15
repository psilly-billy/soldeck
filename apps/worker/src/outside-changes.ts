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
};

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
    ingress: { label: 'ingress' },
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
};

function shown(value: Value): string {
  if (value === undefined || value === null || value === '') return 'not set';
  return String(value);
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
  if (NOISE_ATTRIBUTES.has(path.split('.')[0]!)) return true;
  return [...SOLDECK_WRITES[type] ?? [], ...OUTPUT_ONLY[type] ?? []].some(parent => within(path, parent));
}

/** The setting that names `path`: its own entry, or the nearest entry above it. */
function settingFor(type: string, path: string): { key: string; setting: Setting } | null {
  const settings = SETTINGS[type] ?? {};
  let best: string | null = null;
  for (const key of Object.keys(settings)) {
    if (within(path, key) && (best === null || key.length > best.length)) best = key;
  }
  return best === null ? null : { key: best, setting: settings[best] };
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
    changedPaths(outside.change.before, outside.change.after, undefined, [], drifted);
    if (!drifted.length) continue;
    const driftedPaths = drifted.map(display);
    const planned: Segment[][] = [];
    changedPaths(before, after, change.change.after_unknown, [], planned);

    // Each setting once, in plan order: the attribute paths that both changed outside and are set back.
    const groups = new Map<string, { setting: Setting | null; key: string; paths: Segment[][] }>();
    for (const segments of planned) {
      const path = display(segments);
      if (!path || noise(change.type, path) || covers(covered.get(change.address), path)) continue;
      if (!driftedPaths.some(other => within(path, other) || within(other, path))) continue;
      const found = settingFor(change.type, path);
      const key = found?.setting.map && path !== found.key ? `${found.key}.${path.slice(found.key.length + 1).split('.')[0]}`
        : found ? found.key : path;
      const group = groups.get(key) ?? { setting: found?.setting ?? null, key, paths: [] };
      group.paths.push(segments);
      groups.set(key, group);
    }

    for (const { setting, key, paths } of groups.values()) {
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
      const label = !setting ? `the setting ${key}`
        : wholeMap ? `the ${setting.label}${setting.label.endsWith('s') ? 'es' : 's'}` : setting.map ? `the ${setting.label} ${key.split('.').pop()}` : setting.label;
      const exact = display(first) === key;
      const live = at(before, first);
      const planned = at(after, first);
      if (!hidden && exact && paths.length === 1 && !plural && SCALAR(live) && SCALAR(planned) &&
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
    ? NOISE_ATTRIBUTES.has(path.split('.')[0]!) || (OUTPUT_ONLY[type] ?? []).some(parent => within(path, parent))
    : noise(type, path);
  for (const address of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(address);
    const current = after.get(address);
    const change = previous ?? current!;
    let differs = !previous || !current;
    if (!differs) {
      const paths: Segment[][] = [];
      changedPaths(previous!.change.before ?? null, current!.change.before ?? null, undefined, [], paths);
      if (unread) {
        changedPaths(previous!.change.after ?? null, current!.change.after ?? null, current!.change.after_unknown, [], paths);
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
