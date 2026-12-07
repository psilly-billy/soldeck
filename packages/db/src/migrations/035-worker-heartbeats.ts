import type { Pool } from 'pg';

export async function migrateWorkerHeartbeats(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532035)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 35');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE worker_heartbeats (
          organization_id uuid NOT NULL REFERENCES organizations(id),
          worker_id uuid NOT NULL,
          schema_version integer NOT NULL CHECK (schema_version > 0),
          started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          stopped_at timestamptz,
          PRIMARY KEY (organization_id, worker_id)
        );
        CREATE INDEX worker_heartbeats_active ON worker_heartbeats
          (organization_id, last_seen_at DESC) WHERE stopped_at IS NULL;
        -- The migration named 005 records version 8. Version 22 was skipped.
        -- Record both historical slots so new readiness checks can require a contiguous ledger.
        INSERT INTO soldeck_migrations (version) VALUES (5), (22) ON CONFLICT DO NOTHING;
        INSERT INTO soldeck_migrations (version) VALUES (35);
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
