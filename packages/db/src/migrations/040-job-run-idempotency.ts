import type { Pool } from 'pg';

export const jobRunIdempotencyMigrationSql = `
  CREATE TABLE job_run_requests (
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    origin text NOT NULL CHECK (origin IN ('managed', 'external')),
    resource_id uuid NOT NULL,
    request_id uuid NOT NULL,
    request_hash text NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'submitted', 'submission_unknown', 'failed')),
    response_json jsonb,
    correlation_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, origin, resource_id, request_id)
  );
`;

export async function migrateJobRunIdempotency(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532040)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 40');
    if (!applied.rowCount) {
      await client.query(jobRunIdempotencyMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (40)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
