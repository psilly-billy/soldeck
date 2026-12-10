import type { Pool } from 'pg';

/**
 * Image cleanup choices per Environment: how many revisions and images of each service or job Soldeck keeps in
 * its Artifact Registry repository, after how many days an unused image is deleted, and whether
 * Artifact Registry only reports what it would delete (dry run).
 *
 * - `environments.image_keep_count` (default 10), `environments.image_keep_days` (default 30),
 *   `environments.image_cleanup_dry_run` (default false).
 *
 * Additive only. The columns hold what the user wants; nothing changes in Google Cloud because of
 * them until the user applies the image cleanup preview of the Environment (an existing repository)
 * or a deploy from GitHub creates a new repository. Safe to run again. There is no way back: once
 * a database has this schema, an older Soldeck refuses to start against it (schema-guard.ts), so
 * stop every older process and keep a copy of the database before upgrading.
 */
export const imageCleanupMigrationSql = `
  ALTER TABLE environments
    ADD COLUMN IF NOT EXISTS image_keep_count integer NOT NULL DEFAULT 10,
    ADD COLUMN IF NOT EXISTS image_keep_days integer NOT NULL DEFAULT 30,
    ADD COLUMN IF NOT EXISTS image_cleanup_dry_run boolean NOT NULL DEFAULT false;
  ALTER TABLE environments DROP CONSTRAINT IF EXISTS environments_image_keep_count_check;
  ALTER TABLE environments ADD CONSTRAINT environments_image_keep_count_check CHECK (image_keep_count BETWEEN 1 AND 100);
  ALTER TABLE environments DROP CONSTRAINT IF EXISTS environments_image_keep_days_check;
  ALTER TABLE environments ADD CONSTRAINT environments_image_keep_days_check CHECK (image_keep_days BETWEEN 1 AND 3650);
`;

export async function migrateImageCleanup(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532059)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 59');
    if (!applied.rowCount) {
      await client.query(imageCleanupMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (59)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
