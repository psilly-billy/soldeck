import type { Pool } from 'pg';

export async function migrateGitHubAppInstallations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532026)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 26');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE github_app_installations (
          id text PRIMARY KEY,
          organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          account_id text NOT NULL,
          account_login text NOT NULL,
          connected_by text NOT NULL,
          github_installer text NOT NULL,
          connected_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (organization_id, id)
        );
        ALTER TABLE deployment_sources
          ADD COLUMN github_installation_id text,
          ADD COLUMN github_repository_id text,
          ADD CONSTRAINT deployment_source_github_ownership
            FOREIGN KEY (organization_id, github_installation_id) REFERENCES github_app_installations (organization_id, id),
          ADD CONSTRAINT deployment_source_github_pair
            CHECK ((github_installation_id IS NULL) = (github_repository_id IS NULL)),
          ADD CONSTRAINT deployment_source_github_identity
            CHECK (github_installation_id IS NOT DISTINCT FROM (config->>'githubInstallationId')
              AND github_repository_id IS NOT DISTINCT FROM (config->>'githubRepositoryId'));
        CREATE INDEX deployment_source_github_push
          ON deployment_sources (github_installation_id, github_repository_id, (config->>'branch'))
          WHERE github_installation_id IS NOT NULL;
        INSERT INTO soldeck_migrations (version) VALUES (26);
      `);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
