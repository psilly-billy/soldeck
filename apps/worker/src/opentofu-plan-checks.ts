// Reading an OpenTofu plan and the checks that refuse a plan before it is saved or applied.
import type { PlannedResource, StructuralChangeDiff } from '@soldeck/core';
import { planNameMap, planResourceLabel, planResourceName } from './plan-names';
import { plannedSettingsByAddress, type ServiceSentencesByAddress } from './plan-setting-changes';
import { SETTING_LINE_INDENT } from '../../../packages/core/src/setting-change-words';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { confirmedProtectionLine } from '../../../packages/core/src/database-deletion';

interface PlanEvent {
  type?: string;
  change?: {
    action: string;
    resource: { addr: string; resource_type: string; resource_key?: string | number; resource_name: string };
  };
  changes?: { add: number; change: number; remove: number };
}

/**
 * The change preview: one line per resource the plan creates, updates, deletes or replaces, named as
 * the user named it, and under each the settings that change ("Max instances: 1 → 2"), read from the
 * saved plan `view` (plan-setting-changes.ts). `services` is what the Service sentences name
 * (service-env.ts), so a variable is named once: by its sentence or under its Service.
 */
export function parseOpenTofuPlan(
  stdout: string, resources: readonly PlannedResource[] = [], view?: TofuPlanView, services: ServiceSentencesByAddress = {},
) {
  const names = planNameMap(resources, view);
  const settings = plannedSettingsByAddress(view, services);
  const lines: string[] = [];
  let diffSummary: StructuralChangeDiff | undefined;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event: PlanEvent = JSON.parse(line);
    if (event.type === 'change_summary' && event.changes) {
      const { add, change, remove } = event.changes;
      if (![add, change, remove].every(value => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error('OpenTofu returned an invalid plan summary.');
      }
      diffSummary = { toAdd: add, toChange: change, toDestroy: remove };
    }
    if (event.type !== 'planned_change' || !event.change) continue;
    const { action, resource } = event.change;
    const label = planResourceLabel(resource.resource_type, resource.resource_name);
    const name = planResourceName(names, resource.resource_key, resource.resource_name);
    const descriptions: Record<string, string> = {
      create: '+ Create', update: '~ Update', delete: '- Delete', replace: '-/+ Replace',
    };
    if (!Object.hasOwn(descriptions, action)) continue;
    lines.push(`${descriptions[action]} ${label}${name ? ' ' + name : ''}`);
    if (action !== 'delete') lines.push(...settings.get(resource.addr) ?? []);
  }

  if (!diffSummary) throw new Error('OpenTofu did not return a plan summary.');
  const { toAdd, toChange, toDestroy } = diffSummary;
  if (lines.length === 0 && toAdd + toChange + toDestroy === 0) lines.push('No infrastructure changes.');
  lines.push(`Plan: ${toAdd} to add, ${toChange} to change, ${toDestroy} to destroy.`);
  return { diffSummary, planOutput: lines.join('\n') };
}

const INSTALL_LABEL_KEY = 'soldeck-install';
const LABEL_MAP_KEYS = new Set(['labels', 'user_labels', 'effective_labels', 'terraform_labels']);

function withoutInstallLabel(value: unknown, parentKey = ''): unknown {
  if (Array.isArray(value)) return value.map(item => withoutInstallLabel(item, parentKey));
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !(LABEL_MAP_KEYS.has(parentKey) && key === INSTALL_LABEL_KEY))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, withoutInstallLabel(item, key)] as const);
  return Object.fromEntries(entries);
}

/**
 * The first apply after install ids were added puts `soldeck-install` on to every existing resource. Those in-place
 * updates change nothing else, so the plan shows them as one quiet line instead of one "~ Update"
 * per resource: the label arrives with the next normal apply and is never a reason to apply.
 */
export function collapseInstallLabelOnlyUpdates(
  planOutput: string, view: TofuPlanView, resources: readonly PlannedResource[] = [],
): string {
  const names = planNameMap(resources, view);
  const quiet: string[] = [];
  for (const change of view.resource_changes ?? []) {
    if (change.mode !== 'managed' || change.change.actions.join(',') !== 'update') continue;
    const { before, after } = change.change;
    if (!before || !after || JSON.stringify(withoutInstallLabel(before)) !== JSON.stringify(withoutInstallLabel(after))) continue;
    const { name, index } = change as { name?: string; index?: unknown };
    const label = planResourceLabel(change.type, name);
    const shown = planResourceName(names, index, name ?? '');
    quiet.push(`~ Update ${label}${shown ? ' ' + shown : ''}`);
  }
  if (!quiet.length) return planOutput;
  const lines = planOutput.split('\n');
  let collapsed = 0;
  for (const line of quiet) {
    const at = lines.indexOf(line);
    if (at < 0) continue;
    // With its setting lines, if any (only the label changes, so there are none to lose).
    let end = at + 1;
    while (end < lines.length && lines[end]!.startsWith(SETTING_LINE_INDENT)) end += 1;
    lines.splice(at, end - at);
    collapsed += 1;
  }
  if (!collapsed) return planOutput;
  const summaryAt = lines.findIndex(line => line.startsWith('Plan: '));
  const note = `~ Add the soldeck-install label to ${collapsed} existing resource${collapsed === 1 ? '' : 's'} (no other change).`;
  lines.splice(summaryAt < 0 ? lines.length : summaryAt, 0, note);
  return lines.join('\n');
}

/**
 * An edit must never destroy and recreate a Bucket (its objects would be deleted with it) or a
 * Job (its execution history and schedule identity would be lost). Such a plan is refused before
 * it can be applied; the change fails with this message and nothing in GCP is touched.
 */
export function assertNoWorkloadOrBucketReplacement(planLines: readonly string[]) {
  const bucket = planLines.find(line => line.startsWith('-/+ Replace Bucket '));
  if (bucket) {
    throw new Error(`This change would delete and recreate the bucket ${bucket.slice('-/+ Replace Bucket '.length)}, losing its objects. Soldeck never recreates a bucket in an edit; revert the setting that requires replacement.`);
  }
  const job = planLines.find(line => line.startsWith('-/+ Replace Job '));
  if (job) {
    throw new Error(`This change would delete and recreate the Job ${job.slice('-/+ Replace Job '.length)}, losing its execution history. Soldeck does not recreate a Job in an edit; revert the setting that requires replacement.`);
  }
}

/**
 * Settings Cloud SQL still accepts on a stopped instance (activation policy NEVER). Every other
 * settings update is refused by Google ("Instance properties other than activation policy and
 * deletion_protection_enabled are not allowed to be updated when the instance is stopped"), and
 * that refusal used to arrive halfway through an apply. `deletion_protection` is OpenTofu-only.
 * Labels are not in this list: the module ignores `user_labels` on SQL instances (main.tf), and if a
 * label change ever reached the plan this guard refuses it rather than letting Cloud SQL fail the apply.
 */
const STOPPED_SQL_UPDATABLE = new Set([
  'deletion_protection', 'settings.activation_policy', 'settings.deletion_protection_enabled', 'timeouts',
]);

/** Paths (array indexes dropped) whose known planned value differs from the current one. */
function changedPaths(before: unknown, after: unknown, path = ''): string[] {
  if (after === undefined) return []; // unknown until apply: OpenTofu leaves it out of `after`
  if ((before ?? null) === null && (after ?? null) === null) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) return [path];
    return before.flatMap((item, index) => changedPaths(item, after[index], path));
  }
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    return Object.entries(after as Record<string, unknown>).flatMap(([key, value]) =>
      changedPaths((before as Record<string, unknown>)[key], value, path ? `${path}.${key}` : key));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [path];
}

/**
 * Refuses, while planning (before anything is applied), a plan that would update a stopped Cloud SQL
 * instance in place beyond what Cloud SQL allows on a stopped instance. This covers both an explicit
 * edit of a stopped database and an unrelated change that would also touch it. `before` is the state
 * refreshed from GCP, so a database stopped from Soldeck or from the console is seen here.
 */
export function assertNoStoppedDatabaseUpdate(view: TofuPlanView, requestedName?: string) {
  for (const change of view.resource_changes ?? []) {
    if (change.mode !== 'managed' || change.type !== 'google_sql_database_instance') continue;
    if (change.change.actions.join(',') !== 'update') continue;
    const { before, after } = change.change;
    const settings = (before?.settings as { activation_policy?: string }[] | undefined)?.[0];
    if (settings?.activation_policy !== 'NEVER') continue;
    const blocked = changedPaths(before, after).filter(path => !STOPPED_SQL_UPDATABLE.has(path));
    if (!blocked.length) continue;
    const name = String(before?.name ?? '');
    const kind = (change as { name?: string }).name === 'read_replicas' ? 'read replica' : 'database';
    throw new Error(name && name === requestedName
      ? `The ${kind} ${name} is stopped, and Google Cloud does not allow its settings to change while it is stopped. ` +
        'Start the database first, then save the change again. Nothing was changed.'
      : `This change would also update the ${kind} ${name}, which is stopped. Google Cloud does not allow that while it is stopped. ` +
        'Start the database first, then try again. Nothing was changed.');
  }
}

type SqlDeletionValues = {
  name?: string; master_instance_name?: string; deletion_protection?: boolean; settings?: { deletion_protection_enabled?: boolean }[];
};
type BucketDeletionValues = { name?: string; retention_policy?: { is_locked?: boolean }[] | null };

/**
 * A managed bucket is deleted with `force_destroy = true`: OpenTofu deletes its files first. With a
 * locked retention policy Google Cloud refuses the files still under retention, so the deletion
 * would stop halfway with part of the files gone. Refused while planning (and before a teardown
 * without a saved plan), from the values OpenTofu just read from Google Cloud, so a lock set after
 * the request was admitted is caught too. A replacement deletes the bucket as well.
 */
export function assertNoLockedBucketDeletion(show: {
  resource_changes?: { type: string; change: { actions: string[]; before?: unknown } }[];
  values?: { root_module?: { resources?: { type: string; values?: unknown }[] } };
}, savedPlan: boolean) {
  const candidates = savedPlan
    ? (show.resource_changes ?? []).filter(resource => resource.change.actions.includes('delete'))
      .map(resource => ({ type: resource.type, values: resource.change.before }))
    : show.values?.root_module?.resources ?? [];
  for (const resource of candidates) {
    if (resource.type !== 'google_storage_bucket') continue;
    const values = resource.values as BucketDeletionValues | null | undefined;
    if (values?.retention_policy?.some(policy => policy?.is_locked === true)) {
      throw new Error(`The bucket ${values.name ?? ''} has a locked retention policy. Google Cloud does not delete files that are still `
        + 'under retention, so the deletion would stop halfway with part of the files gone. Nothing was deleted. '
        + 'Delete the bucket in the Google Cloud console once every file is past its retention time.');
    }
  }
}
/**
 * Refuses a plan (or, for a teardown without a saved plan, a state) that deletes a Cloud SQL
 * instance with deletion protection on, and answers the protected instances it lets go.
 *
 * One exception: a primary instance named in `neverApplied`, a database Soldeck never recorded as
 * applied. Such an instance was created, with the protection Soldeck itself asked for, by an apply
 * that did not finish. Saving its settings again cannot always reach it (a retry may plan to replace
 * it, which is refused), so refusing would leave the user with no way forward but the Google Cloud
 * console. Soldeck deletes primaries itself, with the user's confirmed backup choice
 * (cloud-sql-instance-deletion.ts), and turns the protection off just before for the instances
 * answered here. A database that was applied keeps the rule unless `confirmed` names it: the user
 * confirmed by name, in the delete or teardown dialog, that Soldeck turns its protection off and
 * deletes it (never in a Protected environment: the caller passes no names there). A read replica of
 * such a primary has the same protection and is let go with it.
 */
export function assertSqlDeletionAllowed(show: SqlDeletionShow, savedPlan: boolean, requireExistingNetwork = false,
  neverApplied: ReadonlySet<string> = new Set(), confirmed: ReadonlySet<string> = new Set()): string[] {
  const changes = show.resource_changes ?? [];
  if (requireExistingNetwork && changes.some(resource =>
    ['google_compute_network', 'google_compute_subnetwork'].includes(resource.type) &&
    resource.change.actions.includes('create'))) {
    throw new Error('Private-only external databases require an existing Soldeck VPC and subnet. Apply managed networking first or enable a public Cloud SQL endpoint.');
  }
  const lifted: string[] = [];
  for (const resource of sqlCandidates(show, savedPlan)) {
    const before = resource.values;
    if (before?.deletion_protection === true || before?.settings?.[0]?.deletion_protection_enabled === true) {
      // Google may name the primary as `project:name`.
      const primary = before.master_instance_name?.split(':').pop();
      if (before.name && (primary ? confirmed.has(primary) : neverApplied.has(before.name) || confirmed.has(before.name))) {
        lifted.push(before.name);
        continue;
      }
      throw new Error(`Apply database settings with deletion protection disabled before deleting Cloud SQL instance ${before.name}.`);
    }
  }
  return lifted;
}

type SqlDeletionShow = {
  resource_changes?: { type: string; change: { actions: string[]; before?: SqlDeletionValues } }[];
  values?: { root_module?: { resources?: { type: string; values?: SqlDeletionValues }[] } };
};

function sqlCandidates(show: SqlDeletionShow, savedPlan: boolean) {
  const candidates = savedPlan
    ? (show.resource_changes ?? []).filter(resource => resource.change.actions.includes('delete'))
      .map(resource => ({ type: resource.type, values: resource.change.before }))
    : show.values?.root_module?.resources ?? [];
  return candidates.filter(resource => resource.type === 'google_sql_database_instance');
}

/** The preview lines for the instances `assertSqlDeletionAllowed` let go, each with why. */
export function liftedProtectionLines(show: SqlDeletionShow, savedPlan: boolean, lifted: readonly string[],
  neverApplied: ReadonlySet<string>): string[] {
  const primaryOf = new Map(sqlCandidates(show, savedPlan).flatMap(resource =>
    resource.values?.name && resource.values.master_instance_name
      ? [[resource.values.name, resource.values.master_instance_name.split(':').pop()!] as const] : []));
  return lifted.map(name => {
    const primary = primaryOf.get(name);
    if (primary) {
      return `Read replica ${name} of ${primary} has deletion protection on too. Soldeck turns it off just before it deletes ${name}.`;
    }
    return neverApplied.has(name) ? liftedProtectionLine(name) : confirmedProtectionLine(name);
  });
}

/** The preview line for an instance whose protection Soldeck turns off before it deletes it. */
export function liftedProtectionLine(name: string): string {
  return `${name} was created by a change that did not finish, with deletion protection on. `
    + 'Soldeck never recorded it as applied, so it turns that protection off just before it deletes it.';
}

/**
 * The databases whose deletion protection the user confirmed Soldeck turns off (stored with their
 * deletion choice), and none in a Protected environment: there that rule cannot be confirmed past.
 */
export function confirmedProtectionLifts(context: {
  protectionTier?: string; databaseDeletions?: readonly { instanceName: string; turnOffDeletionProtection?: true }[];
}): Set<string> {
  if (context.protectionTier === 'protected') return new Set();
  return new Set((context.databaseDeletions ?? []).flatMap(choice => choice.turnOffDeletionProtection ? [choice.instanceName] : []));
}

/** Primary instances an approved plan deletes with deletion protection on (allowed by the check above when planned). */
export function protectedSqlDeletions(show: {
  resource_changes?: { type: string; change: { actions: string[]; before?: SqlDeletionValues } }[];
}): Set<string> {
  return new Set((show.resource_changes ?? []).flatMap(resource => {
    const before = resource.change.before;
    return resource.type === 'google_sql_database_instance' && resource.change.actions.includes('delete') && before?.name
      && !before.master_instance_name
      && (before.deletion_protection === true || before.settings?.[0]?.deletion_protection_enabled === true) ? [before.name] : [];
  }));
}
