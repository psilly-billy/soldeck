import type { Pool } from 'pg';

export const hardeningPr3MigrationSql = `
  ALTER TABLE cloud_audits
    ADD COLUMN worker_lease_token uuid,
    ADD COLUMN worker_lease_expires_at timestamptz;
  ALTER TABLE environment_teardowns
    ADD COLUMN audit_resources jsonb CHECK (audit_resources IS NULL OR jsonb_typeof(audit_resources) = 'array'),
    ADD COLUMN worker_lease_token uuid,
    ADD COLUMN worker_lease_expires_at timestamptz;
  ALTER TABLE worker_heartbeats ADD COLUMN provisioning_configured boolean NOT NULL DEFAULT false;
  CREATE INDEX cloud_targets_project_org_id_idx ON cloud_targets (project_id, organization_id, id);
`;

export async function migrateHardeningPr3(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532042)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 42');
    if (!applied.rowCount) {
      await client.query(hardeningPr3MigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (42)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
