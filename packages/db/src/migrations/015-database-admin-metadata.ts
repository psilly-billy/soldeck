import type { Pool } from 'pg';

export async function migrateDatabaseAdminMetadata(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532015)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 15');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE database_admin_mutations
          ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb
          CHECK (jsonb_typeof(metadata) = 'object');
        INSERT INTO soldeck_migrations (version) VALUES (15);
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
