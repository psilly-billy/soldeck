import type { Pool } from 'pg';

/**
 * "Review changes to resources before they are applied", per Environment, and the approval of a change's
 * one-time project setup.
 *
 * - `environments.review_changes`: when true, a change to resources in a Standard Environment
 *   stops at its preview and waits until someone applies it, like a Protected Environment (which
 *   always waits). Environments that already exist keep what they did before (false). Soldeck's
 *   pages create new Environments with it on; the column default stays false so a row written
 *   without it keeps the old behaviour.
 * - `structural_changes.setup_approved_at`: set when someone approved the project setup a waiting
 *   change needs before its preview can be made (Soldeck's records bucket). Approving that setup is
 *   not approving the change itself: the change still waits at its real preview.
 *
 * Additive only: two new columns, and no existing row changes meaning. An older Soldeck worker
 * still running on this database does not read the new setting and would apply changes without
 * waiting, so stop every older process before upgrading. Safe to run again.
 */
export const reviewChangesMigrationSql = `
  ALTER TABLE environments ADD COLUMN IF NOT EXISTS review_changes boolean NOT NULL DEFAULT false;
  ALTER TABLE structural_changes ADD COLUMN IF NOT EXISTS setup_approved_at timestamptz;
`;

export async function migrateReviewChanges(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532057)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 57');
    if (!applied.rowCount) {
      await client.query(reviewChangesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (57)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
