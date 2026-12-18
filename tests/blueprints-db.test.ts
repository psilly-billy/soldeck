import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { blueprintSetup } from '../packages/core/src/blueprints';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications, cloudAuditsAndTeardown, DEFAULT_ORGANIZATION_ID, managedExtras, managedResources, migrate,
  runAuditTeardownWorker, runStructuralWorker,
} from '../packages/db/src';
import { blueprintSetupPlanNote, pendingBlueprintSetups } from '../packages/db/src/internal/blueprint-setup-records';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

test('preview is read-only and concurrent replay creates one complete launch', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'blueprint-db-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const env = await apps.createEnvironment(app.id, { name: 'Standard', cloudTargetId: target.id, protectionTier: 'standard' });
    const protectedEnv = await apps.createEnvironment(app.id, { name: 'Protected', cloudTargetId: target.id, protectionTier: 'protected' });
    const service = managedResources(pool, boss, { actor: 'Operator', organizationId });
    const preview = { blueprintId: 'web-app-postgres', params: { stackPrefix: 'demo' } };
    const input = { ...preview, requestId: randomUUID() };
    const ids = [organizationId, env.id];
    const rows = (table: 'managed_resources' | 'blueprint_launches' | 'structural_changes' | 'audit_log') =>
      pool.query(`SELECT * FROM ${table} WHERE organization_id = $1 AND environment_id = $2`, ids);
    const baseline = (await rows('audit_log')).rowCount;
    await expect(service.previewBlueprint(env.id, preview)).resolves.toMatchObject({ canLaunch: true, blockers: [] });
    // The approximate monthly cost of what it creates, in the project's region: the database is the fixed charge.
    const { cost } = await service.previewBlueprint(env.id, preview);
    expect(cost).toMatchObject({ region: 'us-central1', incomplete: false });
    // With the one value the launch stores (DATABASE_URL, about $0.06 a month), rounded to cents.
    expect(cost.totalMonthlyUsd).toBeCloseTo(7.665 + 10 * 0.17 + 0.06, 1);
    expect(cost.resources.filter(item => item.resourceType === 'secret').map(item => [item.name, 'monthlyUsd' in item ? item.monthlyUsd : null]))
      .toEqual([['demo-config', 0], ['demo-database-url', 0.06]]);
    expect(cost.resources.find(item => item.resourceType === 'database')).toMatchObject({
      name: 'demo-db', storageGrowth: { limitGb: 100, maxStorageMonthlyUsd: 17 },
    });
    expect((await rows('managed_resources')).rowCount).toBe(0);
    expect((await rows('audit_log')).rowCount).toBe(baseline);

    const failedSend = vi.spyOn(boss, 'send').mockRejectedValueOnce(new Error('queue failure'));
    try {
      await expect(service.launchBlueprint(env.id, input)).rejects.toThrow('queue failure');
    } finally {
      failedSend.mockRestore();
    }
    for (const table of ['managed_resources', 'blueprint_launches', 'structural_changes'] as const) {
      expect((await rows(table)).rowCount).toBe(0);
    }
    expect((await rows('audit_log')).rowCount).toBe(baseline);

    await pool.query("ALTER TABLE audit_log ADD CONSTRAINT test_reject_blueprint_audit CHECK (action <> 'blueprint_launch')");
    try {
      await expect(service.launchBlueprint(env.id, input)).rejects.toMatchObject({ code: '23514' });
      expect((await pool.query("SELECT 1 FROM pgboss.job WHERE name = 'structural-change'")).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM blueprint_launch_resources')).rowCount).toBe(0);
      expect((await rows('managed_resources')).rowCount).toBe(0);
    } finally {
      await pool.query('ALTER TABLE audit_log DROP CONSTRAINT test_reject_blueprint_audit');
    }

    const launches = await Promise.all([service.launchBlueprint(env.id, input), service.launchBlueprint(env.id, input)]);
    expect(launches.map(result => result.replayed).sort()).toEqual([false, true]);
    const [launch, replay] = launches;
    expect(launch.launchId).toBe(replay.launchId);
    expect(launch.change.resourceId).toBe(launch.resources[0].id);
    expect(launch.resources.map(resource => resource.name)).toEqual(['demo-web', 'demo-db', 'demo-config', 'demo-database-url']);
    expect((await rows('blueprint_launches')).rowCount).toBe(1);
    expect((await rows('structural_changes')).rowCount).toBe(1);
    expect((await rows('audit_log')).rows.filter(row => row.action === 'blueprint_launch')).toHaveLength(1);
    expect((await pool.query("SELECT 1 FROM pgboss.job WHERE data->>'changeId' = $1", [launch.change.id])).rowCount).toBe(1);
    await expect(service.launchBlueprint(env.id, { ...input, params: { stackPrefix: 'other' } }))
      .rejects.toMatchObject({ code: 'request_conflict', status: 409 });

    await pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, 'secret', 'external-config', 'global')`, [organizationId, target.id]);
    const collision = { ...input, requestId: randomUUID(), params: { stackPrefix: 'external' } };
    const admin = managedResources(pool, boss, { actor: 'Admin', organizationId });
    await expect(admin.previewBlueprint(protectedEnv.id, preview)).resolves.toMatchObject({
      canLaunch: false, blockers: expect.arrayContaining([expect.objectContaining({ code: 'resource_collision' })]),
    });
    await expect(admin.launchBlueprint(protectedEnv.id, { ...input, requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'resource_collision' });
    await expect(admin.previewBlueprint(protectedEnv.id, { blueprintId: collision.blueprintId, params: collision.params }))
      .resolves.toMatchObject({ canLaunch: false, blockers: [{ code: 'resource_collision' }] });
    await expect(admin.launchBlueprint(protectedEnv.id, collision)).rejects.toMatchObject({ code: 'resource_collision' });
    expect((await admin.listForEnvironment(protectedEnv.id))).toHaveLength(0);

    const locked = await pool.connect();
    try {
      await locked.query('BEGIN');
      await locked.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        ['database-admin/blueprint-db-test/reserved-db']);
      await expect(admin.launchBlueprint(protectedEnv.id, {
        ...input, requestId: randomUUID(), params: { stackPrefix: 'reserved' },
      })).rejects.toMatchObject({ code: 'resource_reserved', status: 409 });
      expect(await admin.listForEnvironment(protectedEnv.id)).toHaveLength(0);
    } finally {
      await locked.query('ROLLBACK');
      locked.release();
    }

    await pool.query('UPDATE cloud_targets SET disconnected_at = clock_timestamp() WHERE organization_id = $1 AND id = $2',
      [organizationId, target.id]);
    await expect(admin.previewBlueprint(protectedEnv.id, { ...preview, params: { stackPrefix: 'disconnected' } }))
      .resolves.toMatchObject({ canLaunch: false, blockers: [{ code: 'target_disconnected' }] });
  } finally {
    await close();
  }
});


test('a Blueprint service is Authenticated by default and Public only for an account that confirms', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'blueprint-exposure-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Exposure app' });
    const env = await apps.createEnvironment(app.id, { name: 'Standard', cloudTargetId: target.id, protectionTier: 'standard' });
    // A second Environment: the first launch keeps the first one busy with its structural change.
    const open = await apps.createEnvironment(app.id, { name: 'Open', cloudTargetId: target.id, protectionTier: 'standard' });
    const operator = managedResources(pool, boss, { actor: 'Operator', organizationId });
    const spec = async (id: string) => (await pool.query('SELECT spec FROM managed_resources WHERE id = $1', [id])).rows[0].spec;

    const standard = await operator.launchBlueprint(env.id, { blueprintId: 'web-app-postgres', params: { stackPrefix: 'auth' }, requestId: randomUUID() });
    const authenticated = await spec(standard.resources[0].id);
    expect(authenticated).toMatchObject({ ingress: 'public' });
    expect(authenticated).not.toHaveProperty('allowUnauthenticated');

    const publicPreview = { blueprintId: 'web-app-postgres', params: { stackPrefix: 'open', exposure: 'public' } };
    // Any signed-in account may launch a Public service; only the explicit confirmation is needed.
    await expect(operator.previewBlueprint(open.id, publicPreview)).resolves.toMatchObject({ canLaunch: true, blockers: [] });
    await expect(operator.launchBlueprint(open.id, { ...publicPreview, requestId: randomUUID() }))
      .rejects.toThrow(/Confirm that anyone on the internet/);
    expect((await pool.query("SELECT 1 FROM managed_resources WHERE name LIKE 'open-%'")).rowCount).toBe(0);

    const launched = await operator.launchBlueprint(open.id, { ...publicPreview, requestId: randomUUID(), confirmPublicAccess: true });
    expect(await spec(launched.resources[0].id)).toMatchObject({ ingress: 'public', allowUnauthenticated: true });
    // The existing Authenticated service was not touched by the later launches.
    expect(await spec(standard.resources[0].id)).toEqual(authenticated);
  } finally {
    await close();
  }
});

test('the database refuses a Blueprint member or launch that belongs to another Environment or Organization', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'blueprint-schema-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const createEnvironment = (name: string) => apps.createEnvironment(app.id, { name, cloudTargetId: target.id, protectionTier: 'standard' });
    const env = await createEnvironment('Standard');
    const other = await createEnvironment('Other');
    const service = managedResources(pool, boss, { actor: 'you@example.com', organizationId });
    const launch = await service.launchBlueprint(env.id, {
      blueprintId: 'scheduled-etl', params: { stackPrefix: 'schema' }, requestId: randomUUID(),
    });
    const otherLaunch = await service.launchBlueprint(other.id, {
      blueprintId: 'scheduled-etl', params: { stackPrefix: 'schema-other' }, requestId: randomUUID(),
    });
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
    await expect(pool.query('UPDATE blueprint_launches SET environment_id = $2 WHERE id = $1', [launch.launchId, other.id]))
      .rejects.toMatchObject({ constraint: 'blueprint_launch_change_environment_fkey' });
  } finally {
    await close();
  }
});

test('migration 041 backfills the Environment of existing Blueprint members and refuses launches that span Environments', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'blueprint-upgrade-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const createEnvironment = (name: string) => apps.createEnvironment(app.id, { name, cloudTargetId: target.id, protectionTier: 'standard' });
    const env = await createEnvironment('Standard');
    const other = await createEnvironment('Other');
    const service = managedResources(pool, boss, { actor: 'you@example.com', organizationId });
    const launch = await service.launchBlueprint(env.id, {
      blueprintId: 'scheduled-etl', params: { stackPrefix: 'migration' }, requestId: randomUUID(),
    });
    const otherLaunch = await service.launchBlueprint(other.id, {
      blueprintId: 'scheduled-etl', params: { stackPrefix: 'migration-other' }, requestId: randomUUID(),
    });
    // Back to the shape before migration 041: members carry no Environment and nothing ties a launch to its change's Environment.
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
  } finally {
    await close();
  }
});

test('a second launch with the same prefix in another project works, and the preview names what the launch creates', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const service = managedResources(pool, boss, { actor: 'Operator', organizationId });
    const environmentIn = async (projectId: string) => {
      const target = await targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
      return apps.createEnvironment(app.id, { name: projectId, cloudTargetId: target.id, protectionTier: 'standard' });
    };
    const first = await environmentIn('blueprint-bucket-one');
    const second = await environmentIn('blueprint-bucket-two');
    const request = { blueprintId: 'scheduled-etl', params: { stackPrefix: 'demo' } };
    const bucketOf = (resources: Array<{ resourceType: string; spec: { name: string } } | { resourceType: string; name: string }>) =>
      resources.map(resource => 'spec' in resource ? resource.spec.name : resource.name)
        .find(name => /^demo-data-/.test(name));

    // The preview made for a requestId names exactly the bucket the launch with that requestId creates.
    const requestId = randomUUID();
    const preview = await service.previewBlueprint(first.id, { ...request, requestId });
    expect(preview).toMatchObject({ requestId, canLaunch: true, blockers: [] });
    const launched = await service.launchBlueprint(first.id, { ...request, requestId });
    expect(bucketOf(launched.resources)).toMatch(/^demo-data-[0-9a-z]{5}$/);
    expect(bucketOf(launched.resources)).toBe(bucketOf(preview.resources));
    // A preview without a requestId gets one, and says which.
    expect((await service.previewBlueprint(second.id, request)).requestId).toMatch(/^[0-9a-f-]{36}$/);

    // The same blueprint and prefix in another project: bucket names are global, and each launch has its own.
    const again = { ...request, requestId: randomUUID() };
    await expect(service.previewBlueprint(second.id, again)).resolves.toMatchObject({ canLaunch: true, blockers: [] });
    const secondLaunch = await service.launchBlueprint(second.id, again);
    expect(bucketOf(secondLaunch.resources)).toMatch(/^demo-data-[0-9a-z]{5}$/);
    expect(bucketOf(secondLaunch.resources)).not.toBe(bucketOf(launched.resources));
    // A repeated request is answered with the same launch and the same names.
    await expect(service.launchBlueprint(second.id, again)).resolves.toMatchObject({ replayed: true, launchId: secondLaunch.launchId });
  } finally {
    await close();
  }
});

test('an environment launched from a removed blueprint still loads, can be changed and can be torn down', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'blueprint-removed-test', displayName: 'Removed', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const actor = { actor: 'Operator', organizationId };
    const apps = applications(pool, actor);
    const app = await apps.createApplication({ name: 'Legacy app' });
    const env = await apps.createEnvironment(app.id, { name: 'legacy', cloudTargetId: target.id, protectionTier: 'standard', reviewChanges: false },
      new Set(['review_changes_off']));
    const service = managedResources(pool, boss, actor);
    const extras = managedExtras(pool, boss, actor);
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    await runAuditTeardownWorker(pool, boss, new FakeCloudAuditAdapter(), new FakeEnvironmentDestroyAdapter());

    const launched = await service.launchBlueprint(env.id, {
      blueprintId: 'web-app-postgres', params: { stackPrefix: 'ops' }, requestId: randomUUID(), confirmOverrides: ['high_cost'],
    });
    await expect.poll(async () => (await service.getChange(launched.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');

    // Simulate an install upgraded after `internal-admin-tool` was removed from the catalog.
    await pool.query(`UPDATE blueprint_launches SET blueprint_id = 'internal-admin-tool' WHERE id = $1`, [launched.launchId]);
    await pool.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, $4, 'Operator', 'blueprint_launch', 'queued', $5)`,
    [organizationId, app.id, env.id, target.id, { launchId: launched.launchId, blueprintId: 'internal-admin-tool', blueprintVersion: 1 }]);

    // Stored removed blueprint ids never crash setup lookups or plan notes, and show no pending setup banner.
    expect(blueprintSetup('internal-admin-tool', [])).toBeNull();
    const client = await pool.connect();
    try {
      expect(await blueprintSetupPlanNote(client, organizationId, launched.change.id)).toBeNull();
    } finally {
      client.release();
    }
    expect(await service.blueprintSetups(env.id)).toEqual({ setups: [] });
    expect(await pendingBlueprintSetups(pool, { environmentId: env.id })).toEqual([]);

    // The environment, its Activity history and its ordinary managed resources all still load.
    const overview = await apps.getEnvironmentOverview(env.id);
    expect(overview.recentAuditEntries.some(entry => entry.action === 'blueprint_launch' && entry.details.blueprintId === 'internal-admin-tool')).toBe(true);
    const listed = await service.listForEnvironment(env.id);
    expect(listed.map(resource => resource.name).sort()).toEqual(['ops-config', 'ops-database-url', 'ops-db', 'ops-web']);

    // Its resources can still be edited normally.
    const web = listed.find(resource => resource.name === 'ops-web')!;
    const editedWeb = await service.upsertService(env.id, { ...web.spec, maxInstances: 5 });
    await expect.poll(async () => (await service.getChange(editedWeb.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const db = listed.find(resource => resource.name === 'ops-db')!;
    const editedDb = await extras.upsertDatabase(env.id, { ...db.spec, deletionProtection: false });
    await expect.poll(async () => (await service.getChange(editedDb.change!.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');

    // And the environment tears down cleanly.
    const teardowns = cloudAuditsAndTeardown(pool, boss, actor);
    const teardown = await teardowns.requestTeardown(env.id, { databaseBackup: { mode: 'none' } },
      new Set(['permanent_delete', 'skip_safety_step']));
    await expect.poll(async () => (await teardowns.getTeardown(teardown.id)).status, { timeout: WAIT_TIME_MS }).toBe('destroyed');
  } finally {
    await close();
  }
});
