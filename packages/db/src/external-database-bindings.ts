import type { PoolClient } from 'pg';
import { InvalidManagedResource, type OpenTofuEnvironment } from '../../core/src/managed-resources';
import { foreignInstallSql } from './physical-ownership';
import { BINDABLE_EXTERNAL_DATABASE_VERSION_SQL } from '../../core/src/database-engines';

type Identity = NonNullable<OpenTofuEnvironment['externalDatabaseIdentities']>[number];

export async function resolveExternalDatabaseIdentities(
  client: Pick<PoolClient, 'query'>,
  organizationId: string,
  environmentId: string,
  ids: readonly string[],
): Promise<Identity[]> {
  const uniqueIds = [...new Set(ids)].sort();
  if (!uniqueIds.length) return [];
  const { rows } = await client.query<Identity>(`
    SELECT er.id, ct.project_id AS "projectId", er.region, er.native_name AS "instanceName"
    FROM environments e
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    JOIN external_resources er ON (er.organization_id, er.cloud_target_id) = (ct.organization_id, ct.id)
    WHERE e.organization_id = $1 AND e.id = $2 AND er.id = ANY($3::uuid[])
      AND ct.disconnected_at IS NULL AND er.resource_type = 'database'
      AND er.metadata->>'databaseVersion' ~ $4
      -- Never bind (and so create users in) a database another Soldeck install manages.
      AND NOT ${foreignInstallSql('er')}
      AND NOT EXISTS (
        SELECT 1 FROM managed_resources mr
        JOIN environments me ON (me.organization_id, me.id) = (mr.organization_id, mr.environment_id)
        JOIN cloud_targets mt ON (mt.organization_id, mt.id) = (me.organization_id, me.cloud_target_id)
        WHERE mt.project_id = ct.project_id AND mr.resource_type = 'database'
          AND (mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL)
          AND (mr.name = er.native_name OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              coalesce(mr.spec->'readReplicas', '[]'::jsonb) ||
              coalesce(mr.applied_spec->'readReplicas', '[]'::jsonb)
            ) replica WHERE replica->>'name' = er.native_name
          ))
      )
    ORDER BY er.id
    FOR SHARE OF er, ct`, [organizationId, environmentId, uniqueIds, BINDABLE_EXTERNAL_DATABASE_VERSION_SQL]);
  if (rows.length !== uniqueIds.length) {
    throw new InvalidManagedResource("Some external databases are unavailable. Select synced PostgreSQL or MySQL databases on this Environment's connected project.");
  }
  return rows;
}
