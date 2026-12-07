import type { Pool } from 'pg';

export async function migrateProjectArchitecture(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532030)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 30');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE project_architectures (
          organization_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          discovered_at timestamptz NOT NULL,
          snapshot jsonb NOT NULL,
          PRIMARY KEY (organization_id, cloud_target_id),
          FOREIGN KEY (organization_id, cloud_target_id)
            REFERENCES cloud_targets(organization_id, id)
        );
        INSERT INTO soldeck_migrations (version) VALUES (30);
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
