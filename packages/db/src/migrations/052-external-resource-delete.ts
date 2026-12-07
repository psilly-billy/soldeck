import type { Pool } from 'pg';

export const externalResourceDeleteTypeSql = "'external_resource_delete'";
export const activeExternalResourceDeleteStatusesSql = "('queued', 'awaiting_confirmation', 'running')";

/**
 * Round 18: deleting a resource Soldeck did not create (a Cloud Run service or job, a Cloud SQL
 * instance, a secret) is a tracked operation. Additive only: one more value in the operation type
 * constraint (every value from 045 is kept), a shape check for the new type's parameters, and one
 * index so a resource has at most one deletion running.
 */
export const externalResourceDeleteMigrationSql = `
  ALTER TABLE operations
    DROP CONSTRAINT operations_operation_type_check,
    ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN (
      'job_run', 'db_backup', 'db_restore', 'db_clone', 'db_start', 'db_stop',
      'db_restart', 'db_failover', 'db_export', 'db_import', 'db_promote_replica',
      'service_traffic_update', 'service_rollback', 'external_revision_rollback', 'external_secret_rotate',
      'bucket_delete', 'bucket_empty_and_delete', 'db_backup_delete', 'state_bucket_move',
      ${externalResourceDeleteTypeSql}
    )),
    ADD CONSTRAINT external_resource_delete_parameters_check CHECK (
      operation_type <> ${externalResourceDeleteTypeSql} OR (
        ownership = 'external'
        AND environment_id IS NULL
        AND parameters->>'projectId' ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$'
        AND parameters->>'resourceType' IN ('service', 'job', 'database', 'secret')
        AND jsonb_typeof(parameters->'region') = 'string'
        AND parameters->>'nameConfirmation' = resource_name
        AND (parameters->>'resourceType' <> 'database'
          OR jsonb_typeof(parameters->'replicaOf') = 'string'
          OR parameters #>> '{backup,mode}' IN ('final_backup', 'none'))
      ) IS TRUE
    );

  CREATE UNIQUE INDEX operations_active_external_resource_delete
    ON operations (organization_id, resource_id)
    WHERE operation_type = ${externalResourceDeleteTypeSql} AND status IN ${activeExternalResourceDeleteStatusesSql};
`;

export async function migrateExternalResourceDelete(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532052)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 52');
    if (!applied.rowCount) {
      await client.query(externalResourceDeleteMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (52)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
