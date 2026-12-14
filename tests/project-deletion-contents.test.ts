import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { applications, DEFAULT_ORGANIZATION_ID, projectDeletions } from '../packages/db/src/index';
import type { ActorContext } from '../packages/core/src/actor';
import type { DiscoveredExternalResource, ExternalResourceScan, InventoryCoverage } from '../packages/core/src/external-resources';
import { type ProjectContents } from '../packages/core/src/project-deletion';
import { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import { getInstallIdentity } from '../packages/db/src/install-identity';
import { CONTENTS_READ_PROBLEM, CONTENTS_SIGN_IN_PROBLEM, type ProjectContentsReader } from '../packages/db/src/project-deletion';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';
import { projectDeletionRoutes } from '../apps/web/src/project-deletion-api';
import { createHarness } from './harness';

// Requests are built and handed to the route function directly: no server is involved.
const BASE = 'http://127.0.0.1:3999';
const OTHER_INSTALL = '11111111-1111-4111-8111-111111111111';
const OTHER_ENV = '22222222-2222-4222-8222-222222222222';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

let serial = 0;
async function newProject() {
  const projectId = `contents-project-${String(++serial).padStart(4, '0')}`;
  const target = await harness.targets.register({ projectId, displayName: `Contents ${serial}`, defaultRegion: 'europe-west1' });
  return { target, projectId };
}

const complete = (resourceType: InventoryCoverage['resourceType']): InventoryCoverage =>
  ({ resourceType, scope: '*', status: 'complete', count: 0, message: null });

function resource(resourceType: DiscoveredExternalResource['resourceType'], nativeName: string,
  metadata: Record<string, unknown> = {}): DiscoveredExternalResource {
  return { resourceType, nativeName, region: resourceType === 'bucket' ? 'eu' : 'europe-west1', status: 'active', metadata };
}

/** A simulated Google: answers the read with `scan`, or throws `error`, and records what it was asked. */
function google(answer: ExternalResourceScan | Error) {
  const asked: { projectId: string; defaultRegion: string }[] = [];
  const read: ProjectContentsReader = async target => {
    asked.push({ projectId: target.projectId, defaultRegion: target.defaultRegion });
    if (answer instanceof Error) throw answer;
    return structuredClone(answer);
  };
  return { read, asked };
}

function routesWith(read: ProjectContentsReader | null, actor?: Partial<ActorContext>) {
  const lifecycle = new FakeProjectLifecycleAdapter();
  const raw = projectDeletionRoutes(async () => ({
    deletions: async signedIn => projectDeletions(harness.pool, harness.boss, { ...signedIn, ...actor }, { lifecycle }),
    lifecycle,
    readContents: read,
  }));
  return {
    lifecycle,
    contents: (targetId: string) => raw.CONTENTS(new Request(`${BASE}/api/cloud-targets/${targetId}/deletion/contents`), targetId),
  };
}

/** Rows a read must never add: Activity, stored sync results, install conflicts. */
async function rowCounts() {
  const { rows: [counts] } = await harness.pool.query(`SELECT
    (SELECT count(*) FROM audit_log)::int AS audit, (SELECT count(*) FROM external_resources)::int AS external,
    (SELECT count(*) FROM environment_install_conflicts)::int AS conflicts`);
  return counts;
}

describe('what "Delete project" lists before the user confirms', () => {
  test('it reads the project live and names what another install made and every bucket holding Soldeck records, even when this install never synced', async () => {
    const { target, projectId } = await newProject();
    const environment = await applications(harness.pool, DEFAULT_ORGANIZATION_ID)
      .createProjectEnvironment(target.id, { name: 'dev', protectionTier: 'standard' });
    await harness.pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project' WHERE id = $1`,
      [target.id, `${projectId}-soldeck-state`]);
    const { installId } = await getInstallIdentity(harness.pool);
    const { read, asked } = google({
      resources: [
        // Another install, by its install label and by an environment this install never had.
        resource('service', 'shop', { labels: { 'managed-by': 'soldeck', 'soldeck-install': OTHER_INSTALL, 'soldeck-env': OTHER_ENV } }),
        resource('database', 'orders', { labels: { 'managed-by': 'soldeck', 'soldeck-env': OTHER_ENV } }),
        // This install's own, left behind in Google Cloud.
        resource('secret', 'token', { labels: { 'managed-by': 'soldeck', 'soldeck-install': installId, 'soldeck-env': environment.id } }),
        // Records buckets: this project's, one found to hold Soldeck's records, one labelled as a state bucket.
        resource('bucket', `${projectId}-soldeck-state`, { labels: { 'soldeck-system': 'true' } }),
        resource('bucket', `${projectId}-tfstate`, { holdsSoldeckState: true }),
        resource('bucket', 'old-records', { labels: { 'soldeck-system': 'true', 'soldeck-purpose': 'soldeck-state' } }),
        // Soldeck's GitHub source bucket: part of Soldeck, not a records bucket.
        resource('bucket', `${projectId}-github-app-source`),
        // Made outside Soldeck; one bucket could not be looked into.
        resource('bucket', 'uploads'),
        resource('bucket', 'locked', { holdsSoldeckStateUnknown: true }),
        resource('schedule', 'nightly'),
      ],
      coverage: [complete('service'), complete('bucket'), complete('secret'), complete('job'), complete('schedule'),
        { resourceType: 'database', scope: '*', status: 'denied', count: 0, message: 'Permission denied.' }],
    });
    const before = await rowCounts();
    const { contents, lifecycle } = routesWith(read);

    const response = await contents(target.id);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = await response.json() as ProjectContents;
    expect(body).toEqual({
      cloudTargetId: target.id, projectId, source: 'google', readAt: expect.any(String), readProblem: null,
      signInRequired: false, lastSyncAt: null, incomplete: ['database'], uncheckedBuckets: 1,
      thisInstall: [{ resourceType: 'secret', count: 1 }],
      otherInstalls: [{ resourceType: 'database', count: 1 }, { resourceType: 'service', count: 1 }],
      recordsBuckets: [
        { name: `${projectId}-soldeck-state`, current: true },
        { name: `${projectId}-tfstate`, current: false },
        { name: 'old-records', current: false },
      ],
      soldeckSystem: [{ resourceType: 'bucket', name: `${projectId}-github-app-source` }],
      notSoldeck: [{ resourceType: 'bucket', count: 2 }, { resourceType: 'schedule', count: 1 }],
    });
    // One read of exactly this project, as the account; nothing changed in Google Cloud or in Soldeck.
    expect(asked).toEqual([{ projectId, defaultRegion: 'europe-west1' }]);
    expect(lifecycle.deleted).toEqual([]);
    expect(await rowCounts()).toEqual(before);
  });

  test('when Google cannot be read it shows the latest sync, says so, and still names another install and the records buckets', async () => {
    const { target, projectId } = await newProject();
    const environment = await applications(harness.pool, DEFAULT_ORGANIZATION_ID)
      .createProjectEnvironment(target.id, { name: 'prod', protectionTier: 'standard' });
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'api', '{}', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'database', 'orders', 'europe-west1', $3), ($1, $2, 'bucket', $4, 'eu', $5), ($1, $2, 'bucket', 'uploads', 'eu', '{}')`,
    [DEFAULT_ORGANIZATION_ID, target.id,
      { labels: { 'managed-by': 'soldeck', 'soldeck-install': OTHER_INSTALL }, soldeckInstall: 'other' },
      `${projectId}-tfstate`, { holdsSoldeckState: true }]);
    await harness.pool.query(`INSERT INTO discovery_runs (organization_id, cloud_target_id, discovery_id, inventory, architecture)
      VALUES ($1, $2, gen_random_uuid(), $3, '{"status":"skipped"}')`,
    [DEFAULT_ORGANIZATION_ID, target.id, { status: 'succeeded', completedAt: '2026-12-01T10:00:00.000Z' }]);

    const { read } = google(new Error('socket hang up'));
    const body = await (await routesWith(read).contents(target.id)).json() as ProjectContents;
    expect(body).toMatchObject({
      source: 'last_sync', readAt: '2026-12-01T10:00:00.000Z', readProblem: CONTENTS_READ_PROBLEM,
      thisInstall: [{ resourceType: 'service', count: 1 }],
      otherInstalls: [{ resourceType: 'database', count: 1 }],
      recordsBuckets: [{ name: `${projectId}-tfstate`, current: false }],
      notSoldeck: [{ resourceType: 'bucket', count: 1 }],
    });
    // The fake cloud has no live read: the latest sync, without a problem sentence.
    expect(await (await routesWith(null).contents(target.id)).json()).toMatchObject({ source: 'last_sync', readProblem: null });
  });

  test('a signed-out account is asked to sign in, and the latest sync is shown, said to be one', async () => {
    const { target } = await newProject();
    const response = await routesWith(google(new SignInRequiredError()).read).contents(target.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ source: 'last_sync', signInRequired: true, readProblem: CONTENTS_SIGN_IN_PROBLEM });
  });

  test('a project the account cannot reach, or a disconnected one, is not found and Google is not asked', async () => {
    const { target } = await newProject();
    const hiddenRead = google({ resources: [], coverage: [] });
    expect((await routesWith(hiddenRead.read, { hiddenCloudTargetIds: [target.id] }).contents(target.id)).status).toBe(404);
    expect(hiddenRead.asked).toEqual([]);
    await harness.pool.query('UPDATE cloud_targets SET disconnected_at = clock_timestamp() WHERE id = $1', [target.id]);
    const disconnectedRead = google({ resources: [], coverage: [] });
    expect((await routesWith(disconnectedRead.read).contents(target.id)).status).toBe(404);
    expect(disconnectedRead.asked).toEqual([]);
    expect((await routesWith(disconnectedRead.read).contents('not-an-id')).status).toBe(404);
  });
});
