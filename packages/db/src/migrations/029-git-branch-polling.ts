import type { Pool } from 'pg';

export async function migrateGitBranchPolling(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532029)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 29');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployment_sources
          ADD COLUMN branch_poll_tip text,
          ADD COLUMN branch_poll_after timestamptz,
          ADD COLUMN branch_poll_claim uuid,
          ADD COLUMN last_branch_poll jsonb;
        CREATE INDEX deployment_source_branch_poll_due ON deployment_sources
          (branch_poll_after, organization_id, environment_id, managed_resource_id)
          WHERE branch_poll_after IS NOT NULL AND config->>'pushDetection' = 'poll';
        ALTER TABLE github_app_installations ADD COLUMN branch_poll_after timestamptz;
        ALTER TABLE deployments ADD COLUMN branch_poll_id uuid;
        CREATE UNIQUE INDEX deployment_branch_poll_id ON deployments (branch_poll_id) WHERE branch_poll_id IS NOT NULL;
        INSERT INTO soldeck_migrations (version) VALUES (29);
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
