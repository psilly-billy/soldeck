import type { Pool } from 'pg';

export async function migrateServiceAdoption(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532033)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 33');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE managed_resources
          ADD COLUMN adoption jsonb,
          ADD COLUMN released_at timestamptz,
          ADD CONSTRAINT managed_resource_adoption_service CHECK (
            adoption IS NULL OR (
              resource_type = 'service'
              AND compute_driver IS NOT DISTINCT FROM 'cloud_run'
              AND jsonb_typeof(adoption) = 'object'
              AND adoption #>> '{identity,projectId}' IS NOT NULL
              AND adoption #>> '{identity,region}' IS NOT NULL
              AND adoption #>> '{identity,nativeName}' IS NOT NULL
            )
          ),
          ADD CONSTRAINT managed_resource_release_adopted CHECK (released_at IS NULL OR adoption IS NOT NULL);

        CREATE TABLE resource_ownership_changes (
          organization_id uuid NOT NULL,
          id uuid NOT NULL DEFAULT gen_random_uuid(),
          environment_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          actor text NOT NULL,
          request_id text NOT NULL,
          request_digest text NOT NULL,
          action text NOT NULL CHECK (action IN ('adopt', 'release')),
          status text NOT NULL CHECK (status IN (
            'planning', 'awaiting_confirmation', 'executing', 'recovery_required',
            'succeeded', 'failed', 'cancelled', 'expired'
          )),
          project_id text NOT NULL,
          region text NOT NULL,
          native_name text NOT NULL,
          managed_resource_id uuid NOT NULL,
          external_resource_id uuid,
          preview jsonb,
          preview_digest text,
          execution_metadata jsonb,
          receipt jsonb,
          expires_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          completed_at timestamptz,
          error_message text,
          PRIMARY KEY (organization_id, id),
          UNIQUE (organization_id, actor, request_id),
          FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
          FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets (organization_id, id)
        );
        CREATE UNIQUE INDEX ownership_change_active_environment
          ON resource_ownership_changes (organization_id, environment_id)
          WHERE status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required');
        CREATE UNIQUE INDEX ownership_change_active_service
          ON resource_ownership_changes (project_id, region, native_name)
          WHERE status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required');
        CREATE UNIQUE INDEX adopted_service_active_identity ON managed_resources (
          (adoption #>> '{identity,projectId}'),
          (adoption #>> '{identity,region}'),
          (adoption #>> '{identity,nativeName}')
        ) WHERE adoption IS NOT NULL AND released_at IS NULL;
        INSERT INTO soldeck_migrations (version) VALUES (33);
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
