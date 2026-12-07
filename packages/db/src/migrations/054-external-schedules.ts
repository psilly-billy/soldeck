import type { Pool } from 'pg';
import { externalResourceDeleteTypeSql } from './052-external-resource-delete';

/**
 * Round 19: Cloud Scheduler jobs made outside Soldeck are listed with the other resources Soldeck
 * did not create (resource type `schedule`) and can be deleted the same way.
 * Additive only: one more value in two CHECK constraints. Every value allowed before is still
 * allowed, no row is rewritten, and no table, column or index is added or removed.
 *
 * - `external_resources.resource_type` also accepts `schedule`.
 * - The parameters of an `external_resource_delete` operation may name `schedule` as the kind.
 *   Everything else in that check is copied unchanged from migration 052.
 */
export const externalSchedulesMigrationSql = `
  ALTER TABLE external_resources
    DROP CONSTRAINT IF EXISTS external_resources_resource_type_check,
    ADD CONSTRAINT external_resources_resource_type_check
      CHECK (resource_type IN ('service', 'job', 'database', 'secret', 'bucket', 'schedule'));

  ALTER TABLE operations
    DROP CONSTRAINT IF EXISTS external_resource_delete_parameters_check,
    ADD CONSTRAINT external_resource_delete_parameters_check CHECK (
      operation_type <> ${externalResourceDeleteTypeSql} OR (
        ownership = 'external'
        AND environment_id IS NULL
        AND parameters->>'projectId' ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$'
        AND parameters->>'resourceType' IN ('service', 'job', 'database', 'secret', 'schedule')
        AND jsonb_typeof(parameters->'region') = 'string'
        AND parameters->>'nameConfirmation' = resource_name
        AND (parameters->>'resourceType' <> 'database'
          OR jsonb_typeof(parameters->'replicaOf') = 'string'
          OR parameters #>> '{backup,mode}' IN ('final_backup', 'none'))
      ) IS TRUE
    );
`;

export async function migrateExternalSchedules(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532054)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 54');
    if (!applied.rowCount) {
      await client.query(externalSchedulesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (54)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
