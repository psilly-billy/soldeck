import type { Pool } from 'pg';

export const hardeningPr2MigrationSql = `
  ALTER TABLE deployments ADD COLUMN job_rollout jsonb
    CHECK (job_rollout IS NULL OR jsonb_typeof(job_rollout) = 'object');

  ALTER TABLE resource_ownership_changes
    ALTER COLUMN environment_id DROP NOT NULL,
    DROP CONSTRAINT resource_ownership_changes_organization_id_environment_id_fkey,
    ADD CONSTRAINT ownership_change_environment_fkey
      FOREIGN KEY (organization_id, environment_id)
      REFERENCES environments (organization_id, id) ON DELETE SET NULL (environment_id),
    ADD CONSTRAINT ownership_change_environment_required
      CHECK (environment_id IS NOT NULL OR status IN ('succeeded', 'failed', 'cancelled', 'expired'));

  ALTER TABLE blueprint_launch_resources ADD COLUMN environment_id uuid;
  UPDATE blueprint_launch_resources member SET environment_id = launch.environment_id
    FROM blueprint_launches launch
    WHERE (member.organization_id, member.launch_id) = (launch.organization_id, launch.id);

  DO $$
  BEGIN
    IF EXISTS (
      SELECT 1 FROM blueprint_launches launch
      JOIN structural_changes change ON (change.organization_id, change.id) = (launch.organization_id, launch.structural_change_id)
      WHERE change.environment_id <> launch.environment_id
    ) THEN
      RAISE EXCEPTION 'Blueprint launch and structural change belong to different environments';
    END IF;
    IF EXISTS (
      SELECT 1 FROM blueprint_launch_resources member
      JOIN managed_resources resource ON (resource.organization_id, resource.id) = (member.organization_id, member.managed_resource_id)
      WHERE resource.environment_id <> member.environment_id
    ) THEN
      RAISE EXCEPTION 'Blueprint launch member and managed resource belong to different environments';
    END IF;
  END $$;

  ALTER TABLE structural_changes ADD UNIQUE (organization_id, environment_id, id);
  ALTER TABLE blueprint_launches
    ADD UNIQUE (organization_id, environment_id, id),
    DROP CONSTRAINT blueprint_launches_organization_id_structural_change_id_fkey,
    ADD CONSTRAINT blueprint_launch_change_environment_fkey
      FOREIGN KEY (organization_id, environment_id, structural_change_id)
      REFERENCES structural_changes (organization_id, environment_id, id) ON DELETE CASCADE;
  ALTER TABLE blueprint_launch_resources
    ALTER COLUMN environment_id SET NOT NULL,
    DROP CONSTRAINT blueprint_launch_resources_organization_id_launch_id_fkey,
    DROP CONSTRAINT blueprint_launch_resources_organization_id_managed_resourc_fkey,
    ADD CONSTRAINT blueprint_member_launch_environment_fkey
      FOREIGN KEY (organization_id, environment_id, launch_id)
      REFERENCES blueprint_launches (organization_id, environment_id, id) ON DELETE CASCADE,
    ADD CONSTRAINT blueprint_member_resource_environment_fkey
      FOREIGN KEY (organization_id, environment_id, managed_resource_id)
      REFERENCES managed_resources (organization_id, environment_id, id) ON DELETE CASCADE;
`;

export async function migrateHardeningPr2(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532041)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 41');
    if (!applied.rowCount) {
      await client.query(hardeningPr2MigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (41)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
