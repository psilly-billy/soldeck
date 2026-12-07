import type { Pool } from 'pg';

export async function migrateProtectedDeploymentBuildIntent(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532021)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 21');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployment_sources ADD COLUMN protected_authorization jsonb;
        ALTER TABLE deployments
          ADD COLUMN protected_git_authorized boolean NOT NULL DEFAULT false,
          ADD COLUMN build_submitted_at timestamptz,
          ADD COLUMN build_id text;
        UPDATE deployments SET build_submitted_at = created_at,
          error_message = 'Cloud Build submission predates durable tracking. Verify the build in Google Cloud before recovering.'
          WHERE status = 'building' AND image IS NULL;
        CREATE INDEX deployments_history_order ON deployments (organization_id, environment_id, created_at DESC, id DESC);
      `);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (21)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
