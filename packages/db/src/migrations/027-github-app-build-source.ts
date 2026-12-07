import type { Pool } from 'pg';

export async function migrateGitHubAppBuildSource(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532027)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 27');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployments ADD COLUMN IF NOT EXISTS staged_build_source jsonb;
        INSERT INTO soldeck_migrations (version) VALUES (27);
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
