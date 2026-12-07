import type { Pool } from 'pg';

export async function migrateDeploymentDurability(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532017)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 17');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployments
          ADD COLUMN IF NOT EXISTS migration_submitted_at timestamptz,
          ADD COLUMN IF NOT EXISTS migration_operation_name text;
      `);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (17)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
