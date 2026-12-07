import type { Pool } from 'pg';

/**
 * Round 18: deleting an Application removes everything it owns in Google Cloud, then Soldeck's
 * records. The run is tracked here so it survives a reload and a worker restart, shows per-resource
 * progress, and can be retried or cancelled after a partial failure.
 * Additive only: one new table and its indexes. Nothing existing is changed.
 *
 * `application_id` is a plain column (no foreign key): the row is the record of the deletion and
 * must outlive the Application it removed.
 */
export const applicationDeletionsMigrationSql = `
  CREATE TABLE IF NOT EXISTS application_deletions (
    organization_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    application_id uuid NOT NULL,
    application_name text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'incomplete', 'cancelled', 'completed')),
    requested_by text NOT NULL,
    scope_digest text NOT NULL,
    database_backup jsonb,
    confirmed_overrides text[] NOT NULL DEFAULT '{}',
    attempt integer NOT NULL DEFAULT 1,
    plan jsonb NOT NULL,
    error_message text,
    worker_lease_token uuid,
    worker_lease_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    PRIMARY KEY (organization_id, id)
  );

  -- One deletion at a time per Application (running, or waiting for Retry / Cancel).
  CREATE UNIQUE INDEX IF NOT EXISTS application_deletion_active_application
    ON application_deletions (organization_id, application_id)
    WHERE status IN ('running', 'incomplete');
`;

export async function migrateApplicationDeletions(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532053)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 53');
    if (!applied.rowCount) {
      await client.query(applicationDeletionsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (53)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
