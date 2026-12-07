import type { Pool, PoolClient } from 'pg';

export const externalResourcesMigrationSql = `
  ALTER TABLE cloud_targets
    ADD COLUMN IF NOT EXISTS last_discovered_at timestamptz;

  CREATE TABLE IF NOT EXISTS external_resources (
    organization_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    cloud_target_id uuid NOT NULL,
    resource_type text NOT NULL
      CHECK (resource_type IN ('service', 'job', 'database', 'secret', 'bucket')),
    native_name text NOT NULL,
    region text NOT NULL,
    status text NOT NULL DEFAULT 'unknown',
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_synced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, cloud_target_id)
      REFERENCES cloud_targets(organization_id, id),
    UNIQUE (organization_id, cloud_target_id, resource_type, region, native_name)
  );

  CREATE INDEX IF NOT EXISTS external_resources_org_target_idx
    ON external_resources (organization_id, cloud_target_id);
`;

async function runInTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function migrateExternalResources(pool: Pool): Promise<void> {
  await runInTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(64532003)');
    await client.query('CREATE TABLE IF NOT EXISTS soldeck_migrations (version integer PRIMARY KEY)');
    await client.query(externalResourcesMigrationSql);
    await client.query('INSERT INTO soldeck_migrations (version) VALUES (3) ON CONFLICT DO NOTHING');
  });
}
