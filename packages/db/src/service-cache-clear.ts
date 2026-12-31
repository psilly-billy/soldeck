/**
 * Clearing what Google has cached for a service's domains (packages/core/src/service-cdn.ts). An
 * operation, not a setting: nothing in the spec changes, so it needs no change preview. Only a
 * service Soldeck created whose last finished change turned caching on has a cache to clear.
 */
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import { LoadBalancerError } from '../../core/src/load-balancer-domains';
import { serviceLoadBalancerDomains } from '../../core/src/managed-resources';
import {
  CDN_CLEAR_DISCONNECTED, CDN_CLEAR_NOT_CACHED, cdnClearPartlyMessage, serviceCdn, type CdnCachePort, type CdnCacheClearResponse,
  type CdnCacheNotCleared,
} from '../../core/src/service-cdn';
import { refuseHidden } from './project-reach';

interface ServiceRow {
  applicationId: string | null;
  environmentId: string;
  cloudTargetId: string;
  projectId: string;
  disconnected: boolean;
  name: string;
  appliedSpec: unknown;
}

/**
 * Asks Google to drop every cached copy of the service's domains, as the last finished change has
 * them. A service of a project the signed-in account cannot reach, an adopted or released one, and
 * an id that is no id at all, end exactly like an id that names nothing (docs/adr/0006). The request
 * and its outcome are written to the Activity log.
 */
export async function clearServiceCache(
  db: Pool | PoolClient, actor: ActorContext, port: CdnCachePort, serviceId: string, now: () => number = Date.now,
): Promise<CdnCacheClearResponse> {
  const missing = () => new LoadBalancerError('not_found', 'Service not found.');
  if (!isUuid(serviceId)) throw missing();
  await refuseHidden(db, actor, serviceId, missing);
  const { rows: [row] } = await db.query<ServiceRow>(`
    SELECT e.application_id AS "applicationId", e.id AS "environmentId", ct.id AS "cloudTargetId", ct.project_id AS "projectId",
      ct.disconnected_at IS NOT NULL AS disconnected, mr.name, mr.applied_spec AS "appliedSpec"
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = 'service'
      AND mr.released_at IS NULL AND mr.adoption IS NULL`, [actor.organizationId, serviceId]);
  if (!row) throw missing();
  const hosts = serviceLoadBalancerDomains(row.appliedSpec);
  if (!serviceCdn(row.appliedSpec) || !hosts.length) throw new LoadBalancerError('conflict', CDN_CLEAR_NOT_CACHED);
  if (row.disconnected) throw new LoadBalancerError('conflict', CDN_CLEAR_DISCONNECTED);
  const audit = (outcome: 'requested' | 'succeeded' | 'partial' | 'failed', extra: object = {}) => db.query(
    `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, 'service_cache_clear', $6, $7)`,
    [actor.organizationId, row.applicationId, row.environmentId, row.cloudTargetId, actor.actor, outcome,
      { resourceId: serviceId, name: row.name, projectId: row.projectId, hosts, ...extra }],
  );
  await audit('requested');
  let notCleared: CdnCacheNotCleared[];
  try {
    ({ notCleared } = await port.clearCache({ organizationId: actor.organizationId, environmentId: row.environmentId, projectId: row.projectId }, hosts));
  } catch (error) {
    await audit('failed', error instanceof LoadBalancerError ? { code: error.code, message: error.message } : {});
    throw error;
  }
  const requestedAt = new Date(now()).toISOString();
  if (!notCleared.length) {
    await audit('succeeded');
    return { hosts, requestedAt };
  }
  // Some domains were cleared and some were not: the answer and the Activity entry name both.
  const cleared = hosts.filter(host => !notCleared.some(entry => entry.host === host));
  const message = cdnClearPartlyMessage(cleared, notCleared);
  await audit('partial', { cleared, notCleared, message });
  return { hosts: cleared, requestedAt, notCleared, message };
}
