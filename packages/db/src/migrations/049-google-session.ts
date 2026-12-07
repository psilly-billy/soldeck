import type { Pool } from 'pg';

/**
 * The Google account is the user (round 17). Additive only: two new tables, nothing else changes.
 *
 * - `soldeck_session` is a singleton: the Google account the user confirmed in Soldeck, and when.
 *   Signing out deletes the row. No token, refresh token or password is ever stored: Soldeck uses
 *   the gcloud Application Default Credentials of the machine it runs on.
 * - `account_project_access` caches what an account may do in a GCP project
 *   (`projects.testIamPermissions` against the catalog in packages/core/src/gcp-permissions.ts),
 *   so a page load does not ask Google every time. Rows are re-checked after a short time.
 */
export const googleSessionMigrationSql = `
  CREATE TABLE soldeck_session (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    account text NOT NULL CHECK (length(account) BETWEEN 3 AND 320),
    signed_in_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );

  CREATE TABLE account_project_access (
    account text NOT NULL CHECK (length(account) BETWEEN 3 AND 320),
    project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 100),
    granted jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(granted) = 'array'),
    level text NOT NULL CHECK (level IN ('full', 'partial', 'read_only', 'none')),
    error text,
    checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account, project_id)
  );
`;

export async function migrateGoogleSession(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532049)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 49');
    if (!applied.rowCount) {
      await client.query(googleSessionMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (49)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
