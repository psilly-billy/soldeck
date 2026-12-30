/**
 * Settings set outside Soldeck (Cloud Console, gcloud) on Jobs, Databases and Buckets, kept the way a
 * Service keeps its variables set outside Soldeck (service-env.ts).
 *
 * The rule, per kind: Soldeck manages only what it sets now, set at its last successful apply, or
 * tried to set in an apply since then that failed, was stopped or was abandoned (`owned`: the last
 * applied specs and those attempted specs). A setting such an apply may have written is Soldeck's,
 * so taking it out in Soldeck removes it, instead of it being kept as if someone else had set it.
 * - A Job's variables: the plain variables listed on the Job in Soldeck, the variables it injects for
 *   Secrets bound to the Job, the paths of the topics and subscriptions it uses (topics.ts), and
 *   SOLDECK_EXTERNAL_DATABASES. Every other variable is kept.
 * - A Database's flags (and each read replica's): the flags Soldeck sets (its custom flags, IAM
 *   login, maximum connections, slow query logging, statement tracking), by flag name. Every other
 *   flag is kept.
 * - A Bucket's lifecycle rules: Soldeck sets two kinds, "delete objects after N days" and "keep N
 *   noncurrent versions". A live rule of a kind Soldeck sets is Soldeck's; every other rule is kept.
 *
 * Where the values come from: the first plan is given what was kept at Soldeck's last apply (read
 * from OpenTofu's state, no Google Cloud call). OpenTofu refreshes every resource from Google Cloud
 * before it plans, so that plan's `before` holds each live Job, instance and Bucket it updates. Only
 * when the live values differ from what the first plan was given does the runner pass the live ones
 * back (`kept_env`, `kept_flags`, `replica_kept_flags`, `kept_lifecycle_rules` in the OpenTofu module)
 * and plan again; the saved plan keeps them. Taking over is done in Soldeck: set a variable or flag of the same name, or a rule of the
 * same kind, and from then on Soldeck manages it.
 */
import { databaseEngine, iamAuthenticationFlag, type BucketSpec, type DatabaseSpec, type JobSpec, type PlannedResource, type WorkloadEnvVar } from '@soldeck/core';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { secretEnvNamesFor, topicEnvNamesFor, type LiveEnvVar } from './service-env';

/** A lifecycle rule as the OpenTofu module takes it; only the conditions that are set. */
export interface KeptLifecycleRule {
  action: { type: string; storage_class?: string };
  condition: Record<string, string | number | boolean | string[]>;
}

/** Specs on their way to OpenTofu, with what is kept from outside Soldeck. Never stored. */
export type PlannedJobSpec = JobSpec & { keptEnv?: LiveEnvVar[] };
export type PlannedDatabaseSpec = DatabaseSpec & {
  keptFlags?: Record<string, string>;
  /** By replica name. */
  keptReplicaFlags?: Record<string, Record<string, string>>;
};
export type PlannedBucketSpec = BucketSpec & { keptLifecycleRules?: KeptLifecycleRule[] };

type Block = Record<string, unknown>;
const isBlock = (value: unknown): value is Block => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const first = (value: unknown): Block | undefined => Array.isArray(value) && isBlock(value[0]) ? value[0] : undefined;
const blocks = (value: unknown): Block[] => Array.isArray(value) ? value.filter(isBlock) : [];

/** The condition fields of a lifecycle rule in provider google 7.21, as the module takes them. */
const CONDITION_FIELDS = [
  'age', 'created_before', 'custom_time_before', 'days_since_custom_time', 'days_since_noncurrent_time', 'matches_prefix',
  'matches_storage_class', 'matches_suffix', 'noncurrent_time_before', 'num_newer_versions', 'send_age_if_zero',
  'send_days_since_custom_time_if_zero', 'send_days_since_noncurrent_time_if_zero', 'send_num_newer_versions_if_zero', 'with_state',
] as const;
/** Conditions that only say how a zero is sent; they do not change which objects a rule matches. */
const SEND_FIELDS = new Set(['send_age_if_zero', 'send_days_since_custom_time_if_zero', 'send_days_since_noncurrent_time_if_zero',
  'send_num_newer_versions_if_zero']);

/** The live resource (refreshed `before`) of every managed resource a plan updates, by address. */
export function liveByAddress(view: TofuPlanView): Map<string, Block> {
  const live = new Map<string, Block>();
  for (const change of view.resource_changes ?? []) {
    if (change.mode !== 'managed' || !change.change.actions.includes('update')) continue;
    if (isBlock(change.change.before)) live.set(change.address, change.change.before);
  }
  return live;
}

const names = (env: readonly WorkloadEnvVar[] | undefined) => (env ?? []).map(variable => variable.name);
/** Every spec of resource `id` in `owned`: the last applied one and those of later applies that did not finish. */
function ownedSpecs<T extends PlannedResource['resourceType']>(owned: readonly PlannedResource[], id: string, type: T) {
  return owned.filter(resource => resource.id === id && resource.resourceType === type)
    .map(resource => resource.spec as Extract<PlannedResource, { resourceType: T }>['spec']);
}

/** A Job's live variables (first container) from plan JSON, as LiveEnvVar. */
function jobEnv(job: Block): LiveEnvVar[] {
  const container = first(first(first(job.template)?.template)?.containers);
  return blocks(container?.env).flatMap((variable): LiveEnvVar[] => {
    if (typeof variable.name !== 'string' || !variable.name) return [];
    const ref = first(first(variable.value_source)?.secret_key_ref);
    if (ref && typeof ref.secret === 'string' && ref.secret) {
      return [{ name: variable.name, secret: ref.secret, ...(typeof ref.version === 'string' && ref.version ? { version: ref.version } : {}) }];
    }
    return [{ name: variable.name, value: typeof variable.value === 'string' ? variable.value : '' }];
  });
}

/**
 * Each Service's variables as OpenTofu stored them at Soldeck's last apply (`stored`: the state's
 * values by address), for when the live ones cannot be read (the Cloud Run API is off). By service id.
 */
export function storedServiceEnv(stored: ReadonlyMap<string, Block>, resources: readonly PlannedResource[]): Map<string, LiveEnvVar[]> {
  const env = new Map<string, LiveEnvVar[]>();
  for (const resource of resources) {
    if (resource.resourceType !== 'service') continue;
    const service = stored.get(`google_cloud_run_v2_service.services["${resource.id}"]`);
    // A Service has one template level where a Job has two; jobEnv reads the innermost.
    if (service) env.set(resource.id, jobEnv({ template: [{ template: service.template }] }));
  }
  return env;
}

/** The flag names Soldeck sets for a database spec (the module's `database_flags` merge). */
export function soldeckFlagNames(spec: DatabaseSpec | undefined): string[] {
  if (!spec) return [];
  return [
    ...Object.keys(spec.databaseFlags ?? {}),
    ...(spec.iamAuthEnabled ? [iamAuthenticationFlag(databaseEngine(spec))] : []),
    ...(spec.maxConnections === undefined || spec.maxConnections === null ? [] : ['max_connections']),
    ...(spec.logMinDurationMs === undefined || spec.logMinDurationMs === null ? [] : ['log_min_duration_statement']),
    ...(spec.pgStatStatements === undefined || spec.pgStatStatements === null ? [] : ['pg_stat_statements.track']),
  ];
}

/** Live flags of an instance from plan JSON, by name. */
function liveFlags(instance: Block | undefined): Map<string, string> {
  const flags = new Map<string, string>();
  for (const flag of blocks(first(instance?.settings)?.database_flags)) {
    if (typeof flag.name === 'string' && flag.name) flags.set(flag.name, typeof flag.value === 'string' ? flag.value : String(flag.value ?? ''));
  }
  return flags;
}

function keptFlags(instance: Block | undefined, soldeck: ReadonlySet<string>): Record<string, string> | null {
  const kept = [...liveFlags(instance)].filter(([name]) => !soldeck.has(name));
  return kept.length ? Object.fromEntries(kept) : null;
}

const unset = (value: unknown) => value === undefined || value === null || value === '' || value === 0 || value === false ||
  (Array.isArray(value) && value.length === 0);

/**
 * The kind of Soldeck rule a live lifecycle rule is, or null when it is no rule Soldeck sets:
 * "delete after N days" is Delete with only an age; "keep N noncurrent versions" is Delete with only
 * a number of newer versions, for noncurrent (ARCHIVED) objects.
 */
export function soldeckRuleKind(rule: Block): 'deleteAfterDays' | 'noncurrentVersionsToKeep' | null {
  const action = first(rule.action);
  const condition = first(rule.condition) ?? {};
  if (action?.type !== 'Delete' || !unset(action.storage_class)) return null;
  const others = (allowed: string[]) => CONDITION_FIELDS.every(field => allowed.includes(field) || SEND_FIELDS.has(field) || unset(condition[field]));
  if (typeof condition.age === 'number' && condition.age > 0 && ['', 'ANY', null, undefined].includes(condition.with_state as string) &&
      others(['age', 'with_state'])) return 'deleteAfterDays';
  if (typeof condition.num_newer_versions === 'number' && condition.num_newer_versions > 0 && condition.with_state === 'ARCHIVED' &&
      others(['num_newer_versions', 'with_state'])) return 'noncurrentVersionsToKeep';
  return null;
}

/**
 * True when a lifecycle rule has no condition the provider is sure to send: every condition is zero
 * or empty (for example "age 0 days", the console's way to act on every object at once), and no
 * `send_*_if_zero` asks for the zero to be sent. Such a rule cannot be written back reliably: the
 * provider leaves a zero out of the request unless its `send_*_if_zero` is true, and it does not read
 * those flags from Google Cloud, so the rule could reach Cloud Storage with no condition at all, which
 * Cloud Storage refuses. It is kept only while the bucket's lifecycle rules are not written.
 */
export function sendsNoCondition(rule: KeptLifecycleRule): boolean {
  const condition = rule.condition;
  if ([...SEND_FIELDS].some(field => condition[field] === true)) return false;
  return CONDITION_FIELDS.every(field => SEND_FIELDS.has(field) || unset(condition[field]) ||
    (field === 'with_state' && condition[field] === 'ANY'));
}

/** A live lifecycle rule as the module takes it: the action, and every condition that is set. */
function asKeptRule(rule: Block): KeptLifecycleRule | null {
  const action = first(rule.action);
  if (!action || typeof action.type !== 'string' || !action.type) return null;
  const condition = first(rule.condition) ?? {};
  const kept: KeptLifecycleRule['condition'] = {};
  for (const field of CONDITION_FIELDS) {
    const value = condition[field];
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') kept[field] = value;
    else if (Array.isArray(value) && value.every(item => typeof item === 'string')) kept[field] = [...value] as string[];
  }
  return {
    action: { type: action.type, ...(typeof action.storage_class === 'string' && action.storage_class ? { storage_class: action.storage_class } : {}) },
    condition: kept,
  };
}

/**
 * Adds to each Job, Database and Bucket what was set on it outside Soldeck, read from `values`: a
 * plan (OpenTofu's refreshed live values of what it updates) or the values by address (the stored
 * state). `owned` holds the specs that make a setting Soldeck's (see the top of this file). Returns
 * null when nothing set outside Soldeck is found.
 */
export function keepOutsideSettings(
  values: TofuPlanView | ReadonlyMap<string, Block>, resources: readonly PlannedResource[], owned: readonly PlannedResource[],
): PlannedResource[] | null {
  const live = values instanceof Map ? values : liveByAddress(values as TofuPlanView);
  if (!live.size) return null;
  const applied = owned;
  let changed = false;
  const next = resources.map((resource): PlannedResource => {
    switch (resource.resourceType) {
      case 'job': {
        const job = live.get(`google_cloud_run_v2_job.jobs["${resource.id}"]`);
        if (!job) return resource;
        const secrets = secretEnvNamesFor(resource.spec.name, resources, applied);
        const soldeck = new Set([...names(resource.spec.env), ...ownedSpecs(applied, resource.id, 'job').flatMap(spec => names(spec.env)),
          ...topicEnvNamesFor(resource.spec.name, resources, applied).keys(), 'SOLDECK_EXTERNAL_DATABASES']);
        const seen = new Set<string>();
        const kept = jobEnv(job).filter(variable => {
          if (soldeck.has(variable.name) || secrets.has(variable.name) || seen.has(variable.name)) return false;
          seen.add(variable.name);
          return true;
        });
        if (!kept.length) return resource;
        changed = true;
        const spec: PlannedJobSpec = { ...resource.spec, keptEnv: kept };
        return { ...resource, spec };
      }
      case 'database': {
        const soldeck = new Set([...soldeckFlagNames(resource.spec), ...ownedSpecs(applied, resource.id, 'database').flatMap(soldeckFlagNames)]);
        const primary = keptFlags(live.get(`google_sql_database_instance.databases["${resource.id}"]`), soldeck);
        const replicas = Object.fromEntries((resource.spec.readReplicas ?? []).flatMap(replica => {
          const flags = keptFlags(live.get(`google_sql_database_instance.read_replicas["${resource.id}/${replica.name}"]`), soldeck);
          return flags ? [[replica.name, flags]] : [];
        }));
        if (!primary && !Object.keys(replicas).length) return resource;
        changed = true;
        const spec: PlannedDatabaseSpec = {
          ...resource.spec, ...(primary ? { keptFlags: primary } : {}),
          ...(Object.keys(replicas).length ? { keptReplicaFlags: replicas } : {}),
        };
        return { ...resource, spec };
      }
      case 'bucket': {
        const bucket = live.get(`google_storage_bucket.buckets["${resource.id}"]`);
        if (!bucket) return resource;
        const previous = ownedSpecs(applied, resource.id, 'bucket');
        const managed = new Set((['deleteAfterDays', 'noncurrentVersionsToKeep'] as const)
          .filter(kind => resource.spec.lifecycle?.[kind] !== undefined || previous.some(spec => spec.lifecycle?.[kind] !== undefined)));
        const kept = blocks(bucket.lifecycle_rule).flatMap(rule => {
          const kind = soldeckRuleKind(rule);
          if (kind && managed.has(kind)) return [];
          const keptRule = asKeptRule(rule);
          return keptRule ? [keptRule] : [];
        });
        if (!kept.length) return resource;
        changed = true;
        const spec: PlannedBucketSpec = { ...resource.spec, keptLifecycleRules: kept };
        return { ...resource, spec };
      }
      default:
        return resource;
    }
  });
  return changed ? next : null;
}

/** A lifecycle rule as the Cloud Storage JSON API answers it (`lifecycle.rule[]`). */
export interface LiveLifecycleRule {
  action?: { type?: string; storageClass?: string };
  condition?: Record<string, unknown>;
}

/** The numeric conditions that OpenTofu's state stores as 0 both when they are 0 and when they are not set. */
const ZERO_FIELDS = [
  ['age', 'age', 'send_age_if_zero'],
  ['days_since_custom_time', 'daysSinceCustomTime', 'send_days_since_custom_time_if_zero'],
  ['days_since_noncurrent_time', 'daysSinceNoncurrentTime', 'send_days_since_noncurrent_time_if_zero'],
  ['num_newer_versions', 'numNewerVersions', 'send_num_newer_versions_if_zero'],
] as const;
/** The other conditions, state name to JSON name. */
const OTHER_FIELDS = [
  ['created_before', 'createdBefore'], ['custom_time_before', 'customTimeBefore'], ['noncurrent_time_before', 'noncurrentTimeBefore'],
  ['matches_prefix', 'matchesPrefix'], ['matches_suffix', 'matchesSuffix'], ['matches_storage_class', 'matchesStorageClass'],
] as const;

const sameValue = (a: unknown, b: unknown) => JSON.stringify(unset(a) ? null : a) === JSON.stringify(unset(b) ? null : b);
const stateOf = (state: unknown) => state === 'LIVE' || state === 'ARCHIVED' ? state : 'ANY';

/** True when `live` (Cloud Storage's answer) is the rule `kept` (from OpenTofu's state, zeros not told apart). */
function matchesLiveRule(kept: KeptLifecycleRule, live: LiveLifecycleRule): boolean {
  const condition = live.condition ?? {};
  if (kept.action.type !== live.action?.type || (kept.action.storage_class ?? '') !== (live.action?.storageClass ?? '')) return false;
  if (stateOf(kept.condition.with_state) !== (condition.isLive === true ? 'LIVE' : condition.isLive === false ? 'ARCHIVED' : 'ANY')) return false;
  return ZERO_FIELDS.every(([field, json]) => Number(kept.condition[field] ?? 0) === Number(condition[json] ?? 0)) &&
    OTHER_FIELDS.every(([field, json]) => sameValue(kept.condition[field], condition[json]));
}

/** True when a kept rule has a numeric condition that reads 0, which Cloud Storage's own answer must settle. */
const hasZeroCondition = (rule: KeptLifecycleRule) => ZERO_FIELDS.some(([field]) => rule.condition[field] === 0 || rule.condition[field] === undefined);

/** The Buckets whose kept lifecycle rules need Cloud Storage's answer (`resolveKeptRuleZeros`), by id to bucket name. */
export function bucketsNeedingLiveRules(resources: readonly PlannedResource[]): Map<string, string> {
  return new Map(resources.flatMap(resource => resource.resourceType === 'bucket' &&
    ((resource.spec as PlannedBucketSpec).keptLifecycleRules ?? []).some(hasZeroCondition) ? [[resource.id, resource.spec.name] as const] : []));
}

/**
 * Settles each zero condition of the kept lifecycle rules from Cloud Storage's answer (`live`, by
 * bucket id). OpenTofu's state stores 0 for a condition that is 0 and for one that is not set, and the
 * provider sends a zero only when its `send_*_if_zero` is true. A zero Cloud Storage has is sent
 * (`send_*_if_zero` true); one it does not have is left out. Without this, "prefix tmp/, days since
 * noncurrent 0" went back as "prefix tmp/", a wider rule that also deletes live files.
 *
 * Each kept rule is matched to a live rule not matched before (same action and conditions, zeros
 * counted as equal). With `strict`, a kept rule with no live match stops the plan with nothing
 * changed: the rules changed while Soldeck read them. Otherwise (a first plan from the stored state,
 * planned again from the live values when they differ) it is left as it was.
 */
export function resolveKeptRuleZeros(
  resources: readonly PlannedResource[], live: ReadonlyMap<string, readonly LiveLifecycleRule[]>, strict: boolean,
): PlannedResource[] {
  return resources.map(resource => {
    if (resource.resourceType !== 'bucket' || !live.has(resource.id)) return resource;
    const rules = (resource.spec as PlannedBucketSpec).keptLifecycleRules ?? [];
    if (!rules.some(hasZeroCondition)) return resource;
    const unused = [...live.get(resource.id) ?? []];
    const resolved = rules.map(rule => {
      const index = unused.findIndex(candidate => matchesLiveRule(rule, candidate));
      if (index < 0) {
        if (!strict) return rule;
        throw new Error(`The lifecycle rules of the bucket ${resource.spec.name} changed while Soldeck read them ` +
          '(Cloud Storage and OpenTofu answered different rules). Nothing was changed. Preview the change again.');
      }
      const condition = { ...(unused.splice(index, 1)[0].condition ?? {}) };
      const next: KeptLifecycleRule['condition'] = { ...rule.condition };
      for (const [field, json, send] of ZERO_FIELDS) {
        if (next[field] !== 0 && next[field] !== undefined) continue;
        delete next[field];
        delete next[send];
        if (condition[json] !== undefined) {
          next[field] = 0;
          next[send] = true;
        }
      }
      return { action: { ...rule.action }, condition: next };
    });
    const spec: PlannedBucketSpec = { ...resource.spec, keptLifecycleRules: resolved };
    return { ...resource, spec };
  });
}

/** The OpenTofu `kept_env` entries of a Job; empty when nothing was kept. */
export function keptJobEnvVariables(spec: JobSpec) {
  return ((spec as PlannedJobSpec).keptEnv ?? []).map(variable => variable.secret !== undefined
    ? { name: variable.name, secret: variable.secret, ...(variable.version ? { version: variable.version } : {}) }
    : { name: variable.name, value: variable.value ?? '' });
}

/** The OpenTofu `kept_flags` and `replica_kept_flags` of a Database, left out when nothing was kept. */
export function keptDatabaseFlagVariables(spec: DatabaseSpec) {
  const { keptFlags: primary, keptReplicaFlags: replicas } = spec as PlannedDatabaseSpec;
  return {
    ...(primary && Object.keys(primary).length ? { kept_flags: { ...primary } } : {}),
    ...(replicas && Object.keys(replicas).length ? { replica_kept_flags: structuredClone(replicas) } : {}),
  };
}

/** The OpenTofu `kept_lifecycle_rules` of a Bucket, left out when nothing was kept. */
export function keptLifecycleRuleVariables(spec: BucketSpec) {
  const rules = (spec as PlannedBucketSpec).keptLifecycleRules ?? [];
  return rules.length ? { kept_lifecycle_rules: structuredClone(rules) } : {};
}

/** What is kept on one resource, comparable as text (empty when nothing is kept). */
function keptOf(resource: PlannedResource): string {
  const spec = resource.spec as PlannedJobSpec & PlannedDatabaseSpec & PlannedBucketSpec;
  const kept = { env: spec.keptEnv, flags: spec.keptFlags, replicas: spec.keptReplicaFlags, rules: spec.keptLifecycleRules };
  return Object.values(kept).some(value => value !== undefined) ? JSON.stringify(kept) : '';
}

/** True when `a` and `b` keep exactly the same settings on every resource. */
export function sameKept(a: readonly PlannedResource[], b: readonly PlannedResource[]): boolean {
  const byId = new Map(b.map(resource => [resource.id, keptOf(resource)]));
  return a.length === b.length && a.every(resource => byId.get(resource.id) === keptOf(resource));
}

/** The plan addresses of a resource's Job, instance(s) or Bucket, for the kinds kept here. */
function addressesOf(resource: PlannedResource): string[] {
  switch (resource.resourceType) {
    case 'job': return [`google_cloud_run_v2_job.jobs["${resource.id}"]`];
    case 'bucket': return [`google_storage_bucket.buckets["${resource.id}"]`];
    case 'database': return [`google_sql_database_instance.databases["${resource.id}"]`,
      ...(resource.spec.readReplicas ?? []).map(replica => `google_sql_database_instance.read_replicas["${resource.id}/${replica.name}"]`)];
    default: return [];
  }
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  isBlock(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

/** How the preview names a lifecycle rule: its action. Its conditions are all zero (see `sendsNoCondition`). */
const describeRule = (rule: KeptLifecycleRule) => rule.action.storage_class ? `${rule.action.type} (to ${rule.action.storage_class})` : rule.action.type;

/**
 * Kept lifecycle rules that `sendsNoCondition` would send without a condition, on a bucket whose
 * lifecycle rules this plan writes (they differ between `before` and `after`, order included: the
 * provider then sends every rule). Such a rule is not passed back: the plan removes it, and the
 * returned sentences say so (they are outside changes, so the change waits for approval). Null when
 * there is none. A bucket whose rules the plan does not write keeps the rule untouched.
 */
export function dropUnsafeKeptRules(view: TofuPlanView, resources: readonly PlannedResource[]):
  { resources: PlannedResource[]; sentences: string[] } | null {
  const sentences: string[] = [];
  const next = resources.map(resource => {
    if (resource.resourceType !== 'bucket') return resource;
    const rules = (resource.spec as PlannedBucketSpec).keptLifecycleRules ?? [];
    const unsafe = rules.filter(sendsNoCondition);
    if (!unsafe.length) return resource;
    const change = (view.resource_changes ?? []).find(item => item.mode === 'managed' && item.address === addressesOf(resource)[0]);
    if (!change?.change.actions.includes('update')) return resource;
    if (canonical(change.change.before?.lifecycle_rule ?? []) === canonical(change.change.after?.lifecycle_rule ?? [])) return resource;
    sentences.push(`Bucket ${resource.spec.name}: removes the lifecycle ${plural(unsafe.length, 'rule', 'rules')} ` +
      `${unsafe.map(describeRule).join(', ')} added outside Soldeck, whose only condition is zero (such as "age 0 days"). ` +
      "This change writes the bucket's lifecycle rules, and Soldeck cannot write back such a rule: it could reach Cloud Storage " +
      'with no condition at all. Add it again in the Cloud Console after this change if you still need it.');
    const kept = rules.filter(rule => !sendsNoCondition(rule));
    const { keptLifecycleRules: _dropped, ...rest } = resource.spec as PlannedBucketSpec;
    const spec: PlannedBucketSpec = { ...rest, ...(kept.length ? { keptLifecycleRules: kept } : {}) };
    return { ...resource, spec };
  });
  return sentences.length ? { resources: next, sentences } : null;
}

const list = (items: readonly string[]) => items.join(', ');
const plural = (count: number, one: string, many: string) => count === 1 ? one : many;

/**
 * Preview lines naming what each Job, Database and Bucket keeps from outside Soldeck. Values stay out.
 * With `view`, only for the resources the plan updates (a Service's line, likewise, appears only when
 * the Service is updated): a resource this change does not touch keeps everything anyway.
 */
export function describeKeptSettings(resources: readonly PlannedResource[], view?: TofuPlanView): string[] {
  const updated = view ? new Set(liveByAddress(view).keys()) : null;
  const touched = (address: string) => !updated || updated.has(address);
  const lines: string[] = [];
  for (const resource of resources) {
    const [address] = addressesOf(resource);
    if (resource.resourceType === 'job') {
      const kept = ((resource.spec as PlannedJobSpec).keptEnv ?? []).map(variable => variable.name);
      if (kept.length && touched(address)) {
        lines.push(`Job ${resource.spec.name} keeps ${plural(kept.length, 'the variable', 'the variables')} ${list(kept)}, set outside Soldeck. ` +
          'Soldeck changes only the variables listed in Soldeck.');
      }
    } else if (resource.resourceType === 'database') {
      const spec = resource.spec as PlannedDatabaseSpec;
      const flagLine = (label: string, flags: Record<string, string> | undefined, at: string) => {
        const kept = Object.keys(flags ?? {});
        if (kept.length && touched(at)) {
          lines.push(`${label} keeps ${plural(kept.length, 'the database flag', 'the database flags')} ${list(kept)}, set outside Soldeck. ` +
            'Soldeck changes only the flags it sets.');
        }
      };
      flagLine(`Database ${spec.name}`, spec.keptFlags, address);
      for (const [replica, flags] of Object.entries(spec.keptReplicaFlags ?? {})) {
        flagLine(`Database read replica ${replica}`, flags, `google_sql_database_instance.read_replicas["${resource.id}/${replica}"]`);
      }
    } else if (resource.resourceType === 'bucket') {
      const count = ((resource.spec as PlannedBucketSpec).keptLifecycleRules ?? []).length;
      if (count && touched(address)) {
        lines.push(`Bucket ${resource.spec.name} keeps ${count} lifecycle ${plural(count, 'rule', 'rules')} added outside Soldeck. ` +
          'Soldeck changes only the lifecycle rules it sets (delete objects after a number of days, keep a number of noncurrent versions).');
      }
    }
  }
  return lines;
}
