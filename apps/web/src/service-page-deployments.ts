/**
 * The deployments a managed Service's page renders on the server, before its own live refresh: the
 * same fields the revision list, the runtime panel and the Deployments tab read, image and tag
 * included, so the first paint already shows "nginx:1.27 (sha256:…)" and not only a digest.
 * The caller has found the Service for the account (`loadManagedServiceRow`).
 */
import type { Pool } from 'pg';
import { DEPLOYMENT_STARTED_BY_SQL } from '@soldeck/db';
import type { ServiceDeploymentSummary } from '@/components/services/service-detail';

export async function loadServicePageDeployments(pool: Pick<Pool, 'query'>, organizationId: string,
  resourceId: string): Promise<ServiceDeploymentSummary[]> {
  const { rows } = await pool.query<ServiceDeploymentSummary>(
    `SELECT
      id,
      commit_sha AS "commitSha",
      actor, ${DEPLOYMENT_STARTED_BY_SQL} AS "startedBy",
      status, error_message AS "errorMessage", service_rollout->'baseline' AS "baselineTraffic",
      revision_name AS "revisionName",
      image, source_config->>'imageReference' AS "imageReference",
      created_at::text AS "createdAt",
      completed_at::text AS "completedAt"
    FROM deployments
    WHERE organization_id = $1
      AND managed_resource_id = $2
    ORDER BY created_at DESC, id DESC
    LIMIT 30`,
    [organizationId, resourceId],
  );
  return rows;
}
