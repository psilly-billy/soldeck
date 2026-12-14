import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_ORGANIZATION_ID, projectDeletions } from '../packages/db/src/index';
import { type ProjectContents } from '../packages/core/src/project-deletion';
import { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import { CONTENTS_READ_PROBLEM, CONTENTS_SIGN_IN_PROBLEM } from '../packages/db/src/project-deletion';
import { GcpExternalResourceDiscoveryAdapter } from '../packages/gcp/src/gcp-discovery-adapter';
import type { GcpFetch } from '../packages/gcp/src/gcp-token-provider';
import { resetQuotaProjectMemory, SignInRequiredError, userCredentials } from '../packages/gcp/src/gcp-user-credentials';
import { projectDeletionRoutes } from '../apps/web/src/project-deletion-api';
import { createHarness } from './harness';
import { EU_ONLY_POLICY } from './location-policy-answers';

// "Delete project" read through the real Google adapter, with Google simulated by `fetchImpl`: a read
// that fails must never look like a live, empty project.
const BASE = 'http://127.0.0.1:3999';
const OTHER_INSTALL = '11111111-1111-4111-8111-111111111111';
const OTHER_ENV = '33333333-3333-4333-8333-333333333333';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);
beforeEach(() => {
  resetQuotaProjectMemory();
  vi.spyOn(userCredentials, 'signedInAccount').mockResolvedValue('you@example.com');
});
afterEach(() => { vi.restoreAllMocks(); });

let serial = 0;
/** A project whose latest sync knew another install's database and a bucket holding Soldeck records. */
async function projectWithSync() {
  const projectId = `contents-read-${String(++serial).padStart(4, '0')}`;
  const target = await harness.targets.register({ projectId, displayName: `Read ${serial}`, defaultRegion: 'europe-west1' });
  await harness.pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project' WHERE id = $1`,
    [target.id, `${projectId}-soldeck-state`]);
  await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
    VALUES ($1, $2, 'database', 'orders', 'europe-west1', $3), ($1, $2, 'bucket', $4, 'eu', $5)`,
  [DEFAULT_ORGANIZATION_ID, target.id,
    { labels: { 'managed-by': 'soldeck', 'soldeck-install': OTHER_INSTALL }, soldeckInstall: 'other' },
    `${projectId}-tfstate`, { holdsSoldeckState: true }]);
  await harness.pool.query(`INSERT INTO discovery_runs (organization_id, cloud_target_id, discovery_id, inventory, architecture)
    VALUES ($1, $2, gen_random_uuid(), $3, '{"status":"skipped"}')`,
  [DEFAULT_ORGANIZATION_ID, target.id, { status: 'succeeded', completedAt: '2026-12-01T10:00:00.000Z' }]);
  return { target, projectId };
}

async function contentsWith(fetchImpl: GcpFetch, targetId: string) {
  const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
  const lifecycle = new FakeProjectLifecycleAdapter();
  const routes = projectDeletionRoutes(async () => ({
    deletions: async actor => projectDeletions(harness.pool, harness.boss, actor, { lifecycle }),
    lifecycle,
    readContents: target => adapter.readProjectContents(target, AbortSignal.timeout(60_000)),
  }));
  const response = await routes.CONTENTS(new Request(`${BASE}/api/cloud-targets/${targetId}/deletion/contents`), targetId);
  return { status: response.status, body: await response.json() as ProjectContents };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const googleError = (status: number, reason: string) => json({ error: { code: status, message: reason, status: reason } }, status);

/** Google answering each address with `answer(url)`; an empty listing for anything it does not name. */
function google(answer: (url: string) => Response | undefined): GcpFetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return answer(url) ?? json({});
  }) as GcpFetch;
}

/** What the dialog shows from the latest sync: another install's database and both records buckets. */
function expectLatestSync(body: ProjectContents, projectId: string) {
  expect(body).toMatchObject({
    source: 'last_sync', readAt: '2026-12-01T10:00:00.000Z',
    otherInstalls: [{ resourceType: 'database', count: 1 }],
    recordsBuckets: expect.arrayContaining([
      { name: `${projectId}-soldeck-state`, current: true }, { name: `${projectId}-tfstate`, current: false },
    ]),
  });
}

describe('a "Delete project" read that Google does not answer', () => {
  test('the network is down: the latest sync, labelled, with what it knew', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    const { status, body } = await contentsWith((async () => { throw new TypeError('fetch failed'); }) as GcpFetch, target.id);
    expect(status).toBe(200);
    expectLatestSync(body, projectId);
    expect(body).toMatchObject({ readProblem: CONTENTS_READ_PROBLEM, signInRequired: false });
  });

  test('Google refuses every request (403): the latest sync, labelled', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    const { status, body } = await contentsWith(google(() => googleError(403, 'PERMISSION_DENIED')), target.id);
    expect(status).toBe(200);
    expectLatestSync(body, projectId);
    expect(body).toMatchObject({ readProblem: CONTENTS_READ_PROBLEM, signInRequired: false });
  });

  test('the account is signed out: it is asked to sign in, and the latest sync is shown', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockRejectedValue(new SignInRequiredError());
    const { target, projectId } = await projectWithSync();
    const { status, body } = await contentsWith((async () => { throw new Error('Google must not be asked'); }) as GcpFetch, target.id);
    expect(status).toBe(200);
    expectLatestSync(body, projectId);
    expect(body).toMatchObject({ readProblem: CONTENTS_SIGN_IN_PROBLEM, signInRequired: true });
  });

  test('Google no longer accepts the sign-in (401): it is asked to sign in', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    const { status, body } = await contentsWith(google(() => googleError(401, 'UNAUTHENTICATED')), target.id);
    expect(status).toBe(200);
    expectLatestSync(body, projectId);
    expect(body).toMatchObject({ readProblem: CONTENTS_SIGN_IN_PROBLEM, signInRequired: true });
  });

  test('Google answers for the project but none of the listings: the latest sync, labelled', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    const { status, body } = await contentsWith(google(url => url.startsWith('https://cloudresourcemanager.googleapis.com/')
      ? json({ projectId }) : googleError(403, 'PERMISSION_DENIED')), target.id);
    expect(status).toBe(200);
    expectLatestSync(body, projectId);
    expect(body).toMatchObject({ readProblem: CONTENTS_READ_PROBLEM, signInRequired: false });
  });

  test('only the bucket listing fails: the live read names the records buckets the sync and the records knew', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    const { status, body } = await contentsWith(google(url =>
      url.startsWith('https://storage.googleapis.com/storage/v1/b?') ? googleError(403, 'PERMISSION_DENIED') : undefined), target.id);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      source: 'google', readProblem: null, signInRequired: false, incomplete: ['bucket'], lastSyncAt: '2026-12-01T10:00:00.000Z',
      // The database listing answered: the sync's database is gone.
      otherInstalls: [],
    });
    expect(body.recordsBuckets).toEqual(expect.arrayContaining([
      { name: `${projectId}-soldeck-state`, current: true }, { name: `${projectId}-tfstate`, current: false },
    ]));
  });

  test('a region a location policy closes is not shown as empty: jobs are incomplete and the job the sync found there is listed', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'job', 'nightly-export', 'me-central2', '{}')`, [DEFAULT_ORGANIZATION_ID, target.id]);
    // Google's answer for a region closed to the project, as read live.
    const closed = () => json({ error: { code: 403, status: 'PERMISSION_DENIED',
      message: "Permission denied on 'locations/me-central2' (or it may not exist).", details: [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LOCATION_POLICY_VIOLATED', domain: 'googleapis.com',
        metadata: { service: 'run.googleapis.com' } }] } }, 403);
    const { status, body } = await contentsWith(google(url => {
      if (url.endsWith(':getEffectiveOrgPolicy')) {
        return json(EU_ONLY_POLICY);
      }
      if (url === `https://run.googleapis.com/v1/projects/${projectId}/locations`) {
        return json({ locations: [{ locationId: 'europe-west1' }, { locationId: 'me-central2' }] });
      }
      if (url.includes('/locations/me-central2/')) return closed();
      return undefined;
    }), target.id);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      source: 'google', readProblem: null, incomplete: ['job'], lastSyncAt: '2026-12-01T10:00:00.000Z',
      notSoldeck: [{ resourceType: 'job', count: 1 }],
    });
  });
});

describe('Cloud Scheduler jobs in a "Delete project" read', () => {
  test('are read, and another install\'s are grouped under it, by their description or by the job they run', async () => {
    vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token');
    const { target, projectId } = await projectWithSync();
    const scheduler = `https://cloudscheduler.googleapis.com/v1/projects/${projectId}/locations`;
    const runJobs = `https://run.googleapis.com/v2/projects/${projectId}/locations/europe-west1/jobs`;
    const { status, body } = await contentsWith(google(url => {
      if (url.startsWith(`https://run.googleapis.com/v1/projects/${projectId}/locations`)) return json({ locations: [{ locationId: 'europe-west1' }] });
      if (url.startsWith(runJobs)) {
        return json({ jobs: [{ name: `projects/${projectId}/locations/europe-west1/jobs/report`,
          labels: { 'managed-by': 'soldeck', 'soldeck-install': OTHER_INSTALL, 'soldeck-env': OTHER_ENV } }] });
      }
      if (url.startsWith(`${scheduler}/europe-west1/jobs`)) {
        return json({ jobs: [
          // Says in its description which environment it belongs to.
          { name: `projects/${projectId}/locations/europe-west1/jobs/nightly`, description: `managed-by=soldeck, soldeck-env=${OTHER_ENV}` },
          // Starts another install's Cloud Run job.
          { name: `projects/${projectId}/locations/europe-west1/jobs/report-trigger`,
            httpTarget: { uri: `https://run.googleapis.com/v2/projects/${projectId}/locations/europe-west1/jobs/report:run` } },
          // Made outside Soldeck.
          { name: `projects/${projectId}/locations/europe-west1/jobs/backup` },
        ] });
      }
      if (url.startsWith(scheduler)) return json({ locations: [{ locationId: 'europe-west1' }] });
      return undefined;
    }), target.id);
    expect(status).toBe(200);
    expect(body.source).toBe('google');
    expect(body.otherInstalls).toEqual([{ resourceType: 'job', count: 1 }, { resourceType: 'schedule', count: 2 }]);
    expect(body.notSoldeck).toEqual([{ resourceType: 'schedule', count: 1 }]);
  });
});
