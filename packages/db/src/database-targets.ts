import { databaseNameMatchesSql, foreignInstallSql, isForeignInstallExternal, physicalOwnerSql } from './physical-ownership';
import { FOREIGN_INSTALL_REFUSAL } from '../../core/src/external-resources';
export { databaseNameMatchesSql } from './physical-ownership';
import type { Pool, PoolClient } from 'pg';
import { isUuid } from '../../core/src/applications';
import { DatabaseAdminError, type DatabaseTarget } from '../../core/src/database-admin';

export async function resolveDatabaseTarget(db: Pool | PoolClient, organizationId: string, id: string, lock = false): Promise<DatabaseTarget> {
  if (!isUuid(id)) throw new DatabaseAdminError('Database not found.', 404);
  const managed = await db.query<DatabaseTarget & { disconnected: boolean }>(`
    SELECT mr.organization_id AS "organizationId", mr.id, mr.name, ct.project_id AS "projectId",
      COALESCE(mr.applied_spec->>'region', ct.default_region) AS region,
      ct.id AS "cloudTargetId", e.application_id AS "applicationId", e.id AS "environmentId",
      e.name AS "environmentName", e.protection_tier AS "protectionTier", ct.disconnected_at IS NOT NULL AS disconnected,
      CASE WHEN mr.applied_spec ? 'mysqlVersion' THEN 'mysql' ELSE 'postgres' END AS engine
    FROM managed_resources mr JOIN environments e ON (e.organization_id,e.id)=(mr.organization_id,mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
    WHERE mr.organization_id=$1 AND mr.id=$2 AND mr.resource_type='database' AND mr.applied_spec IS NOT NULL
    ${lock ? 'FOR SHARE OF mr, e, ct' : ''}`, [organizationId, id]);
  let target = managed.rows[0];
  if (!target) {
    const external = await db.query<DatabaseTarget & { disconnected: boolean }>(`
      SELECT er.organization_id AS "organizationId", er.id, er.native_name AS name, ct.project_id AS "projectId", er.region,
        ct.id AS "cloudTargetId", NULL AS "applicationId", NULL AS "environmentId", NULL AS "environmentName",
        NULL AS "protectionTier", ct.disconnected_at IS NOT NULL AS disconnected,
        CASE WHEN er.metadata->>'databaseVersion' LIKE 'MYSQL!_%' ESCAPE '!' THEN 'mysql'
          WHEN er.metadata->>'databaseVersion' LIKE 'POSTGRES!_%' ESCAPE '!' THEN 'postgres' END AS engine
      FROM external_resources er JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(er.organization_id,er.cloud_target_id)
      WHERE er.organization_id=$1 AND er.id=$2 AND er.resource_type='database'
        AND NOT ${foreignInstallSql('er')}
        AND NOT EXISTS (
          ${physicalOwnerSql("'database'", 'ARRAY[er.native_name]', 'ct.project_id', 'er.region')}
        )
      ${lock ? 'FOR SHARE OF er, ct' : ''}`, [organizationId, id]);
    target = external.rows[0];
  }
  if (!target) {
    // Every database admin change (users, logical databases, replicas, settings) resolves here.
    if (isUuid(id) && await isForeignInstallExternal(db, organizationId, id)) throw new DatabaseAdminError(FOREIGN_INSTALL_REFUSAL, 409);
    throw new DatabaseAdminError('Database not found.', 404);
  }
  if (target.disconnected) throw new DatabaseAdminError('Project is disconnected.', 409);
  return target;
}

export async function isExternalReplicaName(
  db: Pool | PoolClient, projectId: string, name: string,
): Promise<boolean> {
  const { rowCount } = await db.query(`
    SELECT 1 FROM managed_resources mr
    JOIN environments e ON (e.organization_id,e.id)=(mr.organization_id,mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
    WHERE ct.project_id=$1 AND mr.resource_type='database' AND mr.status <> 'destroyed'
      AND ${databaseNameMatchesSql('$2')}
    LIMIT 1`, [projectId, [name]]);
  return !rowCount;
}
