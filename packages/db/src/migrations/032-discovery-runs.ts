import type { Pool } from 'pg';

export async function migrateDiscoveryRuns(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532032)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 32');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE discovery_runs (
          organization_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          discovery_id uuid NOT NULL,
          requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          inventory jsonb NOT NULL,
          architecture jsonb NOT NULL,
          PRIMARY KEY (organization_id, cloud_target_id, discovery_id),
          FOREIGN KEY (organization_id, cloud_target_id)
            REFERENCES cloud_targets(organization_id, id) ON DELETE CASCADE
        );
        CREATE INDEX discovery_runs_target_requested_at
          ON discovery_runs (organization_id, cloud_target_id, requested_at DESC);
        INSERT INTO soldeck_migrations (version) VALUES (32);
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
