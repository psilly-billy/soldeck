import type { Pool, PoolClient } from 'pg';

export const operationsMigrationSql = `
  CREATE TABLE IF NOT EXISTS operations (
    organization_id uuid NOT NULL REFERENCES organizations(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    operation_type text NOT NULL
      CHECK (operation_type IN (
        'job_run',
        'db_backup',
        'db_restore',
        'db_clone',
        'external_revision_rollback',
        'external_secret_rotate'
      )),
    ownership text NOT NULL CHECK (ownership IN ('managed', 'external')),
    resource_id uuid NOT NULL,
    resource_name text NOT NULL,
    cloud_target_id uuid NOT NULL,
    application_id uuid,
    environment_id uuid,
    target_environment_name text,
    status text NOT NULL
      CHECK (status IN ('awaiting_confirmation', 'queued', 'running', 'succeeded', 'failed')),
    preview_summary text,
    parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
    logs text[] NOT NULL DEFAULT '{}',
    exit_code integer,
    result jsonb,
    error_message text,
    confirmation_token uuid,
    confirmed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, cloud_target_id)
      REFERENCES cloud_targets(organization_id, id)
  );

  CREATE INDEX IF NOT EXISTS operations_org_history_idx
    ON operations (organization_id, created_at DESC, id);

  CREATE INDEX IF NOT EXISTS operations_org_resource_idx
    ON operations (organization_id, resource_id, created_at DESC, id);

  CREATE INDEX IF NOT EXISTS operations_org_environment_idx
    ON operations (organization_id, environment_id, created_at DESC, id)
    WHERE environment_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS database_backups (
    organization_id uuid NOT NULL REFERENCES organizations(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    ownership text NOT NULL CHECK (ownership IN ('managed', 'external')),
    database_id uuid NOT NULL,
    database_name text NOT NULL,
    cloud_target_id uuid NOT NULL,
    environment_id uuid,
    operation_id uuid,
    external_backup_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
    size_bytes bigint,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, cloud_target_id)
      REFERENCES cloud_targets(organization_id, id),
    FOREIGN KEY (organization_id, operation_id)
      REFERENCES operations(organization_id, id)
  );

  CREATE INDEX IF NOT EXISTS database_backups_org_db_idx
    ON database_backups (organization_id, ownership, database_id, created_at DESC, id);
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

export async function migrateOperations(pool: Pool): Promise<void> {
  await runInTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(64532007)');
    await client.query('CREATE TABLE IF NOT EXISTS soldeck_migrations (version integer PRIMARY KEY)');
    await client.query(operationsMigrationSql);
    await client.query('INSERT INTO soldeck_migrations (version) VALUES (7) ON CONFLICT DO NOTHING');
  });
}
