/**
 * Cloud Scheduler jobs made outside Soldeck ("schedules") are listed with the other
 * resources Soldeck did not create and can be deleted through the same confirmation. Soldeck's own
 * schedules (the schedule of a Job it manages) are told apart by their exact name and never listed.
 * Throw-away database, fake Google: nothing here can reach a real project.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  deleteExternalResource, listExternalResources, previewExternalResourceDelete, triggerDiscovery,
} from '../apps/web/src/external-resources-api';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { projectApiLocks } from '../packages/core/src/apis';
import {
  DIRECT_DELETE_RESOURCE_TYPES, EXTERNAL_RESOURCE_DELETE_PERMISSION, EXTERNAL_RESOURCE_TYPES, GoogleResourceDeletionError, MANAGEABLE_RESOURCE_TYPES, NOT_CREATED_BY_SOLDECK_MESSAGE,
  gcpConsoleUrl, managedScheduleName, scheduleCadenceText, scheduleRunJobTarget, scheduleTargetSummary,
  type DiscoveredExternalResource, type ExternalResource, type InventoryCoverage, type ScheduleMetadata,
} from '../packages/core/src/external-resources';
import { FakeExternalResourceDiscoveryAdapter, FakeGoogleResourceDeletionAdapter } from '../packages/core/src/fakes/external-resources';
import {
  ALL_CHECKED_PERMISSIONS, GCP_CAPABILITIES, GCP_CAPABILITY_IDS, permissionGateReason, summarizeProjectAccess,
} from '../packages/core/src/gcp-permissions';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { projectApiUsage } from '../packages/db/src/apis';
import { externalResources, runDiscoveryWorker } from '../packages/db/src/external-resources';
import { getExternalResourceDeletion, runOperationsWorker } from '../packages/db/src/operations';
import { managedJobScheduleName, managedScheduleNames } from '../packages/db/src/physical-ownership';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const org = DEFAULT_ORGANIZATION_ID;
let harness: Awaited<ReturnType<typeof createHarness>>;
const google = new FakeGoogleResourceDeletionAdapter();
const storage = new FakeBucketsAdapter();
const discovery = new FakeExternalResourceDiscoveryAdapter();
/** Per project: what the next sync answers for Cloud Scheduler instead of "read completely". */
const schedulerCoverage = new Map<string, Pick<InventoryCoverage, 'status' | 'message'> | 'absent'>();

beforeAll(async () => {
  harness = await createHarness();
  await runOperationsWorker(harness.pool, harness.boss, new FakeDay2OperationsAdapter(), storage, undefined, google);
  await runDiscoveryWorker(harness.pool, harness.boss, {
    observeExternalResource: discovery.observeExternalResource.bind(discovery),
    async discoverExternalResources(target) {
      const scan = await discovery.discoverExternalResources(target);
      const override = schedulerCoverage.get(target.projectId);
      if (!override) return scan;
      return {
        resources: scan.resources.filter(item => item.resourceType !== 'schedule'),
        coverage: override === 'absent'
          ? scan.coverage.filter(entry => entry.resourceType !== 'schedule')
          : scan.coverage.map(entry => entry.resourceType === 'schedule' ? { ...entry, ...override, count: 0 } : entry),
      };
    },
  });
});
afterAll(async () => { await harness?.close(); });

const service = () => externalResources(harness.pool, harness.boss, org);
const getDeletion = async (actor: Parameters<typeof getExternalResourceDeletion>[2]) =>
  getExternalResourceDeletion(harness.pool, harness.boss, actor, storage);

async function project(suffix: string) {
  return harness.targets.register({ projectId: `ext-sched-${suffix}`, displayName: `Project ${suffix}`, defaultRegion: 'us-central1' });
}

const schedule = (nativeName: string, region: string, metadata: Partial<ScheduleMetadata> = {}, status = 'enabled'): DiscoveredExternalResource => ({
  resourceType: 'schedule', nativeName, region, status,
  metadata: { schedule: '0 6 * * 1', timeZone: 'Europe/Berlin', state: 'ENABLED', targetKind: 'http', targetUri: 'https://reports.example.com/run', ...metadata },
});

async function listed(target: { id: string }) {
  const response = await listExternalResources(new Request(`http://localhost/api/external-resources?cloudTargetId=${target.id}`), async () => service());
  return ((await response.json()) as { resources: ExternalResource[] }).resources;
}

/** Runs one sync of the project and waits for it. Returns the stored state of that sync. */
async function sync(target: { id: string }) {
  const response = await triggerDiscovery(target.id,
    new Request(`http://localhost/api/cloud-targets/${target.id}/discover`, { method: 'POST' }), async () => service());
  expect(response.status).toBe(202);
  const { discoveryId } = await response.json() as { discoveryId: string };
  const run = () => harness.pool.query<{ status: string; coverage: InventoryCoverage[] }>(
    `SELECT inventory->>'status' AS status, inventory->'coverage' AS coverage FROM discovery_runs WHERE discovery_id = $1`, [discoveryId])
    .then(({ rows }) => rows[0]);
  await expect.poll(async () => (await run())?.status, { timeout: WAIT_TIME_MS }).toMatch(/^(succeeded|partial|failed)$/);
  return (await run())!;
}

async function insert(target: { id: string }, name: string, region = 'europe-west3') {
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata)
    VALUES ($1, $2, 'schedule', $3, $4, 'enabled', $5) RETURNING id`,
  [org, target.id, name, region, { schedule: '0 6 * * 1', timeZone: 'Etc/UTC', targetKind: 'http', targetUri: 'https://reports.example.com/run' }]);
  return id;
}

const send = (id: string, body?: unknown) => deleteExternalResource(id, new Request(`http://localhost/api/external-resources/${id}/delete`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}), getDeletion);
const preview = (id: string) => previewExternalResourceDelete(id, new Request(`http://localhost/api/external-resources/${id}/delete`), getDeletion);
const operation = (id: string) => harness.pool.query(
  'SELECT status, result, error_message AS "errorMessage", operation_type AS "operationType", parameters, logs FROM operations WHERE id = $1', [id])
  .then(({ rows }) => rows[0]);
const finished = (id: string, status: 'succeeded' | 'failed') =>
  expect.poll(() => operation(id), { timeout: WAIT_TIME_MS }).toMatchObject({ status });
const stored = (id: string) => harness.pool.query('SELECT 1 FROM external_resources WHERE id = $1', [id]).then(result => result.rowCount);
const auditOf = (operationId: string) => harness.pool.query<{ actor: string; action: string; outcome: string; details: Record<string, unknown> }>(
  `SELECT actor, action, outcome, details FROM audit_log WHERE details->>'operationId' = $1 ORDER BY id`, [operationId])
  .then(({ rows }) => rows);
const callsFor = (name: string) => google.calls.filter(call => call.nativeName === name);

describe('what counts as a schedule', () => {
  test('the kind is listed and deletable, but is not something Soldeck creates, changes or compares', () => {
    expect(EXTERNAL_RESOURCE_TYPES).toEqual([...MANAGEABLE_RESOURCE_TYPES, 'schedule']);
    expect(MANAGEABLE_RESOURCE_TYPES).not.toContain('schedule');
    expect(DIRECT_DELETE_RESOURCE_TYPES).toContain('schedule');
    expect(gcpConsoleUrl('acme-prod', 'europe-west3', 'schedule', 'weekly-report'))
      .toBe('https://console.cloud.google.com/cloudscheduler/jobs/details/europe-west3/weekly-report?project=acme-prod');
  });

  test('the delete permission is asked about, and never changes what an Owner reads', () => {
    expect(EXTERNAL_RESOURCE_DELETE_PERMISSION.schedule).toBe('cloudscheduler.jobs.delete');
    expect(ALL_CHECKED_PERMISSIONS).toContain('cloudscheduler.jobs.delete');
    // Listing is not gated, so it is not asked about. Creating is: saving a job with a schedule needs it.
    expect(ALL_CHECKED_PERMISSIONS.filter(permission => permission.startsWith('cloudscheduler.')).sort())
      .toEqual(['cloudscheduler.jobs.create', 'cloudscheduler.jobs.delete']);
    // It belongs to no capability: a project that lacks only this one still reads "full control".
    expect(GCP_CAPABILITY_IDS.flatMap(id => [...GCP_CAPABILITIES[id].view, ...GCP_CAPABILITIES[id].manage])).not.toContain('cloudscheduler.jobs.delete');
    const without = summarizeProjectAccess('p', ALL_CHECKED_PERMISSIONS.filter(permission => permission !== 'cloudscheduler.jobs.delete'), 'you@example.com');
    expect(without.level).toBe('full');
    expect(without.capabilities.every(entry => entry.level === 'full' && entry.missing.length === 0)).toBe(true);
    expect(permissionGateReason({ access: without, permission: 'cloudscheduler.jobs.delete', project: 'Acme' }))
      .toBe("Your Google account doesn't have cloudscheduler.jobs.delete in Acme.");
    const owner = summarizeProjectAccess('p', ALL_CHECKED_PERMISSIONS, 'you@example.com');
    expect(owner.level).toBe('full');
    expect(permissionGateReason({ access: owner, permission: 'cloudscheduler.jobs.delete', project: 'Acme' })).toBeNull();
  });

  test('what a schedule starts is read from its target, in plain words', () => {
    const run = { projectId: 'acme-prod', region: 'us-central1', name: 'nightly-export' };
    expect(scheduleRunJobTarget('https://run.googleapis.com/v2/projects/acme-prod/locations/us-central1/jobs/nightly-export:run')).toEqual(run);
    expect(scheduleRunJobTarget('https://us-central1-run.googleapis.com/v2/projects/acme-prod/locations/us-central1/jobs/nightly-export:run')).toEqual(run);
    expect(scheduleRunJobTarget('https://us-central1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/acme-prod/jobs/nightly-export:run'))
      .toMatchObject({ projectId: 'acme-prod', name: 'nightly-export' });
    // Anything else is a plain address: a look-alike host or path is not a job.
    for (const uri of [
      'https://run.googleapis.com.evil.example/v2/projects/acme-prod/locations/us-central1/jobs/nightly-export:run',
      'https://run.googleapis.com/v2/projects/acme-prod/locations/us-central1/services/api',
      'https://reports.example.com/run', '', null, undefined,
    ]) expect(scheduleRunJobTarget(uri)).toBeNull();

    expect(scheduleTargetSummary({ targetKind: 'run_job', targetJob: run })).toBe('Runs job nightly-export');
    expect(scheduleTargetSummary({ targetKind: 'http', targetUri: 'https://reports.example.com/run' })).toBe('Calls https://reports.example.com/run');
    expect(scheduleTargetSummary({ targetKind: 'pubsub', targetTopic: 'projects/acme-prod/topics/digest' })).toBe('Publishes to topic digest');
    expect(scheduleTargetSummary({ targetKind: 'app_engine', targetUri: '/tasks/ping' })).toContain('/tasks/ping');
    expect(scheduleCadenceText({ schedule: '0 6 * * 1', timeZone: 'Europe/Berlin' })).toBe('0 6 * * 1 (Europe/Berlin)');
    for (const text of [scheduleTargetSummary({}), scheduleCadenceText({}), scheduleTargetSummary({ targetKind: 'unknown' })]) {
      expect(text ?? '').not.toMatch(/—|cron job/i);
    }
  });

  test('Soldeck\'s name for the schedule of a Job is the one its infrastructure module gives it', () => {
    const environmentId = '5b1f6f0e-1111-4222-8333-444455556666';
    const digest = createHash('sha256').update(`${org}/${environmentId}`).digest('hex').slice(0, 20);
    expect(managedJobScheduleName(org, environmentId, 'nightly')).toBe(`soldeck-${digest}-nightly`);
    expect(managedScheduleName(digest, 'nightly')).toBe(`soldeck-${digest}-nightly`);
    // The same expression in the module that creates it. If either side changes, this fails.
    const module = readFileSync(new URL('../infra/opentofu/serverless-core/main.tf', import.meta.url), 'utf8');
    expect(module).toContain('environment_name      = "soldeck-${substr(sha256("${var.organization_id}/${var.environment_id}"), 0, 20)}"');
    expect(module).toMatch(/resource "google_cloud_scheduler_job" "jobs" \{\s+for_each\s+= local\.scheduled_jobs\s+name\s+= "\$\{local\.environment_name\}-\$\{each\.value\.name\}"/);
  });
});

describe('discovery', () => {
  test('lists a schedule made outside Soldeck, in any region, and never Soldeck\'s own', { timeout: 60_000 }, async () => {
    const target = await project('discover');
    const apps = applications(harness.pool, org);
    const app = await apps.createApplication({ name: 'schedules discover' });
    const environment = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'dev', protectionTier: 'standard' });
    // Two Jobs Soldeck manages here: one with a schedule set, one without.
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'job', 'nightly', $3, 'pending'), ($1, $2, 'job', 'manual', '{}', 'pending')`,
    [org, environment.id, { schedule: '0 2 * * *' }]);
    const own = managedJobScheduleName(org, environment.id, 'nightly');
    const reserved = managedJobScheduleName(org, environment.id, 'manual');
    expect(await managedScheduleNames(harness.pool, target.projectId)).toEqual(new Set([own, reserved]));

    discovery.setDiscoveredResources(target, [
      // Made by hand, in a region where Soldeck has nothing.
      schedule('weekly-report', 'asia-south1'),
      schedule('start-export', 'us-central1', {
        targetKind: 'run_job', targetUri: null, targetJob: { projectId: target.projectId, region: 'us-central1', name: 'nightly' },
      }, 'paused'),
      // Soldeck's own schedules, exactly as Cloud Scheduler lists them.
      schedule(own, 'us-central1', { description: 'managed-by=soldeck' }),
      schedule(reserved, 'us-central1'),
      // Names that only look like Soldeck's are outside schedules.
      schedule(`${own}-copy`, 'us-central1'),
      schedule('soldeck-0123456789abcdef0123-nightly', 'us-central1'),
      schedule(own.toUpperCase(), 'us-central1'),
    ]);
    const first = await sync(target);
    expect(first.status).toBe('succeeded');
    expect(first.coverage).toContainEqual(expect.objectContaining({ resourceType: 'schedule', scope: '*', status: 'complete' }));

    const rows = await listed(target);
    expect(rows.map(row => `${row.resourceType}:${row.nativeName}@${row.region}=${row.status}`).sort()).toEqual([
      `schedule:${own.toUpperCase()}@us-central1=enabled`,
      `schedule:${own}-copy@us-central1=enabled`,
      'schedule:soldeck-0123456789abcdef0123-nightly@us-central1=enabled',
      'schedule:start-export@us-central1=paused',
      'schedule:weekly-report@asia-south1=enabled',
    ].sort());
    const report = rows.find(row => row.nativeName === 'weekly-report')!;
    expect(report).toMatchObject({
      ownership: 'external', projectId: target.projectId,
      metadata: { schedule: '0 6 * * 1', timeZone: 'Europe/Berlin', targetKind: 'http', targetUri: 'https://reports.example.com/run' },
    });
    expect(rows.find(row => row.nativeName === 'start-export')!.metadata).toMatchObject({ targetJob: { name: 'nightly' } });

    // A schedule changing or disappearing in Google is not an "outside change" to review.
    discovery.setDiscoveredResources(target, [schedule('weekly-report', 'asia-south1', { schedule: '0 7 * * 1' }, 'paused'), schedule(own, 'us-central1')]);
    expect((await sync(target)).status).toBe('succeeded');
    expect((await listed(target)).map(row => `${row.nativeName}=${row.status}:${(row.metadata as ScheduleMetadata).schedule}`))
      .toEqual(['weekly-report=paused:0 7 * * 1']);
    const { rows: [review] } = await harness.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM drift_review_items WHERE cloud_target_id = $1', [target.id]);
    expect(review.count).toBe(0);

    // The outside schedule keeps Cloud Scheduler "in use" on the APIs page.
    const usage = await projectApiUsage(harness.pool, target.projectId);
    expect(usage.outsideSchedules).toBe(1);
    expect(projectApiLocks(usage)['cloudscheduler.googleapis.com']).toContain('Runs 1 schedule made outside Soldeck in this project.');
  });

  test('Cloud Scheduler not turned on reads as "none"; a listing Google refused keeps what was known', { timeout: 60_000 }, async () => {
    const target = await project('unread');
    discovery.setDiscoveredResources(target, [schedule('weekly-report', 'europe-west3')]);
    expect((await sync(target)).status).toBe('succeeded');
    expect((await listed(target)).map(row => row.nativeName)).toEqual(['weekly-report']);

    // Google refused the listing: the sync still finishes, says it is not everything, and nothing is dropped.
    schedulerCoverage.set(target.projectId, { status: 'denied', message: 'Permission to list resources was denied.' });
    const refused = await sync(target);
    expect(refused.status).toBe('partial');
    expect((await listed(target)).map(row => row.nativeName)).toEqual(['weekly-report']);

    // The API is not turned on (the worker reports a complete, empty answer): a clean sync with no schedules.
    schedulerCoverage.set(target.projectId, { status: 'complete', message: null });
    const off = await sync(target);
    expect(off.status).toBe('succeeded');
    expect(off.coverage).toContainEqual({ resourceType: 'schedule', scope: '*', status: 'complete', count: 0, message: null });
    expect(await listed(target)).toEqual([]);
    schedulerCoverage.delete(target.projectId);
  });

  test('a sync that says nothing about Cloud Scheduler (an older worker) is still complete and drops nothing', { timeout: 60_000 }, async () => {
    const target = await project('older-worker');
    const id = await insert(target, 'kept-schedule');
    schedulerCoverage.set(target.projectId, 'absent');
    const run = await sync(target);
    expect(run.status).toBe('succeeded');
    expect(run.coverage.some(entry => entry.resourceType === 'schedule')).toBe(false);
    expect(await stored(id)).toBe(1);
    schedulerCoverage.delete(target.projectId);
  });
});

describe('deleting a schedule made outside Soldeck', () => {
  test('a bare request is asked and deletes nothing; a confirmed one deletes exactly that scheduler job', { timeout: 30_000 }, async () => {
    const target = await project('delete');
    const id = await insert(target, 'weekly-report');
    const other = await insert(target, 'weekly-report', 'us-central1');
    const neighbour = await insert(target, 'monthly-report');

    expect(await (await preview(id)).json()).toMatchObject({
      permission: 'cloudscheduler.jobs.delete', blocker: null,
      resource: { resourceType: 'schedule', nativeName: 'weekly-report', region: 'europe-west3', projectId: target.projectId },
      warnings: [{ code: 'not_created_by_soldeck', message: NOT_CREATED_BY_SOLDECK_MESSAGE }],
    });

    const bare = await send(id);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({
      code: 'confirmation_required', warnings: [{ code: 'not_created_by_soldeck', message: NOT_CREATED_BY_SOLDECK_MESSAGE }],
    });
    // The warning alone is not enough, and neither is the name alone.
    const unnamed = await send(id, { confirmOverrides: ['not_created_by_soldeck'] });
    expect(unnamed.status).toBe(400);
    expect(await unnamed.json()).toMatchObject({ code: 'name_confirmation_required' });
    const wrong = await send(id, { nameConfirmation: 'monthly-report', confirmOverrides: ['not_created_by_soldeck'] });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: 'name_confirmation_required', error: 'Enter "weekly-report" exactly to delete this schedule.' });
    expect((await send(id, { nameConfirmation: 'weekly-report' })).status).toBe(409);
    // A field the request does not know is refused, not ignored.
    expect((await send(id, { nameConfirmation: 'weekly-report', force: true, confirmOverrides: ['not_created_by_soldeck'] })).status).toBe(400);
    expect((await harness.pool.query('SELECT 1 FROM operations WHERE resource_id = ANY($1::uuid[])', [[id, other, neighbour]])).rowCount).toBe(0);
    expect(google.calls).toEqual([]);
    expect(await stored(id)).toBe(1);

    const accepted = await send(id, { nameConfirmation: 'weekly-report', confirmOverrides: ['not_created_by_soldeck'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    expect(started).toMatchObject({
      operationType: 'external_resource_delete', ownership: 'external', resourceId: id, resourceName: 'weekly-report',
      startedBy: { kind: 'operator', name: 'you@example.com' },
    });
    await finished(started.id, 'succeeded');

    // One delete, for this scheduler job in this location, and nothing else.
    expect(google.calls).toEqual([{ projectId: target.projectId, resourceType: 'schedule', nativeName: 'weekly-report', region: 'europe-west3' }]);
    expect(await operation(started.id)).toMatchObject({
      parameters: { projectId: target.projectId, resourceType: 'schedule', region: 'europe-west3', nameConfirmation: 'weekly-report' },
      result: { deleted: { resourceType: 'schedule', name: 'weekly-report', region: 'europe-west3', projectId: target.projectId }, alreadyGone: false, finalBackup: null },
    });
    // Gone from the list at once; the same name in another location and the neighbour stay.
    expect(await stored(id)).toBe(0);
    expect(await stored(other)).toBe(1);
    expect(await stored(neighbour)).toBe(1);

    expect(await auditOf(started.id)).toMatchObject([
      { actor: 'you@example.com', action: 'external_resource_delete', outcome: 'requested', details: {
        resourceType: 'schedule', resourceName: 'weekly-report', projectId: target.projectId,
        acceptedOverrides: ['not_created_by_soldeck'], confirmedWarnings: [{ code: 'not_created_by_soldeck' }],
      } },
      { actor: 'operations worker', action: 'external_resource_delete', outcome: 'succeeded', details: {
        deleted: { resourceType: 'schedule', name: 'weekly-report' }, alreadyGone: false, acceptedOverrides: ['not_created_by_soldeck'],
      } },
    ]);
  });

  test('Google\'s refusal is passed on in Google\'s words and the schedule stays listed', { timeout: 30_000 }, async () => {
    const target = await project('denied');
    const id = await insert(target, 'locked-schedule');
    const reason = `Your Google account doesn't have cloudscheduler.jobs.delete on projects/${target.projectId}/locations/europe-west3/jobs/locked-schedule.`;
    google.failures.push(new GoogleResourceDeletionError('permission_denied', reason));
    const accepted = await send(id, { nameConfirmation: 'locked-schedule', confirmOverrides: ['not_created_by_soldeck'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    await finished(started.id, 'failed');
    expect(await operation(started.id)).toMatchObject({ errorMessage: reason, result: null });
    expect(callsFor('locked-schedule')).toHaveLength(1);
    expect(await stored(id)).toBe(1);
    expect((await auditOf(started.id)).at(-1)).toMatchObject({ outcome: 'failed', details: { errorMessage: reason, resourceName: 'locked-schedule' } });
  });

  test('a Protected Environment in the project and a Job that now owns the name are asked about too', { timeout: 30_000 }, async () => {
    const target = await project('warnings');
    const apps = applications(harness.pool, org);
    const app = await apps.createApplication({ name: 'schedules warnings' });
    const prod = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'prod', protectionTier: 'protected' });
    // Listed as an outside schedule first; then a Job with the matching name is created in Soldeck.
    const name = managedJobScheduleName(org, prod.id, 'nightly');
    const id = await insert(target, name, 'us-central1');
    const plain = await insert(target, 'weekly-report');
    expect(((await (await send(plain)).json()).warnings as { code: string }[]).map(warning => warning.code))
      .toEqual(['not_created_by_soldeck', 'protected_environment']);
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'job', 'nightly', '{}', 'pending')`, [org, prod.id]);

    const asked = await send(id, { nameConfirmation: name, confirmOverrides: ['not_created_by_soldeck'] });
    expect(asked.status).toBe(409);
    const body = await asked.json() as { warnings: { code: string; message: string }[] };
    expect(body.warnings.map(warning => warning.code)).toEqual(['in_use', 'protected_environment']);
    expect(body.warnings[0]!.message).toBe('A job in Soldeck runs on this schedule. Deleting it here stops that job running at its set times until its next change.');
    expect(callsFor(name)).toEqual([]);

    const accepted = await send(id, { nameConfirmation: name, confirmOverrides: ['not_created_by_soldeck', 'in_use', 'protected_environment'] });
    expect(accepted.status).toBe(202);
    const { operation: started } = await accepted.json();
    await finished(started.id, 'succeeded');
    expect(callsFor(name)).toHaveLength(1);
    expect((await auditOf(started.id))[0]!.details).toMatchObject({ acceptedOverrides: ['not_created_by_soldeck', 'in_use', 'protected_environment'] });
  });
});

test('migration 054: the database accepts the new kind and still refuses what it refused before', async () => {
  expect((await harness.pool.query('SELECT 1 FROM soldeck_migrations WHERE version = 54')).rowCount).toBe(1);
  const target = await project('migration');
  const resource = (type: string) => harness.pool.query(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata)
    VALUES ($1, $2, $3, 'm-thing', 'us-central1', 'active', '{}') RETURNING id`, [org, target.id, type]);
  await expect(resource('topic')).rejects.toMatchObject({ constraint: 'external_resources_resource_type_check' });
  for (const type of MANAGEABLE_RESOURCE_TYPES) await expect(resource(type)).resolves.toMatchObject({ rowCount: 1 });
  const { rows: [{ id }] } = await resource('schedule');

  const deletion = (parameters: object, status = 'succeeded') => harness.pool.query(`INSERT INTO operations
    (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters)
    VALUES ($1, 'external_resource_delete', 'external', $2, 'm-thing', $3, $4, $5)`, [org, id, target.id, status, parameters]);
  const base = { projectId: target.projectId, resourceType: 'schedule', region: 'us-central1', nameConfirmation: 'm-thing' };
  const refused = { constraint: 'external_resource_delete_parameters_check' };
  await expect(deletion(base)).resolves.toMatchObject({ rowCount: 1 });
  await expect(deletion({ ...base, nameConfirmation: 'other' })).rejects.toMatchObject(refused);
  await expect(deletion({ ...base, region: undefined })).rejects.toMatchObject(refused);
  await expect(deletion({ ...base, resourceType: 'bucket' })).rejects.toMatchObject(refused);
  await expect(deletion({ ...base, resourceType: 'topic' })).rejects.toMatchObject(refused);
  // A database still needs its backup choice, exactly as before.
  await expect(deletion({ ...base, resourceType: 'database' })).rejects.toMatchObject(refused);
  await expect(deletion({ ...base, resourceType: 'database', backup: { mode: 'none' } })).resolves.toMatchObject({ rowCount: 1 });
  // One deletion of a resource at a time is unchanged.
  await expect(deletion(base, 'awaiting_confirmation')).resolves.toMatchObject({ rowCount: 1 });
  await expect(deletion(base, 'awaiting_confirmation')).rejects.toMatchObject({ constraint: 'operations_active_external_resource_delete' });
});
