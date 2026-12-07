import type { Pool } from 'pg';

export async function migrateDatabaseAdminMutations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532012)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 12');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE database_admin_mutations (
          organization_id uuid NOT NULL REFERENCES organizations(id),
          id uuid NOT NULL,
          database_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          application_id uuid,
          environment_id uuid,
          project_id text NOT NULL,
          instance_name text NOT NULL,
          region text NOT NULL,
          kind text NOT NULL,
          object_name text NOT NULL,
          user_type text,
          user_host text,
          requested_by text NOT NULL,
          requested_role text NOT NULL,
          confirmed_by text,
          status text NOT NULL CHECK (status IN ('running','succeeded','failed','recovery_required')),
          stage text NOT NULL CHECK (stage IN ('reserved','validating','staging_secret','secret_staged',
            'submitting','polling','sql_succeeded','publishing_secret','secret_published','rollout_pending',
            'complete','submission_unknown','recovery_required')),
          worker_lease_token uuid,
          worker_lease_expires_at timestamptz,
          reconcile_after timestamptz,
          submission_started_at timestamptz,
          provider_operation_project text,
          provider_operation_name text,
          staging_secret_id text,
          staging_secret_version text CHECK (staging_secret_version ~ '^[1-9][0-9]*$'),
          destination_secret_id text,
          destination_secret_version text CHECK (destination_secret_version ~ '^[1-9][0-9]*$'),
          secret_rollout text NOT NULL DEFAULT 'not_applicable' CHECK (secret_rollout IN
            ('queued','awaiting_confirmation','manual_required','not_applicable')),
          rollout_change_id uuid,
          rollout_applied_at timestamptz,
          cleanup_state text NOT NULL DEFAULT 'not_required' CHECK (cleanup_state IN ('not_required','pending','complete','failed')),
          recovery_code text,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          completed_at timestamptz,
          reservation_released_at timestamptz,
          PRIMARY KEY (organization_id,id),
          FOREIGN KEY (organization_id,cloud_target_id) REFERENCES cloud_targets(organization_id,id),
          FOREIGN KEY (organization_id,application_id) REFERENCES applications(organization_id,id) ON DELETE SET NULL (application_id),
          FOREIGN KEY (organization_id,environment_id) REFERENCES environments(organization_id,id) ON DELETE SET NULL (environment_id),
          CHECK ((provider_operation_project IS NULL) = (provider_operation_name IS NULL))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS database_admin_active_reservation
          ON database_admin_mutations (project_id, instance_name) WHERE reservation_released_at IS NULL;
        CREATE INDEX database_admin_reconcile_after ON database_admin_mutations(reconcile_after)
          WHERE reservation_released_at IS NULL OR status = 'running' OR cleanup_state IN ('pending','failed');
        CREATE INDEX database_admin_history ON database_admin_mutations(organization_id,database_id,created_at DESC);
        CREATE INDEX database_admin_provider_operation ON database_admin_mutations(provider_operation_project,provider_operation_name)
          WHERE provider_operation_name IS NOT NULL;
        ALTER TABLE operations ADD COLUMN requested_by text, ADD COLUMN requested_role text, ADD COLUMN confirmed_by text;
        UPDATE operations SET requested_by = 'legacy local operator', requested_role = 'operator';
        INSERT INTO soldeck_migrations (version) VALUES (12);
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
