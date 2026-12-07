import type { Pool } from 'pg';

export async function migrateServiceTrafficControl(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532019)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 19');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE operations
          DROP CONSTRAINT operations_operation_type_check,
          ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN (
            'job_run', 'db_backup', 'db_restore', 'db_clone', 'db_start', 'db_stop',
            'db_restart', 'db_failover', 'db_export', 'db_import', 'db_promote_replica',
            'service_traffic_update', 'service_rollback', 'external_revision_rollback', 'external_secret_rotate'
          ));
        CREATE TABLE service_traffic_controls (
          organization_id uuid NOT NULL,
          project_id text NOT NULL,
          region text NOT NULL,
          native_name text NOT NULL,
          external_writes_enabled boolean NOT NULL DEFAULT false,
          external_writes_updated_by text,
          external_writes_updated_at timestamptz,
          auto_promote_paused boolean NOT NULL DEFAULT false,
          promotion_generation integer NOT NULL DEFAULT 0,
          paused_reason text,
          paused_at timestamptz,
          last_verified_traffic jsonb,
          previous_traffic jsonb,
          last_operation_id uuid,
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (organization_id, project_id, region, native_name)
        );
        CREATE UNIQUE INDEX operations_active_service_traffic_canonical ON operations
          (organization_id, (parameters->>'projectId'), (parameters->>'region'), resource_name)
          WHERE operation_type IN ('service_traffic_update', 'service_rollback', 'external_revision_rollback')
            AND status IN ('awaiting_confirmation', 'queued', 'running')
            AND parameters->>'projectId' IS NOT NULL AND parameters->>'region' IS NOT NULL;
      `);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (19)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
