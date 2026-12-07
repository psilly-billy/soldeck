import type { Pool } from 'pg';

export const activeStateMoveStatusesSql = "('awaiting_confirmation', 'queued', 'running')";

/**
 * Records each cloud target's OpenTofu state location (a bucket inside the project, or the legacy
 * shared bucket from SOLDECK_STATE_BUCKET) and adds the `state_bucket_move` operation type. Every
 * operation type value from 044 is kept. The legacy backfill happens in the worker, not here: the
 * migration never reads the environment.
 */
export const projectStateBucketsMigrationSql = `
  ALTER TABLE cloud_targets
    ADD COLUMN state_bucket text,
    ADD COLUMN state_bucket_source text CHECK (state_bucket_source IN ('project', 'legacy')),
    ADD COLUMN state_bucket_previous text,
    ADD COLUMN state_bucket_ensured_at timestamptz,
    ADD COLUMN state_bucket_moved_at timestamptz,
    ADD COLUMN state_bucket_error jsonb,
    ADD CONSTRAINT cloud_targets_state_bucket_pair CHECK ((state_bucket IS NULL) = (state_bucket_source IS NULL)),
    ADD CONSTRAINT cloud_targets_state_bucket_name CHECK (
      state_bucket IS NULL OR state_bucket ~ '^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$'
    ),
    ADD CONSTRAINT cloud_targets_state_bucket_error_shape CHECK (
      state_bucket_error IS NULL OR jsonb_typeof(state_bucket_error) = 'object'
    );

  ALTER TABLE operations
    DROP CONSTRAINT operations_operation_type_check,
    ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN (
      'job_run', 'db_backup', 'db_restore', 'db_clone', 'db_start', 'db_stop',
      'db_restart', 'db_failover', 'db_export', 'db_import', 'db_promote_replica',
      'service_traffic_update', 'service_rollback', 'external_revision_rollback', 'external_secret_rotate',
      'bucket_delete', 'bucket_empty_and_delete', 'db_backup_delete', 'state_bucket_move'
    )),
    ADD CONSTRAINT state_bucket_move_parameters_check CHECK (
      operation_type <> 'state_bucket_move' OR (
        ownership = 'managed'
        AND resource_id = cloud_target_id
        AND environment_id IS NULL
        AND parameters->>'projectId' = resource_name
        AND parameters->>'requestId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND jsonb_typeof(parameters->'sourceBucket') = 'string'
      ) IS TRUE
    );

  CREATE UNIQUE INDEX operations_active_state_move ON operations (organization_id, cloud_target_id)
    WHERE operation_type = 'state_bucket_move' AND status IN ${activeStateMoveStatusesSql};
  CREATE UNIQUE INDEX operations_state_move_request ON operations (organization_id, (parameters->>'requestId'))
    WHERE operation_type = 'state_bucket_move';
`;

export async function migrateProjectStateBuckets(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532045)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 45');
    if (!applied.rowCount) {
      await client.query(projectStateBucketsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (45)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
