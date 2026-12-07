import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, migrate } from '../packages/db/src';
import { createHarness } from './harness';

test('041 backfills populated Blueprint membership and enforces environment-scoped references', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'blueprint-schema-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const createEnvironment = (name: string) => apps.createEnvironment(app.id, { name, cloudTargetId: target.id, protectionTier: 'standard' });
    const env = await createEnvironment('Standard');
    const other = await createEnvironment('Other');
    const service = managedResources(pool, boss, { actor: 'Operator', organizationId });
    const launch = await service.launchBlueprint(env.id, {
      blueprintId: 'static-site-spa', params: { stackPrefix: 'migration' }, requestId: randomUUID(),
    });
    const otherLaunch = await service.launchBlueprint(other.id, {
      blueprintId: 'static-site-spa', params: { stackPrefix: 'migration-other' }, requestId: randomUUID(),
    });
    await pool.query(`
      ALTER TABLE deployments DROP COLUMN job_rollout;
      ALTER TABLE resource_ownership_changes
        DROP CONSTRAINT ownership_change_environment_required,
        DROP CONSTRAINT ownership_change_environment_fkey,
        ALTER COLUMN environment_id SET NOT NULL,
        ADD FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id);
      ALTER TABLE blueprint_launch_resources DROP COLUMN environment_id,
        ADD FOREIGN KEY (organization_id, launch_id) REFERENCES blueprint_launches (organization_id, id) ON DELETE CASCADE,
        ADD FOREIGN KEY (organization_id, managed_resource_id) REFERENCES managed_resources (organization_id, id) ON DELETE CASCADE;
      ALTER TABLE blueprint_launches DROP CONSTRAINT blueprint_launch_change_environment_fkey,
        DROP CONSTRAINT blueprint_launches_organization_id_environment_id_id_key,
        ADD FOREIGN KEY (organization_id, structural_change_id) REFERENCES structural_changes (organization_id, id) ON DELETE CASCADE;
      ALTER TABLE structural_changes DROP CONSTRAINT structural_changes_organization_id_environment_id_id_key;
      DELETE FROM soldeck_migrations WHERE version = 41;
    `);

    const moveLaunch = (environmentId: string) => pool.query(
      'UPDATE blueprint_launches SET environment_id = $2 WHERE id = $1', [launch.launchId, environmentId],
    );
    await moveLaunch(other.id);
    await expect(migrate(pool)).rejects.toThrow('Blueprint launch and structural change belong to different environments');
    await moveLaunch(env.id);

    const member = [organizationId, launch.launchId, otherLaunch.resources[0].id];
    await pool.query(`INSERT INTO blueprint_launch_resources (organization_id, launch_id, managed_resource_id, resource_key, ordinal)
      VALUES ($1, $2, $3, 'invalid-member', 999)`, member);
    await expect(migrate(pool)).rejects.toThrow('Blueprint launch member and managed resource belong to different environments');
    await pool.query(`DELETE FROM blueprint_launch_resources WHERE (organization_id, launch_id, managed_resource_id) = ($1, $2, $3)`, member);

    await migrate(pool);
    await migrate(pool);
    expect((await pool.query('SELECT version FROM soldeck_migrations WHERE version = 41')).rows).toEqual([{ version: 41 }]);
    expect((await pool.query('SELECT DISTINCT environment_id FROM blueprint_launch_resources WHERE launch_id = $1', [launch.launchId])).rows)
      .toEqual([{ environment_id: env.id }]);
    const insertMember = (org: string, environmentId: string, launchId: string, resourceId: string) => pool.query(
      `INSERT INTO blueprint_launch_resources (organization_id, environment_id, launch_id, managed_resource_id, resource_key, ordinal)
       VALUES ($1, $2, $3, $4, 'invalid-member', 999)`, [org, environmentId, launchId, resourceId],
    );
    await expect(insertMember(organizationId, env.id, launch.launchId, otherLaunch.resources[0].id))
      .rejects.toMatchObject({ constraint: 'blueprint_member_resource_environment_fkey' });
    await expect(insertMember(organizationId, other.id, launch.launchId, otherLaunch.resources[0].id))
      .rejects.toMatchObject({ constraint: 'blueprint_member_launch_environment_fkey' });
    await expect(insertMember(randomUUID(), env.id, launch.launchId, launch.resources[0].id))
      .rejects.toMatchObject({ code: '23503' });
    await pool.query('DELETE FROM blueprint_launch_resources WHERE launch_id = $1', [launch.launchId]);
    await expect(moveLaunch(other.id))
      .rejects.toMatchObject({ constraint: 'blueprint_launch_change_environment_fkey' });
  } finally {
    await close();
  }
}, 30_000);
