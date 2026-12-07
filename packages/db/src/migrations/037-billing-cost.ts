import type { Pool } from 'pg';

export const billingCostMigrationSql = `
  CREATE TABLE billing_export_configs (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    billing_project_id text NOT NULL CHECK (billing_project_id ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$'),
    dataset_id text NOT NULL CHECK (char_length(dataset_id) <= 1024 AND dataset_id ~ '^[A-Za-z0-9_]+$'),
    table_name text NOT NULL CHECK (char_length(table_name) <= 1024 AND table_name ~ '^[A-Za-z0-9_]+$'),
    revision uuid NOT NULL,
    updated_at timestamptz NOT NULL,
    updated_by text NOT NULL,
    PRIMARY KEY (organization_id, cloud_target_id),
    FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id) ON DELETE CASCADE
  );

  CREATE TABLE billing_cost_snapshots (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    config_revision uuid,
    connection jsonb,
    budgets jsonb,
    costs jsonb,
    observed_at timestamptz,
    attempted_at timestamptz,
    next_refresh_at timestamptz,
    refresh_token uuid,
    refresh_expires_at timestamptz,
    PRIMARY KEY (organization_id, cloud_target_id),
    FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id) ON DELETE CASCADE
  );
`;

export async function migrateBillingCost(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532037)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 37');
    if (!applied.rowCount) {
      await client.query(billingCostMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (37)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
