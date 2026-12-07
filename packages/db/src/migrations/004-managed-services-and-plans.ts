import type { Pool } from 'pg';

export async function migrateManagedResources(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532001)');
    const applied = await client.query('SELECT version FROM soldeck_migrations WHERE version = 4');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE managed_resources (
          organization_id uuid NOT NULL,
          environment_id uuid NOT NULL,
          id uuid NOT NULL DEFAULT gen_random_uuid(),
          resource_type text NOT NULL CHECK (resource_type IN ('service', 'job', 'database', 'secret', 'bucket')),
          name text NOT NULL,
          compute_driver text CHECK (compute_driver = 'cloud_run'),
          spec jsonb NOT NULL,
          applied_spec jsonb,
          status text NOT NULL CHECK (status IN ('pending', 'healthy', 'failed')),
          console_url text,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (organization_id, environment_id, id),
          UNIQUE (organization_id, environment_id, resource_type, name),
          FOREIGN KEY (organization_id, environment_id) REFERENCES environments(organization_id, id)
        );

        CREATE TABLE structural_changes (
          organization_id uuid NOT NULL,
          environment_id uuid NOT NULL,
          id uuid NOT NULL DEFAULT gen_random_uuid(),
          resource_id uuid NOT NULL,
          action text NOT NULL CHECK (action IN ('plan_apply', 'destroy')),
          status text NOT NULL CHECK (status IN ('draft', 'planning', 'awaiting_confirmation', 'applying', 'succeeded', 'failed')),
          diff_summary jsonb,
          plan_output text,
          plan_ref text,
          confirmation_token uuid,
          confirmed_at timestamptz,
          error_message text,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          completed_at timestamptz,
          PRIMARY KEY (organization_id, id),
          FOREIGN KEY (organization_id, environment_id, resource_id)
            REFERENCES managed_resources(organization_id, environment_id, id)
        );

        CREATE UNIQUE INDEX structural_change_active_environment
          ON structural_changes (organization_id, environment_id)
          WHERE status IN ('planning', 'awaiting_confirmation', 'applying');
        CREATE INDEX structural_change_environment_history
          ON structural_changes (organization_id, environment_id, created_at DESC, id);
      `);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (4)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
