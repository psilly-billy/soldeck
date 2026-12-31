/** How an unfinished change is told to people: what is done, what is not yet, and which databases it left. */
import type { PlannedResource } from '@soldeck/core';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { planResourceLabel, planResourceName } from './plan-names';
import { pendingChanges } from './structural-transient-retry';

export type PlannedChange = NonNullable<TofuPlanView['resource_changes']>[number];

/**
 * A resource change as people read it, e.g. "create Scheduler job nightly". A resource whose name
 * is known only after it is made (a service account) is named as the preview names it, from `names`.
 */
export function describeResourceChange(change: PlannedChange, names: ReadonlyMap<string, string> = new Map()) {
  const values = (change.change.before ?? change.change.after ?? {}) as { name?: unknown };
  const action = change.change.actions.includes('delete') && change.change.actions.includes('create') ? 'replace'
    : change.change.actions.includes('delete') ? 'delete'
    : change.change.actions.includes('create') ? 'create' : 'update';
  const { index, name: resourceName } = change as PlannedChange & { index?: unknown; name?: string };
  // Labelled by block like the preview, so a grant to one service is not called public access.
  const label = planResourceLabel(change.type, resourceName);
  if (typeof values.name !== 'string' || !values.name || NAMED_BY_KEY.has(`${change.type}.${resourceName}`)) {
    const shown = planResourceName(names, index, resourceName ?? '');
    return `${action} ${label}${shown ? ` ${shown}` : ''}`;
  }
  return `${action} ${label} ${values.name.split('/').pop()}`;
}

/**
 * Resources whose `name` is not what their label names: an invoker grant's is the called Service
 * only (its key names the caller too), the private run.app zone and records already say what
 * they are, and a firewall policy's name is a hash, so they are named as the preview names them.
 */
const NAMED_BY_KEY = new Set([
  'google_cloud_run_v2_service_iam_member.service_invoker',
  'google_dns_managed_zone.run_app',
  'google_dns_record_set.run_app',
  'google_dns_record_set.run_app_wildcard',
  // Named by a hash; the preview names it by its service.
  'google_compute_security_policy.firewall',
]);

/**
 * What a fresh plan after an apply that did not finish says: which parts of the approved change are
 * in place, and which are not yet, by name.
 */
export function describeRemainingParts(
  approved: TofuPlanView, remaining: readonly PlannedChange[], names: ReadonlyMap<string, string>, notes: readonly string[],
) {
  const left = new Set(remaining.map(change => change.address));
  const done = pendingChanges(approved).filter(change => !left.has(change.address));
  return [
    'The change is not complete in Google Cloud.',
    ...done.length ? [`Done: ${done.map(change => describeResourceChange(change, names)).join('; ')}.`] : [],
    `Not done yet: ${remaining.map(change => describeResourceChange(change, names)).join('; ')}.`,
    ...notes,
  ].join(' ');
}

/**
 * Databases an apply that did not finish asked for with deletion protection on, and that Soldeck
 * never recorded as applied: whatever of them is in OpenTofu's state was created by that apply,
 * with the protection Soldeck itself set (see `assertSqlDeletionAllowed`).
 */
export function leftoverDatabases(applied: readonly PlannedResource[], attempted: readonly PlannedResource[]): Set<string> {
  const names = (list: readonly PlannedResource[], protectedOnly: boolean) => list.flatMap(resource =>
    resource.resourceType === 'database' && (!protectedOnly || resource.spec.deletionProtection === true)
      ? [String(resource.spec.name)] : []);
  const recorded = new Set(names(applied, false));
  return new Set(names(attempted, true).filter(name => !recorded.has(name)));
}
