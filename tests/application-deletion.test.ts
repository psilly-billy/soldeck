import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelApplicationDeletion, previewApplicationDeletion, requestApplicationDeletion, retryApplicationDeletion,
  viewApplication, viewApplicationDeletion,
} from '../apps/web/src/applications-api';
import type { ApplicationDeletionPreview, ApplicationDeletionRun } from '../packages/core/src/application-deletion';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { GoogleResourceDeletionError } from '../packages/core/src/external-resources';
import { FakeGoogleResourceDeletionAdapter } from '../packages/core/src/fakes/external-resources';
import { applications } from '../packages/db/src/applications';
import {
  APPLICATION_DELETION_QUEUE, APPLICATION_DELETION_STUCK_MESSAGE, applicationDeletions, runApplicationDeletionWorker,
} from '../packages/db/src/application-deletion';
import { runAuditTeardownWorker } from '../packages/db/src/audit-teardown';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

const ORG = DEFAULT_ORGANIZATION_ID;
const KEEP_30_DAYS = { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false } as const;

function post(body: unknown) {
  return new Request('http://localhost/api/applications/x/deletion', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('Deleting an Application removes everything it has in Google Cloud, then its records', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const auditAdapter = new FakeCloudAuditAdapter();
  const destroyAdapter = new FakeEnvironmentDestroyAdapter();
  /** The fake "Google" that deletes one resource as the signed-in account. */
  const googleDeletes = new FakeGoogleResourceDeletionAdapter();
  /** What the fake "Google" answers about a bucket: object count, or an error. */
  const bucketObjects = new Map<string, number | Error>();
  const getDeletions = async () => applicationDeletions(harness.pool, harness.boss, { organizationId: ORG, actor: 'dana@example.com' }, {
    bucketObjects: async target => {
      const answer = bucketObjects.get(target.bucketName) ?? 0;
      if (answer instanceof Error) throw answer;
      return { count: Math.min(answer, 100), more: answer > 100 };
    },
  });
  const getApps = async () => applications(harness.pool, ORG);
  let projectOne: { id: string; projectId: string };
  let projectTwo: { id: string; projectId: string };

  async function addApplication(name: string) {
    return (await getApps()).createApplication({ name: `${name} ${randomUUID().slice(0, 6)}` });
  }

  async function addEnvironment(applicationId: string, name: string, cloudTargetId: string, protectionTier = 'standard') {
    return (await getApps()).createEnvironment(applicationId, { reviewChanges: false, name, cloudTargetId, protectionTier }, new Set(['review_changes_off']));
  }

  /** A resource Soldeck created and applied (what a finished structural change leaves behind). */
  async function addResource(environmentId: string, resourceType: string, name: string, appliedSpec: object = {}) {
    const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, $4, $5, $5, 'healthy') RETURNING id`, [ORG, environmentId, resourceType, name, appliedSpec]);
    return row.id;
  }

  /** A Cloud Run service added from Google Cloud (adopted), still attached. */
  async function addAdoptedService(environmentId: string, name: string, project: { projectId: string }) {
    const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver, adoption)
      VALUES ($1, $2, 'service', $3, '{}', '{}', 'healthy', 'cloud_run', $4) RETURNING id`,
    [ORG, environmentId, name, { identity: { projectId: project.projectId, region: 'us-central1', nativeName: name } }]);
    return row.id;
  }

  async function preview(applicationId: string) {
    const response = await previewApplicationDeletion(applicationId, getDeletions);
    expect(response.status).toBe(200);
    return await response.json() as ApplicationDeletionPreview;
  }

  async function waitFor(deletionId: string, status: ApplicationDeletionRun['status']) {
    const deletions = await getDeletions();
    await expect.poll(async () => (await deletions.get(deletionId)).status, { timeout: 40_000, interval: 250 }).toBe(status);
    return deletions.get(deletionId);
  }

  async function auditActions(applicationId: string) {
    const { rows } = await harness.pool.query<{ action: string; outcome: string; actor: string; details: Record<string, unknown> }>(
      'SELECT action, outcome, actor, details FROM audit_log WHERE organization_id = $1 AND application_id = $2 ORDER BY id',
      [ORG, applicationId]);
    return rows;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await runAuditTeardownWorker(harness.pool, harness.boss, auditAdapter, destroyAdapter);
    await runApplicationDeletionWorker(harness.pool, harness.boss, auditAdapter, googleDeletes, { pollSeconds: 1, maxUnexpectedFailures: 3 });
    projectOne = await harness.targets.register({ projectId: 'delete-app-one', displayName: 'Delete App One', defaultRegion: 'us-central1' });
    projectTwo = await harness.targets.register({ projectId: 'delete-app-two', displayName: 'Delete App Two', defaultRegion: 'us-central1' });
    // Each project's environments are the ones the tests add.
    await withoutDefaultEnvironment(harness.pool, projectOne.id);
    await withoutDefaultEnvironment(harness.pool, projectTwo.id);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('previews exactly what goes, asks once, and deletes every listed resource and nothing else', async () => {
    const app = await addApplication('Shop');
    const dev = await addEnvironment(app.id, 'dev', projectOne.id);
    const prod = await addEnvironment(app.id, 'prod', projectTwo.id, 'protected');
    const scratch = await addEnvironment(app.id, 'scratch', projectOne.id);
    const ids = {
      api: await addResource(dev.id, 'service', 'api'),
      nightly: await addResource(dev.id, 'job', 'nightly', { schedule: '0 3 * * *' }),
      db: await addResource(dev.id, 'database', 'shop-db'),
      files: await addResource(dev.id, 'bucket', 'shop-files'),
      token: await addResource(dev.id, 'secret', 'api-token'),
      legacy: await addAdoptedService(dev.id, 'legacy-web', projectOne),
      apiProd: await addResource(prod.id, 'service', 'api-prod'),
    };
    bucketObjects.set('shop-files', 3);
    // Another application in the same project: it must not be touched.
    const other = await addApplication('Other');
    const otherEnv = await addEnvironment(other.id, 'dev', projectOne.id);
    const otherService = await addResource(otherEnv.id, 'service', 'other-api');
    const otherAdopted = await addAdoptedService(otherEnv.id, 'other-legacy', projectOne);

    const seen = await preview(app.id);
    expect(seen.application).toEqual({ id: app.id, name: app.name });
    expect(seen.empty).toBe(false);
    expect(seen.environments.map(environment => environment.name)).toEqual(['dev', 'prod', 'scratch']);
    const [devPreview, prodPreview, scratchPreview] = seen.environments;
    expect(devPreview).toMatchObject({
      projectId: 'delete-app-one', projectName: 'Delete App One', hasCloudResources: true,
      groups: [
        { kind: 'service', count: 1, names: ['api'] },
        { kind: 'job', count: 1, names: ['nightly'] },
        { kind: 'schedule', count: 1, names: ['nightly'] },
        { kind: 'database', count: 1, names: ['shop-db'] },
        { kind: 'bucket', count: 1, names: ['shop-files'] },
        { kind: 'secret', count: 1, names: ['api-token'] },
      ],
      addedFromGoogleCloud: { names: ['legacy-web'], note: 'Soldeck did not create it. It is deleted from Google Cloud too.' },
      // The delete permission of the Job's schedule is asked about too, so it is listed.
      // So is removing the private service connection of the database Soldeck created.
      requiredPermissions: [
        'run.services.delete', 'run.jobs.delete', 'cloudscheduler.jobs.delete', 'cloudsql.instances.delete',
        'storage.buckets.delete', 'secretmanager.secrets.delete', 'compute.networks.removePeering',
      ],
    });
    expect(devPreview.alsoDeleted).toEqual([
      'The service accounts Soldeck created for these services and jobs',
      'The container images built for them',
      'The uploaded source archives of their builds',
      'The private network Soldeck created for its databases',
      "Soldeck's records of dev in the project's records bucket",
    ]);
    expect(prodPreview).toMatchObject({ projectId: 'delete-app-two', protectionTier: 'protected', groups: [{ kind: 'service', count: 1, names: ['api-prod'] }] });
    expect(scratchPreview).toMatchObject({ hasCloudResources: false, groups: [], alsoDeleted: [], addedFromGoogleCloud: null });
    expect(seen.totals).toEqual({
      environments: 3, resources: 8, byKind: { service: 3, job: 1, schedule: 1, database: 1, bucket: 1, secret: 1 },
    });
    expect(seen.databases).toEqual([{ name: 'shop-db', environmentName: 'dev' }]);
    expect(seen.buckets).toEqual([{ name: 'shop-files', environmentName: 'dev', contents: 'has_objects', objectCount: 3, moreObjects: false }]);
    expect(seen.kept.map(entry => entry.what)).toEqual([
      'The connected project', "The project's Soldeck records bucket", 'The container image repository',
      'Enabled Google Cloud APIs', 'The GitHub connection', 'Resources of other applications',
    ]);
    expect(seen.blockers).toEqual([]);
    expect(seen.requires).toEqual({ applicationName: true, databaseBackup: true, bucketObjects: true });
    expect(seen.warnings.map(warning => warning.code)).toEqual(['permanent_delete', 'protected_environment', 'not_created_by_soldeck']);
    expect(seen.warnings[2].message).toBe('legacy-web was added from Google Cloud, not created by Soldeck. '
      + 'Deleting the application deletes it from Google Cloud too.');
    expect(seen.warnings[0].message).toBe(`Deleting ${app.name} deletes 3 services, 1 job, 1 schedule, 1 database, 1 bucket and 1 secret from Google Cloud, `
      + 'then removes the application and its 3 environments from Soldeck. It cannot be undone.');
    expect(seen.deletion).toBeNull();

    // A bare request never deletes anything: one 409 lists every warning.
    const bare = await requestApplicationDeletion(app.id, post({}), getDeletions);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [
        expect.objectContaining({ code: 'permanent_delete' }),
        expect.objectContaining({ code: 'protected_environment', message: expect.stringContaining('prod is a protected environment') }),
        expect.objectContaining({ code: 'not_created_by_soldeck', message: expect.stringContaining('legacy-web was added from Google Cloud') }),
      ],
    });
    // Deleting something Soldeck did not create is its own question: the other answers do not cover it.
    const withoutIt = await requestApplicationDeletion(app.id, post({
      applicationName: app.name, previewDigest: seen.digest, databaseBackup: KEEP_30_DAYS, deleteBucketObjects: true,
      confirmOverrides: ['permanent_delete', 'protected_environment', 'in_use'],
    }), getDeletions);
    expect(withoutIt.status).toBe(409);
    expect(await withoutIt.json()).toMatchObject({ code: 'confirmation_required', warnings: [{ code: 'not_created_by_soldeck' }] });
    const confirmOverrides = ['permanent_delete', 'protected_environment', 'not_created_by_soldeck'];
    const full = { applicationName: app.name, previewDigest: seen.digest, databaseBackup: KEEP_30_DAYS, deleteBucketObjects: true, confirmOverrides };

    // The flags alone are not enough.
    const wrongName = await requestApplicationDeletion(app.id, post({ ...full, applicationName: 'shop' }), getDeletions);
    expect(wrongName.status).toBe(400);
    expect(await wrongName.json()).toEqual({ code: 'application_name_required', error: `Type ${app.name} to confirm deleting this application.` });
    const noName = await requestApplicationDeletion(app.id, post({ ...full, applicationName: undefined }), getDeletions);
    expect(noName.status).toBe(400);
    const noBackup = await requestApplicationDeletion(app.id, post({ ...full, databaseBackup: undefined }), getDeletions);
    expect(noBackup.status).toBe(400);
    expect(await noBackup.json()).toMatchObject({ code: 'backup_choice_required', error: expect.stringContaining('shop-db') });
    const noObjects = await requestApplicationDeletion(app.id, post({ ...full, deleteBucketObjects: false }), getDeletions);
    expect(noObjects.status).toBe(400);
    expect(await noObjects.json()).toEqual({
      code: 'bucket_objects_acknowledgement_required', error: 'shop-files may contain objects. Confirm that the objects are deleted too.',
    });
    const noDigest = await requestApplicationDeletion(app.id, post({ ...full, previewDigest: undefined }), getDeletions);
    expect(noDigest.status).toBe(409);
    expect(await noDigest.json()).toMatchObject({ code: 'preview_changed' });
    expect(destroyAdapter.destroyCalls).toEqual([]);
    expect(googleDeletes.calls).toEqual([]);
    expect((await harness.pool.query('SELECT 1 FROM environment_teardowns WHERE environment_id = ANY($1::uuid[])', [[dev.id, prod.id, scratch.id]])).rowCount).toBe(0);

    // The preview the user confirmed must still be current.
    const late = await addResource(prod.id, 'secret', 'late-secret');
    const stale = await requestApplicationDeletion(app.id, post(full), getDeletions);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      code: 'preview_changed', error: `${app.name} changed since you looked at what will be deleted. Review the list again, then confirm.`,
    });
    await harness.pool.query('DELETE FROM managed_resources WHERE id = $1', [late]);

    const accepted = await requestApplicationDeletion(app.id, post(full), getDeletions);
    expect(accepted.status).toBe(202);
    const { deleted, deletion } = await accepted.json() as { deleted: boolean; deletion: ApplicationDeletionRun };
    expect(deleted).toBe(false);
    expect(deletion).toMatchObject({ status: 'running', applicationName: app.name, requestedBy: 'dana@example.com', databaseBackup: KEEP_30_DAYS });
    // One deletion at a time per application, and its environments are locked from the first moment.
    const second = await requestApplicationDeletion(app.id, post(full), getDeletions);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'deletion_active' });
    expect((await harness.pool.query(`SELECT 1 FROM environment_teardowns WHERE environment_id = ANY($1::uuid[])`, [[dev.id, prod.id]])).rowCount).toBe(2);

    const done = await waitFor(deletion.id, 'completed');
    expect(done.summary).toEqual({ deleted: 8, failed: 0, remaining: 0 });
    expect(done.environments.map(environment => [environment.name, environment.state, environment.recordsRemoved])).toEqual([
      ['dev', 'deleted', true], ['prod', 'deleted', true], ['scratch', 'deleted', true],
    ]);
    expect(done.environments[0].items.map(item => [item.kind, item.name, item.state])).toEqual([
      ['service', 'api', 'deleted'], ['job', 'nightly', 'deleted'], ['schedule', 'nightly', 'deleted'],
      ['database', 'shop-db', 'deleted'], ['bucket', 'shop-files', 'deleted'], ['secret', 'api-token', 'deleted'],
      ['service', 'legacy-web', 'deleted'],
    ]);
    // The service added from Google Cloud was deleted there as the signed-in account: one call, for
    // that service only. The other application's added service was never asked about.
    expect(googleDeletes.calls).toEqual([
      { projectId: 'delete-app-one', resourceType: 'service', nativeName: 'legacy-web', region: 'us-central1' },
    ]);
    // The final backup outlives the records: the run says where to find it.
    expect(done.retainedBackups).toEqual([{ instanceName: 'shop-db', cloudTargetId: projectOne.id, projectId: 'delete-app-one', retentionDays: 30 }]);
    const viewed = await viewApplicationDeletion(deletion.id, getDeletions);
    expect(await viewed.json()).toMatchObject({ id: deletion.id, status: 'completed' });

    // Exactly the listed resources reached the teardown, with the backup choice. Nothing else did.
    const calls = destroyAdapter.destroyCalls.filter(call => [dev.id, prod.id, scratch.id, otherEnv.id].includes(call.environmentId));
    expect(calls.map(call => call.environmentId).sort()).toEqual([dev.id, prod.id].sort());
    const devCall = calls.find(call => call.environmentId === dev.id)!;
    expect(devCall.managedResources.map(resource => resource.id).sort()).toEqual([ids.api, ids.nightly, ids.db, ids.files, ids.token].sort());
    expect(devCall.databaseDeletions).toEqual([{ instanceName: 'shop-db', backup: KEEP_30_DAYS }]);
    expect(calls.find(call => call.environmentId === prod.id)!.managedResources.map(resource => resource.id)).toEqual([ids.apiProd]);
    // The environment's entries in the records bucket go, including those of the service added from Google Cloud.
    const cleaned = auditAdapter.artifactCleanupCalls.filter(call => call.environmentId === dev.id).at(-1)!;
    expect(cleaned.stateObjects?.exactObjects).toContain(`soldeck/${ORG}/${dev.id}/install.json`);
    expect(cleaned.stateObjects?.prefixes).toContain(`soldeck/${ORG}/${dev.id}/adopted-services/`);
    expect(auditAdapter.artifactCleanupCalls.some(call => call.environmentId === otherEnv.id || call.environmentId === scratch.id)).toBe(false);

    // Soldeck's records are gone; shared things and the other application are untouched.
    expect((await viewApplication(app.id, getApps)).status).toBe(404);
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE application_id = $1', [app.id])).rowCount).toBe(0);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE id = ANY($1::uuid[])', [Object.values(ids)])).rowCount).toBe(0);
    expect((await viewApplication(other.id, getApps)).status).toBe(200);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [otherService])).rowCount).toBe(1);
    expect((await harness.pool.query('SELECT released_at FROM managed_resources WHERE id = $1', [otherAdopted])).rows).toEqual([{ released_at: null }]);
    const { rows: projects } = await harness.pool.query('SELECT project_id, disconnected_at FROM cloud_targets WHERE id = ANY($1::uuid[]) ORDER BY project_id',
      [[projectOne.id, projectTwo.id]]);
    expect(projects).toEqual([{ project_id: 'delete-app-one', disconnected_at: null }, { project_id: 'delete-app-two', disconnected_at: null }]);
    // A connected project with no environment left: its page offers to create the default environment.
    await expect((await getApps()).findDefaultProjectEnvironment(projectTwo.id)).resolves.toBeNull();
    await expect((await getApps()).createProjectEnvironment(projectTwo.id, { reviewChanges: false, name: 'default' }, new Set(['review_changes_off']))).resolves.toMatchObject({ name: 'default', cloudTargetId: projectTwo.id });

    // Audit Log: the request, each environment's outcome with its resources, the final outcome.
    const audit = (await auditActions(app.id)).filter(entry => entry.action.startsWith('application_deletion'));
    expect(audit.map(entry => [entry.action, entry.outcome])).toEqual([
      ['application_deletion_requested', 'queued'],
      ['application_deletion_environment', 'succeeded'],
      ['application_deletion_environment', 'succeeded'],
      ['application_deletion_completed', 'succeeded'],
    ]);
    expect(audit[0]).toMatchObject({
      actor: 'dana@example.com',
      details: {
        deletionId: deletion.id, name: app.name, acceptedOverrides: confirmOverrides, databaseBackup: KEEP_30_DAYS,
        databases: ['shop-db'], bucketObjectsDeleted: true,
        environments: expect.arrayContaining([expect.objectContaining({
          name: 'dev', projectId: 'delete-app-one',
          resources: expect.arrayContaining([
            { kind: 'database', name: 'shop-db' },
            { kind: 'service', name: 'legacy-web', addedFromGoogleCloud: true },
          ]),
        })]),
      },
    });
    expect(audit.slice(1, 3).map(entry => entry.details.environment).sort()).toEqual(['dev', 'prod']);
    expect(audit.find(entry => entry.details.environment === 'dev')!.details.resources).toEqual(expect.arrayContaining([
      { kind: 'bucket', name: 'shop-files', outcome: 'deleted' },
      { kind: 'service', name: 'legacy-web', outcome: 'deleted', addedFromGoogleCloud: true },
    ]));
    expect(audit[3].details).toMatchObject({
      name: app.name, requestedBy: 'dana@example.com', summary: { deleted: 8, failed: 0, remaining: 0 },
      retainedFinalBackups: [{ instanceName: 'shop-db', projectId: 'delete-app-one', retentionDays: 30 }],
    });
  }, 90_000);

  it('lists topics, alerts, the load balancer and firewall rules among what goes', async () => {
    const app = await addApplication('Events');
    const dev = await addEnvironment(app.id, 'dev', projectOne.id);
    await addResource(dev.id, 'service', 'web', { domains: ['shop.example.com'], firewall: { allow: [] } });
    await addResource(dev.id, 'topic', 'orders');
    await addResource(dev.id, 'alert', 'web-down');
    await addResource(dev.id, 'service', 'api', { ingress: 'private', invokers: ['web'] });
    const seen = await preview(app.id);
    const [devPreview] = seen.environments;
    expect(devPreview.groups).toEqual([
      { kind: 'service', count: 2, names: ['api', 'web'] },
      { kind: 'topic', count: 1, names: ['orders'] },
      { kind: 'alert', count: 1, names: ['web-down'] },
    ]);
    expect(devPreview.requiredPermissions).toEqual(['run.services.delete', 'pubsub.topics.delete', 'monitoring.alertPolicies.delete']);
    expect(devPreview.alsoDeleted).toEqual([
      'The service accounts Soldeck created for these services and jobs',
      'The container images built for them',
      'The uploaded source archives of their builds',
      'The load balancer that serves their domains, with its address, certificates and caching',
      'The firewall rules of their domains',
      'The private network and private DNS zone that carry calls to their Internal services',
      'The subscriptions of their topics',
      'The uptime checks and email notification channels of their alerts',
      "Soldeck's records of dev in the project's records bucket",
    ]);
    expect(seen.totals).toEqual({ environments: 1, resources: 4, byKind: { service: 2, topic: 1, alert: 1 } });
    expect(seen.warnings[0].message).toBe(`Deleting ${app.name} deletes 2 services, 1 topic and 1 alert from Google Cloud, `
      + 'then removes the application and its 1 environment from Soldeck. It cannot be undone.');
  });

  it('deletes an application with nothing in Google Cloud after a simple confirmation, with no typed name', async () => {
    const app = await addApplication('Empty');
    await addEnvironment(app.id, 'dev', projectOne.id);
    const before = destroyAdapter.destroyCalls.length;
    const seen = await preview(app.id);
    expect(seen).toMatchObject({
      empty: true, kept: [], requires: { applicationName: false, databaseBackup: false, bucketObjects: false },
      warnings: [{
        code: 'permanent_delete',
        message: `Deleting ${app.name} removes it and its 1 environment from Soldeck. Nothing of it exists in Google Cloud. It cannot be undone.`,
      }],
    });
    const bare = await requestApplicationDeletion(app.id, post({}), getDeletions);
    expect(bare.status).toBe(409);
    expect((await viewApplication(app.id, getApps)).status).toBe(200);
    const response = await requestApplicationDeletion(app.id, post({ confirmOverrides: ['permanent_delete'] }), getDeletions);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ deleted: true, deletion: null });
    expect((await viewApplication(app.id, getApps)).status).toBe(404);
    // Nothing was sent to Google Cloud and no run was needed.
    expect(destroyAdapter.destroyCalls.length).toBe(before);
    expect((await harness.pool.query('SELECT 1 FROM application_deletions WHERE application_id = $1', [app.id])).rowCount).toBe(0);
    expect((await auditActions(app.id)).at(-1)).toMatchObject({
      action: 'application_deletion_completed', outcome: 'succeeded', actor: 'dana@example.com',
      details: { name: app.name, acceptedOverrides: ['permanent_delete'], cloudResources: 0 },
    });
  });

  it('asks before deleting databases without a final backup, and passes that choice to the database delete', async () => {
    const app = await addApplication('No backup');
    const env = await addEnvironment(app.id, 'dev', projectOne.id);
    await addResource(env.id, 'database', 'scratch-db');
    const seen = await preview(app.id);
    const base = { applicationName: app.name, previewDigest: seen.digest, databaseBackup: { mode: 'none' } };

    const unconfirmed = await requestApplicationDeletion(app.id, post({ ...base, confirmOverrides: ['permanent_delete'] }), getDeletions);
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [{ code: 'skip_safety_step', message: 'scratch-db is deleted without a final backup. The data and all of the backups are gone for good.' }],
    });
    const invalid = await requestApplicationDeletion(app.id,
      post({ ...base, databaseBackup: { mode: 'final_backup', retentionDays: 0 }, confirmOverrides: ['permanent_delete'] }), getDeletions);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: 'invalid_backup_choice' });

    const accepted = await requestApplicationDeletion(app.id,
      post({ ...base, confirmOverrides: ['permanent_delete', 'skip_safety_step'] }), getDeletions);
    expect(accepted.status).toBe(202);
    const { deletion } = await accepted.json() as { deletion: ApplicationDeletionRun };
    const done = await waitFor(deletion.id, 'completed');
    expect(destroyAdapter.destroyCalls.find(call => call.environmentId === env.id)!.databaseDeletions)
      .toEqual([{ instanceName: 'scratch-db', backup: { mode: 'none' } }]);
    // Nothing was kept, so nothing is listed as kept.
    expect(done.retainedBackups).toEqual([]);
    expect((await auditActions(app.id)).find(entry => entry.action === 'application_deletion_requested')!.details)
      .toMatchObject({ acceptedOverrides: ['permanent_delete', 'skip_safety_step'], databaseBackup: { mode: 'none' } });
  });

  it('needs the bucket acknowledgement only when a bucket has, or may have, objects', async () => {
    const app = await addApplication('Buckets');
    const env = await addEnvironment(app.id, 'dev', projectOne.id);
    await addResource(env.id, 'bucket', 'empty-bucket');
    bucketObjects.set('empty-bucket', 0);
    expect(await preview(app.id)).toMatchObject({
      buckets: [{ name: 'empty-bucket', contents: 'empty', objectCount: 0 }], requires: { bucketObjects: false },
    });

    // Google could not be asked: the bucket may contain objects.
    await addResource(env.id, 'bucket', 'unread-bucket');
    bucketObjects.set('unread-bucket', new Error('403'));
    await addResource(env.id, 'bucket', 'big-bucket');
    bucketObjects.set('big-bucket', 250);
    const seen = await preview(app.id);
    expect(seen.buckets).toEqual([
      { name: 'big-bucket', environmentName: 'dev', contents: 'has_objects', objectCount: 100, moreObjects: true },
      { name: 'empty-bucket', environmentName: 'dev', contents: 'empty', objectCount: 0, moreObjects: false },
      { name: 'unread-bucket', environmentName: 'dev', contents: 'unknown', objectCount: null, moreObjects: false },
    ]);
    expect(seen.requires.bucketObjects).toBe(true);
    const body = { applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete'] };
    const refused = await requestApplicationDeletion(app.id, post(body), getDeletions);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      code: 'bucket_objects_acknowledgement_required',
      error: 'big-bucket and unread-bucket may contain objects. Confirm that the objects are deleted too.',
    });
    expect((await harness.pool.query('SELECT 1 FROM environment_teardowns WHERE environment_id = $1', [env.id])).rowCount).toBe(0);

    const accepted = await requestApplicationDeletion(app.id, post({ ...body, deleteBucketObjects: true }), getDeletions);
    expect(accepted.status).toBe(202);
    const { deletion } = await accepted.json() as { deletion: ApplicationDeletionRun };
    await waitFor(deletion.id, 'completed');
    expect((await auditActions(app.id)).find(entry => entry.action === 'application_deletion_requested')!.details)
      .toMatchObject({ bucketObjectsDeleted: true });
  });

  it('refuses while something is running in an environment: one operation at a time', async () => {
    const app = await addApplication('Busy');
    const env = await addEnvironment(app.id, 'dev', projectOne.id);
    const service = await addResource(env.id, 'service', 'busy-api');
    const { rows: [change] } = await harness.pool.query<{ id: string }>(`INSERT INTO structural_changes
        (organization_id, environment_id, resource_id, action, status)
      VALUES ($1, $2, $3, 'destroy', 'applying') RETURNING id`, [ORG, env.id, service]);
    const blocked = 'Something is still running in dev. Wait for it to finish, then delete the application.';
    const seen = await preview(app.id);
    expect(seen.blockers).toEqual([{ environmentId: env.id, message: blocked }]);
    const body = { applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete'] };
    const response = await requestApplicationDeletion(app.id, post(body), getDeletions);
    expect(response.status).toBe(409);
    // A hard refusal, not a warning: no flag gets past it.
    expect(await response.json()).toEqual({ code: 'deletion_blocked', error: blocked });
    expect((await harness.pool.query('SELECT 1 FROM application_deletions WHERE application_id = $1', [app.id])).rowCount).toBe(0);

    // Google's own deletion protection is Google's answer: shown before anything starts.
    await harness.pool.query(`UPDATE structural_changes SET status = 'succeeded' WHERE id = $1`, [change.id]);
    await addResource(env.id, 'database', 'guarded-db', { deletionProtection: true });
    expect((await preview(app.id)).blockers).toEqual([{
      environmentId: env.id,
      message: 'The database guarded-db has deletion protection turned on in Google Cloud. Turn it off in the database settings, then delete the application.',
    }]);

    // A disconnected project cannot be reached.
    const stranded = await harness.targets.register({ projectId: 'delete-app-stranded', displayName: 'Stranded', defaultRegion: 'us-central1' });
    const strandedEnv = await addEnvironment(app.id, 'stranded', stranded.id);
    await addResource(strandedEnv.id, 'service', 'stranded-api');
    await harness.targets.disconnect(stranded.id, { confirmProjectId: stranded.projectId });
    expect((await preview(app.id)).blockers.map(blocker => blocker.message)).toContain(
      'Stranded is disconnected. Reconnect it so Soldeck can delete what stranded has in Google Cloud.');
  });

  it('leaves a clear partial state when one environment fails, and Retry finishes what remains without typing again', async () => {
    const app = await addApplication('Partial');
    const fine = await addEnvironment(app.id, 'alpha', projectOne.id);
    const broken = await addEnvironment(app.id, 'beta', projectOne.id);
    await addResource(fine.id, 'service', 'alpha-api');
    const stuck = await addResource(broken.id, 'service', 'beta-api');
    const reason = 'Google Cloud refused: the service beta-api cannot be deleted while it has a deletion lock.';
    destroyAdapter.setFailure({ organizationId: ORG, id: broken.id }, reason);
    const seen = await preview(app.id);
    const accepted = await requestApplicationDeletion(app.id,
      post({ applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete'] }), getDeletions);
    const { deletion } = await accepted.json() as { deletion: ApplicationDeletionRun };

    const partial = await waitFor(deletion.id, 'incomplete');
    expect(partial.errorMessage).toBe('1 environment could not be deleted: beta.');
    expect(partial.summary).toEqual({ deleted: 1, failed: 1, remaining: 1 });
    expect(partial.environments).toMatchObject([
      { name: 'alpha', state: 'deleted', recordsRemoved: true, items: [{ name: 'alpha-api', state: 'deleted', reason: null }] },
      { name: 'beta', state: 'failed', reason, recordsRemoved: false, items: [{ name: 'beta-api', state: 'failed', reason }] },
    ]);
    // Nothing is hidden: the application and what remains stay visible in Soldeck.
    expect((await viewApplication(app.id, getApps)).status).toBe(200);
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE id = $1', [fine.id])).rowCount).toBe(0);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [stuck])).rowCount).toBe(1);
    const shown = await preview(app.id);
    expect(shown.deletion).toMatchObject({ id: deletion.id, status: 'incomplete' });
    expect(shown.environments.map(environment => environment.name)).toEqual(['beta']);
    // A second deletion cannot start next to it.
    const again = await requestApplicationDeletion(app.id,
      post({ applicationName: app.name, previewDigest: shown.digest, confirmOverrides: ['permanent_delete'] }), getDeletions);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({
      code: 'deletion_active', error: `An earlier deletion of ${app.name} did not finish. Retry or cancel it first.`,
    });

    // Something new in the application is outside what was confirmed: Retry asks for a new review.
    const extra = await addResource(broken.id, 'secret', 'new-secret');
    const changed = await retryApplicationDeletion(app.id, post({}), getDeletions);
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ code: 'preview_changed', error: expect.stringContaining('has something new since you confirmed') });
    await harness.pool.query('DELETE FROM managed_resources WHERE id = $1', [extra]);

    destroyAdapter.setFailure({ organizationId: ORG, id: broken.id }, null);
    const retried = await retryApplicationDeletion(app.id, post({}), getDeletions);
    expect(retried.status).toBe(202);
    expect(await retried.json()).toMatchObject({ id: deletion.id, status: 'running', attempt: 2 });
    const done = await waitFor(deletion.id, 'completed');
    expect(done.summary).toEqual({ deleted: 2, failed: 0, remaining: 0 });
    expect((await viewApplication(app.id, getApps)).status).toBe(404);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [stuck])).rowCount).toBe(0);

    expect((await auditActions(app.id)).filter(entry => entry.action.startsWith('application_deletion'))
      .map(entry => [entry.action, entry.outcome, entry.details.environment ?? null])).toEqual([
      ['application_deletion_requested', 'queued', null],
      ['application_deletion_environment', 'succeeded', 'alpha'],
      ['application_deletion_environment', 'failed', 'beta'],
      ['application_deletion_incomplete', 'failed', null],
      ['application_deletion_retried', 'queued', null],
      ['application_deletion_environment', 'succeeded', 'beta'],
      ['application_deletion_completed', 'succeeded', null],
    ]);
    const failure = (await auditActions(app.id)).find(entry => entry.action === 'application_deletion_environment' && entry.outcome === 'failed')!;
    expect(failure.details).toMatchObject({ reason, resources: [{ kind: 'service', name: 'beta-api', outcome: 'failed', reason }] });
  }, 90_000);

  it('keeps the record of an added service Google refused to delete, says why, and Retry deletes it', async () => {
    const app = await addApplication('Added');
    const env = await addEnvironment(app.id, 'dev', projectOne.id);
    const own = await addResource(env.id, 'service', 'own-api');
    const first = await addAdoptedService(env.id, 'added-one', projectOne);
    const second = await addAdoptedService(env.id, 'added-two', projectOne);
    const before = googleDeletes.calls.length;
    const reason = "Your Google account doesn't have run.services.delete on added-one.";
    googleDeletes.failures.push(new GoogleResourceDeletionError('permission_denied', reason));
    const seen = await preview(app.id);
    expect(seen.environments[0]).toMatchObject({
      groups: [{ kind: 'service', count: 1, names: ['own-api'] }],
      addedFromGoogleCloud: { names: ['added-one', 'added-two'], note: 'Soldeck did not create them. They are deleted from Google Cloud too.' },
      requiredPermissions: ['run.services.delete'],
    });
    const accepted = await requestApplicationDeletion(app.id, post({
      applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete', 'not_created_by_soldeck'],
    }), getDeletions);
    expect(accepted.status).toBe(202);
    const { deletion } = await accepted.json() as { deletion: ApplicationDeletionRun };

    // Real outcomes per resource: what Soldeck created and the second added service are gone, the first is not.
    const partial = await waitFor(deletion.id, 'incomplete');
    expect(partial.errorMessage).toBe('1 environment could not be deleted: dev.');
    expect(partial.summary).toEqual({ deleted: 2, failed: 1, remaining: 1 });
    expect(partial.environments[0]).toMatchObject({
      name: 'dev', state: 'failed', recordsRemoved: false,
      reason: `added-one could not be deleted from Google Cloud. ${reason}`,
      items: [
        { name: 'own-api', adopted: false, state: 'deleted', reason: null },
        { name: 'added-one', adopted: true, state: 'failed', reason },
        { name: 'added-two', adopted: true, state: 'deleted', reason: null },
      ],
    });
    expect(googleDeletes.calls.slice(before).map(call => call.nativeName)).toEqual(['added-one', 'added-two']);
    // What Google kept is still listed in Soldeck; what Google deleted is released.
    expect((await viewApplication(app.id, getApps)).status).toBe(200);
    const { rows } = await harness.pool.query<{ id: string; released: boolean }>(
      'SELECT id, released_at IS NOT NULL AS released FROM managed_resources WHERE id = ANY($1::uuid[])', [[own, first, second]]);
    expect(rows.sort((left, right) => left.id.localeCompare(right.id))).toEqual(
      [{ id: first, released: false }, { id: second, released: true }].sort((left, right) => left.id.localeCompare(right.id)));
    // A stopped run does not keep asking Google.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(googleDeletes.calls.length).toBe(before + 2);

    const retried = await retryApplicationDeletion(app.id, post({}), getDeletions);
    expect(retried.status).toBe(202);
    const done = await waitFor(deletion.id, 'completed');
    expect(done.summary).toEqual({ deleted: 3, failed: 0, remaining: 0 });
    // Retry asked Google once more, for the one that was left.
    expect(googleDeletes.calls.slice(before).map(call => call.nativeName)).toEqual(['added-one', 'added-two', 'added-one']);
    expect((await viewApplication(app.id, getApps)).status).toBe(404);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE id = ANY($1::uuid[])', [[own, first, second]])).rowCount).toBe(0);
    const failure = (await auditActions(app.id)).find(entry => entry.action === 'application_deletion_environment' && entry.outcome === 'failed')!;
    expect(failure.details.resources).toEqual(expect.arrayContaining([
      { kind: 'service', name: 'added-one', outcome: 'failed', addedFromGoogleCloud: true, reason },
      { kind: 'service', name: 'added-two', outcome: 'deleted', addedFromGoogleCloud: true },
    ]));
  }, 90_000);

  it('asks Google to delete at most one added service per step, so no step outlasts its job', async () => {
    const app = await addApplication('One per step');
    const env = await addEnvironment(app.id, 'dev', projectOne.id);
    for (const name of ['step-one', 'step-two', 'step-three']) await addAdoptedService(env.id, name, projectOne);
    // Each step holds the run with a token of its own: the token seen while Google deletes tells the steps apart.
    const steps: string[] = [];
    const deleteInGoogle = googleDeletes.deleteResourceInGoogleAsUser.bind(googleDeletes);
    googleDeletes.deleteResourceInGoogleAsUser = async (target, options) => {
      const { rows: [run] } = await harness.pool.query<{ token: string }>(`SELECT worker_lease_token AS token
        FROM application_deletions WHERE application_id = $1 AND status = 'running'`, [app.id]);
      steps.push(run!.token);
      return deleteInGoogle(target, options);
    };
    try {
      const seen = await preview(app.id);
      const accepted = await requestApplicationDeletion(app.id, post({
        applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete', 'not_created_by_soldeck'],
      }), getDeletions);
      expect(accepted.status).toBe(202);
      const { deletion } = await accepted.json() as { deletion: ApplicationDeletionRun };
      const done = await waitFor(deletion.id, 'completed');
      expect(done.summary).toEqual({ deleted: 3, failed: 0, remaining: 0 });
      expect(steps).toHaveLength(3);
      expect(new Set(steps).size).toBe(3);
    } finally {
      googleDeletes.deleteResourceInGoogleAsUser = deleteInGoogle;
    }
  }, 90_000);

  it('lets the user cancel what remains: records stay for everything that was not deleted', async () => {
    const app = await addApplication('Cancelled');
    const env = await addEnvironment(app.id, 'dev', projectOne.id);
    const kept = await addResource(env.id, 'service', 'keep-me');
    destroyAdapter.setFailure({ organizationId: ORG, id: env.id }, 'Google Cloud refused the delete.');
    const seen = await preview(app.id);
    const accepted = await requestApplicationDeletion(app.id,
      post({ applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete'] }), getDeletions);
    const { deletion } = await accepted.json() as { deletion: ApplicationDeletionRun };
    await waitFor(deletion.id, 'incomplete');

    const cancelled = await cancelApplicationDeletion(app.id, post({}), getDeletions);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ id: deletion.id, status: 'cancelled', summary: { deleted: 0, failed: 1, remaining: 1 } });
    expect((await viewApplication(app.id, getApps)).status).toBe(200);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [kept])).rowCount).toBe(1);
    expect((await preview(app.id)).deletion).toBeNull();
    expect((await cancelApplicationDeletion(app.id, post({}), getDeletions)).status).toBe(404);
    expect((await retryApplicationDeletion(app.id, post({}), getDeletions)).status).toBe(404);
    expect((await auditActions(app.id)).at(-1)).toMatchObject({ action: 'application_deletion_cancelled', outcome: 'cancelled', actor: 'dana@example.com' });
    destroyAdapter.setFailure({ organizationId: ORG, id: env.id }, null);
  });

  it('stops a run as incomplete when Soldeck itself keeps failing, instead of looking busy forever', async () => {
    const app = await addApplication('Stuck');
    // A stored run the worker cannot read (its list of environments is not a list): every step throws.
    const { rows: [row] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO application_deletions (organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
      VALUES ($1, $2, $3, 'running', 'dana@example.com', 'x', '{"environments": 5}') RETURNING id`, [ORG, app.id, app.name]);
    await harness.boss.send(APPLICATION_DELETION_QUEUE, { organizationId: ORG, deletionId: row.id });
    await expect.poll(async () => (await harness.pool.query<{ status: string; error_message: string | null }>(
      'SELECT status, error_message FROM application_deletions WHERE id = $1', [row.id])).rows[0], { timeout: 40_000, interval: 250 })
      .toEqual({ status: 'incomplete', error_message: APPLICATION_DELETION_STUCK_MESSAGE });
    await harness.pool.query('DELETE FROM application_deletions WHERE id = $1', [row.id]);
  });

  it('answers 404 for an unknown application or deletion', async () => {
    expect((await previewApplicationDeletion(randomUUID(), getDeletions)).status).toBe(404);
    expect((await requestApplicationDeletion(randomUUID(), post({ confirmOverrides: ['permanent_delete'] }), getDeletions)).status).toBe(404);
    expect((await viewApplicationDeletion(randomUUID(), getDeletions)).status).toBe(404);
    expect((await viewApplicationDeletion('nope', getDeletions)).status).toBe(404);
  });
});
