import type { Pool, PoolClient } from 'pg';
import { BlueprintError, type BlueprintResource } from '../../core/src/blueprints';
import type { OverridableWarning } from '../../core/src/overrides';
import { databaseTierProblem } from '../../core/src/cloud-sql-tiers';
import type { DatabaseSpec } from '../../core/src/managed-extras';
import { bucketLockKey, hasActiveBucketOperation } from './buckets';
import { hasPhysicalCollision, isWebhookServiceName, physicalJobLockKey, webhookServiceNameWarning } from './physical-ownership';
import { activeOwnershipStatuses } from './ownership-reservations';

interface BlueprintTarget {
  id: string;
  organizationId: string;
  projectId: string;
  region: string;
}

export async function lockBlueprintResources(client: PoolClient, target: BlueprintTarget, resources: BlueprintResource[]) {
  const keys = resources.map(({ resourceType, spec: { name } }) => {
    switch (resourceType) {
      case 'bucket': return bucketLockKey(name);
      case 'database': return `database-admin/${target.projectId}/${name}`;
      case 'job': return physicalJobLockKey(target.projectId, target.region, name);
      case 'secret': return `secret-cleanup/${target.projectId}/${name}`;
      default: return `github-deploy/${target.projectId}/${target.region}/${name}`;
    }
  }).sort();
  for (const key of keys) {
    const { rows: [lock] } = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key]);
    if (!lock.acquired) throw new BlueprintError('resource_reserved', 'A Blueprint resource is reserved by another change.', 409);
  }
}

/**
 * What stops a Blueprint's resources (`blockers`: a name already taken or reserved by another
 * change) and what only asks first (`warnings`: a service under the GitHub webhook receiver's name).
 */
export async function checkBlueprintResources(db: Pool | PoolClient, target: BlueprintTarget, resources: BlueprintResource[]) {
  const blockers: BlueprintError[] = [];
  const warnings: OverridableWarning[] = [];
  for (const { resourceType, spec } of resources) {
    const { name } = spec;
    // A tier Cloud SQL does not offer in the region: refused before anything is created (cloud-sql-tiers.ts).
    const tierProblem = resourceType === 'database' ? databaseTierProblem((spec as DatabaseSpec).tierPreset, target.region) : null;
    if (tierProblem) blockers.push(new BlueprintError('database_tier_unavailable', tierProblem, 422));
    const existing = await db.query(`SELECT 1 FROM managed_resources
      WHERE organization_id = $1 AND environment_id = $2 AND resource_type = $3 AND name = $4`,
    [target.organizationId, target.id, resourceType, name]);
    if (existing.rowCount || await hasPhysicalCollision(db, target, resourceType, name)) {
      blockers.push(new BlueprintError('resource_collision', `The name "${name}" is already in use for a ${resourceType}.`, 409));
      continue;
    }
    if (resourceType === 'service' && await isWebhookServiceName(db, target.projectId, name)) {
      warnings.push(webhookServiceNameWarning(name));
    }

    const reserved = await db.query(`
      SELECT 1 FROM resource_ownership_changes
      WHERE $1 = 'service' AND project_id = $2 AND region = $3 AND native_name = $4
        AND status IN ${activeOwnershipStatuses}
        AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
      UNION ALL SELECT 1 FROM managed_resources
      WHERE $1 = 'service' AND released_at IS NULL AND adoption IS NOT NULL
        AND adoption #>> '{identity,projectId}' = $2 AND adoption #>> '{identity,region}' = $3
        AND adoption #>> '{identity,nativeName}' = $4
      UNION ALL SELECT 1 FROM database_admin_mutations
      WHERE project_id = $2 AND reservation_released_at IS NULL AND (
        ($1 = 'database' AND instance_name = $4)
        OR ($1 = 'secret' AND destination_secret_id = $4 AND status = 'failed'
          AND cleanup_state IN ('pending', 'failed')
          AND (recovery_evidence->'destinationCandidateCleanup'->>'eligible') = 'true')
      )
      UNION ALL SELECT 1 FROM operations
      WHERE $1 = 'database' AND status IN ('awaiting_confirmation', 'queued', 'running') AND (
        (operation_type = 'db_clone' AND parameters->>'targetProjectId' = $2 AND parameters->>'targetInstanceName' = $4)
        OR (operation_type = 'db_promote_replica' AND parameters->>'projectId' = $2 AND resource_name = $4)
      )
      LIMIT 1`, [resourceType, target.projectId, target.region, name]);
    if (reserved.rowCount || (resourceType === 'bucket' && await hasActiveBucketOperation(db, name))) {
      blockers.push(new BlueprintError('resource_reserved', `The name "${name}" is reserved by another change.`, 409));
    }
  }
  return { blockers, warnings };
}

// Expressions refer to the managed_resources row in the enclosing SELECT or UPDATE.
export function isBlueprintMember(changeIdParameter: string) {
  return `EXISTS (
    SELECT 1 FROM blueprint_launches bl
    JOIN blueprint_launch_resources br ON (br.organization_id, br.environment_id, br.launch_id) =
      (bl.organization_id, bl.environment_id, bl.id)
    WHERE bl.organization_id = managed_resources.organization_id
      AND bl.environment_id = managed_resources.environment_id
      AND bl.structural_change_id = ${changeIdParameter}
      AND br.managed_resource_id = managed_resources.id
  )`;
}

