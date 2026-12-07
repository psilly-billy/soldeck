import type { Pool } from 'pg';

export async function migrateDeploymentMigrationBackfill(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532018)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 18');
    if (!applied.rowCount) {
      await client.query(`
        UPDATE deployments
          SET migration_submitted_at = COALESCE(migration_submitted_at, created_at)
          WHERE status = 'migrating' AND migration_submitted_at IS NULL;
      `);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (18)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
