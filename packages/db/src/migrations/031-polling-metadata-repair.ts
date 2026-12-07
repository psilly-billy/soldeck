import type { Pool } from 'pg';

/** Early version-29 installations predate these additions to polling metadata. */
export async function migratePollingMetadataRepair(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532031)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 31');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployment_sources ADD COLUMN IF NOT EXISTS last_branch_poll jsonb;
        ALTER TABLE github_app_installations ADD COLUMN IF NOT EXISTS branch_poll_after timestamptz;
        INSERT INTO soldeck_migrations (version) VALUES (31);
      `);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
