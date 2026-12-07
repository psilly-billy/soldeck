import type { Pool, PoolClient } from 'pg';

export const auditsAndTeardownsMigrationSql = `
  CREATE TABLE IF NOT EXISTS cloud_audits (
    organization_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    cloud_target_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    items jsonb NOT NULL DEFAULT '[]'::jsonb,
    billable_count integer NOT NULL DEFAULT 0,
    orphan_count integer NOT NULL DEFAULT 0,
    error_message text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, cloud_target_id)
      REFERENCES cloud_targets(organization_id, id)
  );

  CREATE INDEX IF NOT EXISTS cloud_audits_target_history
    ON cloud_audits (organization_id, cloud_target_id, created_at DESC, id);

  CREATE TABLE IF NOT EXISTS environment_teardowns (
    organization_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    environment_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('awaiting_confirmation', 'destroying', 'auditing', 'destroyed', 'failed')),
    destroy_preview text,
    confirmation_token uuid,
    confirmed_at timestamptz,
    post_audit_items jsonb NOT NULL DEFAULT '[]'::jsonb,
    remaining_billable_count integer NOT NULL DEFAULT 0,
    error_message text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, environment_id)
      REFERENCES environments(organization_id, id)
  );

  DO $cascade$
  DECLARE
    fk record;
  BEGIN
    FOR fk IN
      SELECT conrelid::regclass AS child, conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE contype = 'f' AND confdeltype = 'a'
        AND conrelid IN ('environment_teardowns'::regclass, 'managed_resources'::regclass, 'structural_changes'::regclass)
        AND confrelid IN ('environments'::regclass, 'managed_resources'::regclass)
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s ON DELETE CASCADE',
        fk.child, fk.conname, fk.conname, fk.definition);
    END LOOP;
  END $cascade$;

  CREATE UNIQUE INDEX IF NOT EXISTS environment_teardown_active_environment
    ON environment_teardowns (organization_id, environment_id)
    WHERE status IN ('awaiting_confirmation', 'destroying', 'auditing');

  CREATE INDEX IF NOT EXISTS environment_teardown_history
    ON environment_teardowns (organization_id, environment_id, created_at DESC, id);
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

export async function migrateAuditsAndTeardowns(pool: Pool): Promise<void> {
  await runInTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(64532008)');
    await client.query('CREATE TABLE IF NOT EXISTS soldeck_migrations (version integer PRIMARY KEY)');
    await client.query(auditsAndTeardownsMigrationSql);
    await client.query('INSERT INTO soldeck_migrations (version) VALUES (8) ON CONFLICT DO NOTHING');
  });
}
