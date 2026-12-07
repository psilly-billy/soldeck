import type { Pool } from 'pg';

/**
 * Round 21: a project deleted in Google Cloud (from Soldeck, or found deleted during a check).
 * Additive only: five nullable columns on `cloud_targets`, one check and one new table. No row is rewritten and
 * nothing that was allowed before is refused. Safe to run again.
 *
 * A deleted project is also disconnected (`disconnected_at` is set in the same statement), so
 * everything that already leaves disconnected projects alone (scheduled syncs, deploys, changes)
 * leaves it alone too. The new columns say why it is disconnected:
 *
 * - `google_deleted_at`: when the deletion was asked for in Google Cloud.
 * - `google_deleted_from`: `soldeck` (deleted from Soldeck) or `outside` (Soldeck found it deleted).
 * - `google_deleted_by`: the Google account that deleted it from Soldeck.
 * - `google_purged_at`: when Soldeck learned that Google no longer has the project.
 * - `deleted_dismissed_at`: when the user removed a permanently deleted project from the list.
 *
 * Also round 21: `account_project_reach` remembers, per Google account, whether Google shows it
 * each project Soldeck stores (packages/db/src/project-reach.ts). Soldeck shows a project only to
 * an account that can reach it. `seen_at` is the last time the account could.
 */
export const projectDeletionMigrationSql = `
  ALTER TABLE cloud_targets
    ADD COLUMN IF NOT EXISTS google_deleted_at timestamptz,
    ADD COLUMN IF NOT EXISTS google_deleted_from text CHECK (google_deleted_from IN ('soldeck', 'outside')),
    ADD COLUMN IF NOT EXISTS google_deleted_by text,
    ADD COLUMN IF NOT EXISTS google_purged_at timestamptz,
    ADD COLUMN IF NOT EXISTS deleted_dismissed_at timestamptz,
    DROP CONSTRAINT IF EXISTS cloud_targets_google_deleted_shape,
    ADD CONSTRAINT cloud_targets_google_deleted_shape CHECK (
      (google_deleted_at IS NULL AND google_deleted_from IS NULL AND google_deleted_by IS NULL
        AND google_purged_at IS NULL AND deleted_dismissed_at IS NULL)
      OR (google_deleted_at IS NOT NULL AND google_deleted_from IS NOT NULL AND disconnected_at IS NOT NULL)
    );

  CREATE TABLE IF NOT EXISTS account_project_reach (
    account text NOT NULL,
    project_id text NOT NULL,
    reachable boolean NOT NULL,
    checked_at timestamptz NOT NULL,
    seen_at timestamptz,
    PRIMARY KEY (account, project_id)
  );
`;

export async function migrateProjectDeletion(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532055)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 55');
    if (!applied.rowCount) {
      await client.query(projectDeletionMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (55)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
