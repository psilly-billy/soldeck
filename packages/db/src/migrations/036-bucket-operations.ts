import type { Pool } from 'pg';

export const bucketOperationTypesSql = "('bucket_delete', 'bucket_empty_and_delete')";
export const activeBucketStatusesSql = "('queued', 'awaiting_confirmation', 'running')";

export const bucketOperationsMigrationSql = `
  ALTER TABLE operations
    DROP CONSTRAINT operations_operation_type_check,
    ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN (
      'job_run', 'db_backup', 'db_restore', 'db_clone', 'db_start', 'db_stop',
      'db_restart', 'db_failover', 'db_export', 'db_import', 'db_promote_replica',
      'service_traffic_update', 'service_rollback', 'external_revision_rollback', 'external_secret_rotate',
      'bucket_delete', 'bucket_empty_and_delete'
    )),
    ADD CONSTRAINT bucket_operation_parameters_check CHECK (
      operation_type NOT IN ${bucketOperationTypesSql} OR (
        ownership = 'external'
        AND parameters->>'projectId' ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$'
        AND parameters->>'requestId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND jsonb_typeof(parameters->'expectedIdentity') = 'object'
        AND parameters #>> '{expectedIdentity,projectId}' = parameters->>'projectId'
        AND parameters #>> '{expectedIdentity,bucketName}' = resource_name
        AND jsonb_typeof(parameters #> '{expectedIdentity,projectNumber}') = 'string'
        AND parameters #>> '{expectedIdentity,projectNumber}' ~ '^[1-9][0-9]*$'
        AND parameters #>> '{expectedIdentity,timeCreated}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        AND jsonb_typeof(parameters->'expectedMetageneration') = 'string'
        AND parameters->>'expectedMetageneration' ~ '^[1-9][0-9]*$'
        AND parameters->>'bucketNameConfirmation' = resource_name
        AND parameters->'externalWriteConfirmed' = 'true'::jsonb
        AND parameters->'emptyBeforeDelete' = to_jsonb(operation_type = 'bucket_empty_and_delete')
        AND jsonb_typeof(parameters->'protectedEnvironmentConfirmations') = 'array'
      ) IS TRUE
    );

  CREATE UNIQUE INDEX operations_active_bucket_unique ON operations (resource_name)
    WHERE operation_type IN ${bucketOperationTypesSql} AND status IN ${activeBucketStatusesSql};
  CREATE UNIQUE INDEX operations_bucket_request_unique ON operations (organization_id, (parameters->>'requestId'))
    WHERE operation_type IN ${bucketOperationTypesSql};

  CREATE TABLE bucket_discovery_tombstones (
    project_id text NOT NULL,
    bucket_name text NOT NULL,
    deleted_at timestamptz NOT NULL,
    PRIMARY KEY (project_id, bucket_name)
  );
`;

export async function migrateBucketOperations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532036)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 36');
    if (!applied.rowCount) {
      await client.query(bucketOperationsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (36)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

