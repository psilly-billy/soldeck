import type { Pool } from 'pg';

/**
 * A GitHub connection belongs to the Google account that made it.
 *
 * `github_app_installations` keeps one row per GitHub App installation (a GitHub account or
 * organisation where the App is installed), as before. The new table `github_app_connections` says
 * which Google accounts connected that installation in Soldeck: one row per Google account, made
 * when that account finished GitHub's own check that it may use the installation. An account sees
 * and uses an installation only through its own row (packages/db/src/github-app-installations.ts).
 *
 * Additive only: one new table. No existing row is changed and nothing that was stored is removed,
 * so an older Soldeck process still running on this database keeps working. Safe to run again.
 *
 * Existing installations:
 * - Connected by a Google account (`connected_by` is an email address): that account gets the
 *   connection, with the same time and GitHub user.
 * - Connected before Soldeck signed in with Google (`connected_by` is not an email address): no
 *   Google account gets it, because Soldeck cannot know whose it was. Deployments already set up
 *   from it keep deploying; choosing repositories from it again needs "Connect GitHub" once, which
 *   asks GitHub.
 */
export const githubConnectionsMigrationSql = `
  CREATE TABLE IF NOT EXISTS github_app_connections (
    organization_id uuid NOT NULL,
    installation_id text NOT NULL,
    google_account text NOT NULL CHECK (google_account <> '' AND google_account = lower(btrim(google_account))),
    github_installer text NOT NULL,
    connected_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (installation_id, google_account),
    FOREIGN KEY (organization_id, installation_id)
      REFERENCES github_app_installations (organization_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS github_app_connections_account
    ON github_app_connections (organization_id, google_account);

  INSERT INTO github_app_connections (organization_id, installation_id, google_account, github_installer, connected_at)
  SELECT organization_id, id, lower(btrim(connected_by)), github_installer, connected_at
  FROM github_app_installations
  WHERE btrim(connected_by) ~ '^[^@[:space:]]+@[^@[:space:]]+$'
  ON CONFLICT (installation_id, google_account) DO NOTHING;
`;

export async function migrateGitHubConnections(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532056)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 56');
    if (!applied.rowCount) {
      await client.query(githubConnectionsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (56)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
