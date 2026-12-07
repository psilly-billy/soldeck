import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources } from '../packages/db/src';
import { createHarness } from './harness';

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
    expect(launch.resources.map(resource => resource.name)).toEqual(['demo-web', 'demo-db', 'demo-config']);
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
}, 30_000);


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

    const standard = await operator.launchBlueprint(env.id, { blueprintId: 'static-site-spa', params: { stackPrefix: 'auth' }, requestId: randomUUID() });
    const authenticated = await spec(standard.resources[0].id);
    expect(authenticated).toMatchObject({ ingress: 'public' });
    expect(authenticated).not.toHaveProperty('allowUnauthenticated');

    const publicPreview = { blueprintId: 'static-site-spa', params: { stackPrefix: 'open', exposure: 'public' } };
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
}, 30_000);
