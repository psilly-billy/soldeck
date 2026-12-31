import { expect, test } from 'vitest';
import { UPTIME_INTERNAL_SERVICE } from '../packages/core/src/alerts';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src';
import { managedExtras } from '../packages/db/src/managed-extras';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

// Saving alerts: the target must be a service, job or database Soldeck created and set up in the
// same environment, and deleting the target deletes its alerts in the same change.

const service = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ingress: 'public' } as const;
const job = { command: ['node'], args: ['run.js'], cpuPreset: '1', memoryPreset: '512Mi' } as const;
const emails = ['oncall@example.com'];

test('an alert watches only a resource Soldeck set up in its environment, and goes with it', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'alerts-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Alerts app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Alerts', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const other = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Other', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const scope = { actor: 'Admin', organizationId };
    const resources = managedResources(pool, boss, scope);
    const extras = managedExtras(pool, boss, scope);
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    const settled = async (changeId: string) => {
      await expect.poll(async () => (await resources.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
      return resources.getChange(changeId);
    };
    const named = async (name: string) => (await resources.listForEnvironment(env.id)).find(resource => resource.name === name);

    await settled((await resources.upsertService(env.id, { ...service, name: 'web' })).change.id);
    await settled((await extras.upsertJob(env.id, { ...job, name: 'nightly' })).change!.id);

    // The target must be of this environment, of the right kind, and already set up.
    await expect(extras.upsertAlert(other.id, { name: 'web-down', target: { type: 'service', name: 'web' }, condition: 'uptime', emails }))
      .rejects.toThrow('web is not a service Soldeck created in this environment. Choose a service of this environment for Not answering.');
    await expect(extras.upsertAlert(env.id, { name: 'web-failed', target: { type: 'job', name: 'web' }, condition: 'failed_run', emails }))
      .rejects.toThrow('web is not a job Soldeck created in this environment. Choose a job of this environment for Failed run.');
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'job', 'draft', $3, 'pending')`, [organizationId, env.id, { ...job, name: 'draft' }]);
    await expect(extras.upsertAlert(env.id, { name: 'draft-failed', target: { type: 'job', name: 'draft' }, condition: 'failed_run', emails }))
      .rejects.toThrow('The job draft is not set up in Google Cloud yet. Add the alert once its change is applied.');
    expect(await extras.listForEnvironment(env.id, 'alert')).toEqual([]);

    const down = await settled((await extras.upsertAlert(env.id, {
      name: 'web-down', target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/healthz', emails: ['B@example.com', 'a@example.com'],
    })).change!.id);
    expect(down.planOutput).toContain('+ Create Alert web-down');
    expect(down.planOutput).toContain('+ Create Uptime check of Alert web-down');
    expect(down.planOutput).toContain('+ Create Email address for alerts a@example.com');
    expect((await named('web-down'))?.spec).toEqual({
      name: 'web-down', target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/healthz', emails: ['a@example.com', 'b@example.com'],
    });
    // The same settings again change nothing.
    expect(await extras.upsertAlert(env.id, {
      name: 'web-down', target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/healthz', emails: ['a@example.com', 'b@example.com'],
    })).toMatchObject({ unchanged: true });

    // While an uptime alert watches it, the service cannot become one a check cannot reach.
    await expect(resources.upsertService(env.id, { ...service, name: 'web', ingress: 'private' }))
      .rejects.toThrow(`${UPTIME_INTERNAL_SERVICE} The uptime alert web-down watches this service: delete it first.`);

    // Deleting the job deletes its alert in the same change, and a new job of that name is not watched.
    await settled((await extras.upsertAlert(env.id, { name: 'nightly-failed', target: { type: 'job', name: 'nightly' }, condition: 'failed_run', emails })).change!.id);
    const jobId = (await named('nightly'))!.id;
    const removal = await extras.removeManagedResource(env.id, jobId, 'job', undefined, new Set(['permanent_delete'])) as { change: { id: string } };
    const removed = await settled(removal.change.id);
    expect(removed.planOutput).toContain('- Delete Job nightly');
    expect(removed.planOutput).toContain('- Delete Alert nightly-failed');
    expect(await named('nightly-failed')).toBeUndefined();
    expect((await extras.listForEnvironment(env.id, 'alert')).map(alert => alert.name)).toEqual(['web-down']);
    const recreated = await settled((await extras.upsertJob(env.id, { ...job, name: 'nightly' })).change!.id);
    expect(recreated.planOutput).not.toContain('Alert nightly-failed');

    // Deleting the alert itself needs the explicit flag, and takes its uptime check and addresses.
    const alertId = (await named('web-down'))!.id;
    await expect(extras.removeManagedResource(env.id, alertId, 'alert')).rejects.toThrow(/alert web-down/i);
    const deletion = await extras.removeManagedResource(env.id, alertId, 'alert', undefined, new Set(['permanent_delete'])) as { change: { id: string } };
    const deleted = await settled(deletion.change.id);
    expect(deleted.planOutput).toContain('- Delete Alert web-down');
    expect(deleted.planOutput).toContain('- Delete Uptime check of Alert web-down');
    expect(deleted.planOutput).toContain('- Delete Email address for alerts a@example.com');
    expect(await extras.listForEnvironment(env.id, 'alert')).toEqual([]);
    // With no uptime alert left, the service may become Internal.
    await settled((await resources.upsertService(env.id, { ...service, name: 'web', ingress: 'private' })).change.id);
  } finally {
    await close();
  }
});

test('an environment has at most 20 alerts', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'alerts-limit-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Alert limit app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Limit', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    for (let index = 0; index < 20; index++) {
      const spec = { name: `alert-${index}`, target: { type: 'job', name: 'nightly' }, condition: 'failed_run', emails };
      await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, 'alert', $3, $4, $4, 'healthy')`, [organizationId, env.id, spec.name, spec]);
    }
    const extras = managedExtras(pool, boss, { actor: 'Admin', organizationId });
    await expect(extras.upsertAlert(env.id, { name: 'one-more', target: { type: 'job', name: 'nightly' }, condition: 'failed_run', emails }))
      .rejects.toThrow('An environment can have at most 20 alerts. Delete an alert first, or use another environment.');
  } finally {
    await close();
  }
});
