import type { Pool } from 'pg';

export async function migrateGitHubDeploy(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532028)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 28');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE structural_changes ADD COLUMN github_deploy jsonb;
        CREATE UNIQUE INDEX structural_change_github_deploy_request
          ON structural_changes (organization_id, environment_id, (github_deploy->>'requestId'))
          WHERE github_deploy IS NOT NULL;
        INSERT INTO soldeck_migrations (version) VALUES (28);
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
