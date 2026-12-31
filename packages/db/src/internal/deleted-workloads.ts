import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import type { ManagedResourceType } from '../../../core/src/managed-resources';
import { forgetCallers } from './structural-change-records';
import { forgetTopicWorkloads } from './topic-records';
import { forgetWatchingAlerts } from './alert-records';

type Db = Pool | PoolClient;

/** A row Soldeck still has for a workload: not deleted from Google Cloud, not released, not adopted. */
const LIVE_WORKLOAD = `released_at IS NULL AND adoption IS NULL AND status <> 'destroyed'
  AND NOT (status = 'healthy' AND applied_spec IS NULL)`;

/**
 * Everything of the Environment that names resources Soldeck no longer has (deleted from Google
 * Cloud, or forgotten before they were ever set up), forgotten in one place. The module and the
 * database access step grant by name, so a service or job that later takes a deleted one's name
 * would otherwise get its callers, topics, Secret values, database access and bucket access.
 * The same call serves every way a resource goes, so none of them forgets less.
 */
export async function forgetDeletedResources(db: Db, organizationId: string, environmentId: string,
  deleted: readonly { type: ManagedResourceType; name: string }[]) {
  const named = (type: ManagedResourceType) => deleted.filter(resource => resource.type === type).map(resource => resource.name);
  await forgetCallers(db, organizationId, environmentId, named('service'));
  await forgetTopicWorkloads(db, organizationId, environmentId, named('job'));
  await forgetBoundWorkloads(db, organizationId, environmentId, [...named('service'), ...named('job')]);
  // The same change deleted the policies of the alerts that watched them (monitoring.tf).
  await forgetWatchingAlerts(db, organizationId, environmentId, deleted.flatMap(resource =>
    resource.type === 'service' || resource.type === 'job' || resource.type === 'database'
      ? [{ type: resource.type, name: resource.name }] : []));
}

interface BoundSpec { boundWorkloads?: unknown; variables?: unknown }

/**
 * Takes deleted workloads off the Secrets, databases and buckets bound to them, in the saved and
 * the applied settings, with a Secret's variable name chosen for them. Their grants and variables
 * already went with them (the module and the database access step name only workloads that exist),
 * so the applied settings stay true and the next preview shows nothing for these resources. A name
 * that is still a live service or job of the Environment stays.
 */
export async function forgetBoundWorkloads(db: Db, organizationId: string, environmentId: string, names: readonly string[]) {
  if (!names.length) return;
  const { rows: bound } = await db.query<{ id: string; spec: BoundSpec | null; appliedSpec: BoundSpec | null }>(`
    SELECT id, spec, applied_spec AS "appliedSpec" FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type IN ('secret', 'database', 'bucket') AND released_at IS NULL
      AND (spec->'boundWorkloads' ?| $3::text[] OR applied_spec->'boundWorkloads' ?| $3::text[])`,
  [organizationId, environmentId, names]);
  if (!bound.length) return;
  const { rows: live } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type IN ('service', 'job')
      AND name = ANY($3::text[]) AND ${LIVE_WORKLOAD}`, [organizationId, environmentId, names]);
  const gone = new Set(names.filter(name => !live.some(row => row.name === name)));
  if (!gone.size) return;
  const forget = (spec: BoundSpec | null) => {
    if (!spec || !Array.isArray(spec.boundWorkloads)) return spec;
    const { variables, ...rest } = spec;
    const kept = variables && typeof variables === 'object' && !Array.isArray(variables)
      ? Object.fromEntries(Object.entries(variables).filter(([workload]) => !gone.has(workload))) : variables;
    return {
      ...rest,
      boundWorkloads: spec.boundWorkloads.filter(name => !gone.has(name)),
      ...(kept === undefined || (typeof kept === 'object' && kept !== null && !Object.keys(kept).length) ? {} : { variables: kept }),
    };
  };
  for (const resource of bound) {
    const spec = forget(resource.spec);
    const appliedSpec = forget(resource.appliedSpec);
    if (isDeepStrictEqual(spec, resource.spec) && isDeepStrictEqual(appliedSpec, resource.appliedSpec)) continue;
    await db.query(`UPDATE managed_resources SET spec = $4, applied_spec = $5
      WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
    [organizationId, environmentId, resource.id, spec, appliedSpec]);
  }
}
