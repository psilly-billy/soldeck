import type { Pool } from 'pg';

export async function migrateDeployments(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532001)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS deployment_sources (
        organization_id uuid NOT NULL,
        environment_id uuid NOT NULL,
        managed_resource_id uuid NOT NULL,
        config jsonb NOT NULL,
        PRIMARY KEY (organization_id, environment_id, managed_resource_id),
        FOREIGN KEY (organization_id, environment_id, managed_resource_id)
          REFERENCES managed_resources(organization_id, environment_id, id)
      );
      CREATE INDEX IF NOT EXISTS deployment_sources_git_ref
        ON deployment_sources (organization_id, (config->>'repo'), (config->>'branch'));

      CREATE TABLE IF NOT EXISTS deployments (
        organization_id uuid NOT NULL,
        environment_id uuid NOT NULL,
        managed_resource_id uuid NOT NULL,
        id uuid NOT NULL DEFAULT gen_random_uuid(),
        source_config jsonb NOT NULL,
        commit_sha text NOT NULL,
        actor text NOT NULL,
        status text NOT NULL CHECK (status IN ('queued', 'building', 'migrating', 'rolling_out', 'succeeded', 'failed', 'rolled_back')),
        revision_name text,
        active boolean NOT NULL DEFAULT false,
        image text,
        webhook_delivery text,
        build_logs text NOT NULL DEFAULT '',
        migration_logs text NOT NULL DEFAULT '',
        rollout_logs text NOT NULL DEFAULT '',
        error_message text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz,
        PRIMARY KEY (organization_id, id),
        FOREIGN KEY (organization_id, environment_id, managed_resource_id)
          REFERENCES managed_resources(organization_id, environment_id, id)
      );
      DO $cascade$
      DECLARE
        fk record;
      BEGIN
        FOR fk IN
          SELECT conrelid::regclass AS child, conname, pg_get_constraintdef(oid) AS definition
          FROM pg_constraint
          WHERE contype = 'f' AND confdeltype = 'a'
            AND conrelid IN ('deployment_sources'::regclass, 'deployments'::regclass)
            AND confrelid IN ('managed_resources'::regclass)
        LOOP
          EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s ON DELETE CASCADE',
            fk.child, fk.conname, fk.conname, fk.definition);
        END LOOP;
      END $cascade$;

      CREATE UNIQUE INDEX IF NOT EXISTS deployment_webhook_delivery
        ON deployments (organization_id, environment_id, managed_resource_id, webhook_delivery);
      CREATE UNIQUE INDEX IF NOT EXISTS deployment_active_revision
        ON deployments (organization_id, environment_id, managed_resource_id) WHERE active;
      CREATE INDEX IF NOT EXISTS deployment_environment_history
        ON deployments (organization_id, environment_id, created_at DESC, id DESC);
      INSERT INTO soldeck_migrations (version) VALUES (6) ON CONFLICT DO NOTHING;
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
