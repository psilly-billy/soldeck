import type { Pool } from 'pg';

export async function migrateOperationProviderHandles(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532011)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 11');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE operations
          ADD COLUMN worker_lease_token uuid,
          ADD COLUMN worker_lease_expires_at timestamptz,
          ADD COLUMN reconcile_after timestamptz,
          ADD COLUMN reconciliation jsonb;
        CREATE TABLE IF NOT EXISTS operation_provider_steps (
          organization_id uuid NOT NULL,
          operation_id uuid NOT NULL,
          step_key text NOT NULL,
          attempt_id uuid NOT NULL,
          state text NOT NULL CHECK (
            state IN ('submitting', 'submitted', 'succeeded', 'failed', 'submission_unknown')
          ),
          provider_operation_project text,
          provider_operation_name text,
          submission_started_at timestamptz NOT NULL,
          provider_submitted_at timestamptz,
          terminal_snapshot jsonb,
          last_error_code text,
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (organization_id, operation_id, step_key),
          FOREIGN KEY (organization_id, operation_id) REFERENCES operations (organization_id, id),
          CHECK ((provider_operation_project IS NULL) = (provider_operation_name IS NULL))
        );
        CREATE INDEX IF NOT EXISTS operations_reconcile_after
          ON operations(reconcile_after) WHERE status = 'running';
        CREATE INDEX IF NOT EXISTS operation_provider_steps_handle
          ON operation_provider_steps(provider_operation_project, provider_operation_name)
          WHERE provider_operation_name IS NOT NULL;
      `);
      const conflicts = await client.query<{ ids: string[] }>(`
        SELECT array_agg(id ORDER BY id) AS ids FROM operations
        WHERE operation_type = 'db_clone'
          AND status IN ('awaiting_confirmation', 'queued', 'running')
          AND parameters->>'targetProjectId' IS NOT NULL
          AND parameters->>'targetInstanceName' IS NOT NULL
        GROUP BY organization_id, parameters->>'targetProjectId', parameters->>'targetInstanceName'
        HAVING count(*) > 1
      `);
      if (conflicts.rows.length) {
        throw new Error(`Resolve conflicting active clone destinations before migrating. Operation IDs: ${conflicts.rows.flatMap(row => row.ids).join(', ')}`);
      }
      await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS operations_active_clone_destination
        ON operations (organization_id, (parameters->>'targetProjectId'), (parameters->>'targetInstanceName'))
        WHERE operation_type = 'db_clone'
          AND status IN ('awaiting_confirmation', 'queued', 'running')
          AND parameters->>'targetProjectId' IS NOT NULL
          AND parameters->>'targetInstanceName' IS NOT NULL;

        WITH legacy AS (
          UPDATE operations o SET reconciliation = jsonb_build_object(
            'state', 'submission_unknown', 'nextAttemptAt', NULL,
            'message', 'Operation was running before durable handle tracking was enabled. Inspect Cloud SQL operation history before retrying.'
          )
          WHERE o.status = 'running' AND left(o.operation_type, 3) = 'db_'
            AND NOT EXISTS (SELECT 1 FROM operation_provider_steps s
              WHERE s.organization_id = o.organization_id AND s.operation_id = o.id)
          RETURNING organization_id, id, created_at
        )
        INSERT INTO operation_provider_steps
          (organization_id, operation_id, step_key, attempt_id, state, submission_started_at)
        SELECT organization_id, id, 'primary', gen_random_uuid(), 'submission_unknown', created_at
        FROM legacy;

        INSERT INTO soldeck_migrations (version) VALUES (11);
      `);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
