import type { Pool } from 'pg';

export const iamCapabilitiesMigrationSql = `
  CREATE TABLE target_capability_checks (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    execution_principal text NOT NULL,
    catalog_version integer NOT NULL,
    capabilities jsonb,
    apis jsonb,
    policy jsonb,
    service_accounts jsonb,
    observed_at timestamptz,
    attempted_at timestamptz,
    next_check_at timestamptz,
    refresh_token uuid,
    refresh_expires_at timestamptz,
    invalidated_at timestamptz,
    PRIMARY KEY (organization_id, cloud_target_id),
    FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id) ON DELETE CASCADE
  );

  CREATE TABLE iam_mutation_requests (
    id uuid PRIMARY KEY,
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    request_id uuid NOT NULL,
    payload_hash text NOT NULL,
    action text NOT NULL,
    status text NOT NULL CHECK (status IN ('requested', 'succeeded', 'failed', 'unknown')),
    actor text NOT NULL,
    execution_principal text NOT NULL,
    protected_confirmations jsonb NOT NULL,
    correlation_id uuid NOT NULL,
    result jsonb,
    error_code text,
    error_message text,
    error_status integer,
    created_at timestamptz NOT NULL,
    completed_at timestamptz,
    UNIQUE (organization_id, request_id),
    FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id)
  );
`;

export async function migrateIamCapabilities(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532038)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 38');
    if (!applied.rowCount) {
      await client.query(iamCapabilitiesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (38)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
