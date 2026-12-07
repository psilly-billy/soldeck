import type { Pool } from 'pg';

/**
 * The backup choice made when a Cloud SQL database is deleted (round 16). Additive only: one new
 * nullable column on `managed_resources`. It is written when a database removal or an environment
 * teardown is requested (typed name plus "keep a final backup for N days" or "delete without a
 * final backup"), cleared when the database is edited again, and read by the structural and
 * teardown workers, which refuse to delete a Cloud SQL instance whose row carries no choice.
 */
export const databaseDeletionChoiceMigrationSql = `
  ALTER TABLE managed_resources ADD COLUMN deletion_choice jsonb
    CHECK (deletion_choice IS NULL OR jsonb_typeof(deletion_choice) = 'object');
`;

export async function migrateDatabaseDeletionChoice(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532048)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 48');
    if (!applied.rowCount) {
      await client.query(databaseDeletionChoiceMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (48)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
