import type { Pool } from 'pg';

/** Adds `db_backup_delete` to the operation type constraint. Every value from 036 is kept. */
export const databaseBackupDeleteMigrationSql = `
  ALTER TABLE operations
    DROP CONSTRAINT operations_operation_type_check,
    ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN (
      'job_run', 'db_backup', 'db_restore', 'db_clone', 'db_start', 'db_stop',
      'db_restart', 'db_failover', 'db_export', 'db_import', 'db_promote_replica',
      'service_traffic_update', 'service_rollback', 'external_revision_rollback', 'external_secret_rotate',
      'bucket_delete', 'bucket_empty_and_delete', 'db_backup_delete'
    ));
`;

export async function migrateDatabaseBackupDelete(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532044)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 44');
    if (!applied.rowCount) {
      await client.query(databaseBackupDeleteMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (44)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
