/**
 * What the service page shows about a service's domains on the environment's load balancer: the
 * address and each certificate, read from Google Cloud for the domains a finished change created.
 * Read-only: the domains are settings of the service (packages/core/src/managed-resources.ts).
 */
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import {
  LoadBalancerError, loadBalancerConsoleUrl, type LoadBalancerPort, type ServiceLoadBalancerResponse,
} from '../../core/src/load-balancer-domains';
import { serviceDomainsOnly, serviceLoadBalancerDomains } from '../../core/src/managed-resources';
import { refuseHidden } from './project-reach';

interface ServiceRow {
  environmentId: string;
  projectId: string;
  disconnected: boolean;
  spec: unknown;
  appliedSpec: unknown;
}

/**
 * The load balancer domains of a service Soldeck created. A service of a project the signed-in
 * account cannot reach, an adopted or released one, and an id that is no id at all, end exactly
 * like an id that names nothing (docs/adr/0006).
 */
export async function serviceLoadBalancer(
  db: Pool | PoolClient, actor: ActorContext, provider: LoadBalancerPort, serviceId: string, now: () => number = Date.now,
): Promise<ServiceLoadBalancerResponse> {
  const missing = () => new LoadBalancerError('not_found', 'Service not found.');
  if (!isUuid(serviceId)) throw missing();
  await refuseHidden(db, actor, serviceId, missing);
  const { rows: [row] } = await db.query<ServiceRow>(`
    SELECT e.id AS "environmentId", ct.project_id AS "projectId", ct.disconnected_at IS NOT NULL AS disconnected,
      mr.spec, mr.applied_spec AS "appliedSpec"
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = 'service'
      AND mr.released_at IS NULL AND mr.adoption IS NULL`, [actor.organizationId, serviceId]);
  if (!row) throw missing();
  const saved = serviceLoadBalancerDomains(row.spec);
  const applied = serviceLoadBalancerDomains(row.appliedSpec);
  const zone = (row.appliedSpec as { dnsZone?: unknown } | null)?.dnsZone;
  const answer = {
    waitingForChange: saved.filter(domain => !applied.includes(domain)),
    dnsZone: typeof zone === 'string' && zone ? zone : null,
    domainsOnly: applied.length > 0 && serviceDomainsOnly(row.appliedSpec),
    consoleUrl: loadBalancerConsoleUrl(row.projectId),
  };
  // Nothing applied, or a project Soldeck is disconnected from: Google is not asked.
  if (!applied.length || row.disconnected) {
    return { address: null, domains: [], observedAt: new Date(now()).toISOString(), ...answer, ...(row.disconnected ? { waitingForChange: [] } : {}) };
  }
  const observed = await provider.read(
    { organizationId: actor.organizationId, environmentId: row.environmentId, projectId: row.projectId }, applied);
  return { ...observed, ...answer };
}
