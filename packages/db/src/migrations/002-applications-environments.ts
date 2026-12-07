import type { Pool } from 'pg';

export async function migrateApplications(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532001)');
    const applied = await client.query('SELECT version FROM soldeck_migrations WHERE version = 2');
    if (applied.rowCount) {
      await client.query('COMMIT');
      return;
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS applications (
        organization_id uuid NOT NULL REFERENCES organizations(id),
        id uuid NOT NULL DEFAULT gen_random_uuid(),
        name text NOT NULL,
        PRIMARY KEY (organization_id, id),
        CONSTRAINT application_name_unique UNIQUE (organization_id, name)
      );

      CREATE TABLE IF NOT EXISTS environments (
        organization_id uuid NOT NULL REFERENCES organizations(id),
        id uuid NOT NULL DEFAULT gen_random_uuid(),
        application_id uuid NOT NULL,
        cloud_target_id uuid NOT NULL,
        name text NOT NULL,
        protection_tier text NOT NULL CHECK (protection_tier IN ('standard', 'protected')),
        PRIMARY KEY (organization_id, id),
        FOREIGN KEY (organization_id, application_id) REFERENCES applications(organization_id, id),
        FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id),
        CONSTRAINT environment_name_unique UNIQUE (organization_id, application_id, name)
      );

      ALTER TABLE audit_log
        ALTER COLUMN cloud_target_id DROP NOT NULL,
        ADD COLUMN IF NOT EXISTS application_id uuid,
        ADD COLUMN IF NOT EXISTS environment_id uuid;

      CREATE INDEX IF NOT EXISTS audit_log_environment_recent
        ON audit_log (organization_id, environment_id, id DESC) WHERE environment_id IS NOT NULL;
    `);
    await client.query('INSERT INTO soldeck_migrations (version) VALUES (2)');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
