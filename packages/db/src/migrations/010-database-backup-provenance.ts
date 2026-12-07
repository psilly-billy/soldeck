import type { Pool } from 'pg';

export async function migrateDatabaseBackupProvenance(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532010)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 10');
    if (!applied.rowCount) {
      await client.query('ALTER TABLE database_backups ADD COLUMN IF NOT EXISTS source_project_id text');
      await client.query(BACKFILL_PROVENANCE);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (10)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const BACKFILL_PROVENANCE = `
  UPDATE database_backups backup
  SET source_project_id = COALESCE(
    (SELECT NULLIF(btrim(op.parameters->>'projectId'), '')
     FROM operations op
     WHERE op.organization_id = backup.organization_id AND op.id = backup.operation_id),
    (SELECT NULLIF(btrim(target.project_id), '')
     FROM cloud_targets target
     WHERE target.organization_id = backup.organization_id AND target.id = backup.cloud_target_id)
  )
  WHERE backup.source_project_id IS NULL
`;
