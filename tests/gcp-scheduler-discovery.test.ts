/**
 * Cloud Scheduler jobs are read with the other resources of a project, as the signed-in
 * account, against a fake Google. Scheduler has no "all locations" listing, so the locations are
 * read first and then each location's jobs. No real GCP.
 */
import { describe, expect, test } from 'vitest';
import { GcpExternalResourceDiscoveryAdapter } from '../packages/gcp/src/gcp-discovery-adapter';
import { GcpUserTokenProvider, type GcpFetch } from '../packages/gcp/src/gcp-token-provider';
import { LOCATION_POLICY_GAP } from '../packages/gcp/src/gcp-location-policy';
import { scanSchedulerJobs } from '../packages/gcp/src/gcp-project-inventory';
import { GcpResourceDeletionAdapter } from '../apps/worker/src/gcp-resource-deletion';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import type { CloudTarget, ExternalResource } from '../packages/core/src/index';
import { EU_ONLY_POLICY, NO_LOCATION_POLICY } from './location-policy-answers';

const PROJECT = 'acme-prod';
const BASE = `https://cloudscheduler.googleapis.com/v1/projects/${PROJECT}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const job = (region: string, name: string, extra: object = {}) => ({
  name: `projects/${PROJECT}/locations/${region}/jobs/${name}`, schedule: '0 6 * * 1', timeZone: 'Europe/Berlin', state: 'ENABLED', ...extra,
});
/** What Google answers when an API is not turned on in the project. */
const serviceDisabled = () => json({ error: {
  code: 403, status: 'PERMISSION_DENIED',
  message: 'Cloud Scheduler API has not been used in project 123456789 before or it is disabled. Enable it by visiting the console then retry.',
  details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
    metadata: { service: 'cloudscheduler.googleapis.com', consumer: 'projects/123456789' } }],
} }, 403);
const forbidden = () => json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }, 403);

function google(handler: (url: URL) => Response) {
  const requests: { method: string; url: string }[] = [];
  const fetchImpl: GcpFetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    requests.push({ method: (init?.method ?? 'GET').toUpperCase(), url: url.href });
    return handler(url);
  };
  return { tokens: new GcpUserTokenProvider({ fetchImpl, accessToken: 'user-token', account: 'you@example.com' }), fetchImpl, requests };
}

/**
 * Resource Manager v1 projects.getEffectiveOrgPolicy, as Google answers it (location-policy-answers.ts):
 * `policy`, or Google's answer when none applies. Null for any other address.
 */
function locationPolicy(url: URL, policy: object | null): Response | null {
  if (url.hostname !== 'cloudresourcemanager.googleapis.com' || !url.pathname.endsWith(':getEffectiveOrgPolicy')) return null;
  return json(policy ?? NO_LOCATION_POLICY);
}

/** A project with Cloud Scheduler on: the given jobs per location, every other location empty. */
function scheduler(jobsByRegion: Record<string, (url: URL) => Response>, locations = Object.keys(jobsByRegion)) {
  return (url: URL): Response | null => {
    if (url.hostname !== 'cloudscheduler.googleapis.com') return null;
    if (url.pathname === `/v1/projects/${PROJECT}/locations`) {
      return json({ locations: locations.map(locationId => ({ name: `projects/${PROJECT}/locations/${locationId}`, locationId })) });
    }
    const match = /\/locations\/([a-z0-9-]+)\/jobs$/.exec(url.pathname);
    return match && jobsByRegion[match[1]!] ? jobsByRegion[match[1]!]!(url) : json({});
  };
}

describe('listing Cloud Scheduler jobs', () => {
  test('reads every location, follows pagination and keeps what a row needs', async () => {
    const answer = scheduler({
      'europe-west3': url => url.searchParams.get('pageToken') === 'p2'
        ? json({ jobs: [job('europe-west3', 'publish-digest', { pubsubTarget: { topicName: `projects/${PROJECT}/topics/digest`, data: 'c2VjcmV0' } })] })
        : json({ nextPageToken: 'p2', jobs: [job('europe-west3', 'weekly-report', {
          description: 'Sends the weekly report',
          httpTarget: {
            uri: 'https://user:pass@reports.example.com/run?token=abc123#frag', httpMethod: 'POST',
            headers: { Authorization: 'Bearer very-secret' }, body: 'c2VjcmV0',
          },
        })] }),
      // A region Soldeck has nothing else in.
      'asia-south1': () => json({ jobs: [
        job('asia-south1', 'start-export', { state: 'PAUSED', timeZone: 'Etc/UTC', httpTarget: {
          uri: `https://run.googleapis.com/v2/projects/${PROJECT}/locations/us-central1/jobs/nightly-export:run`, httpMethod: 'POST',
          oauthToken: { serviceAccountEmail: 'runner@acme-prod.iam.gserviceaccount.com' },
        } }),
        job('asia-south1', 'ping-app', { state: 'DISABLED', appEngineHttpTarget: { relativeUri: '/tasks/ping?key=1', httpMethod: 'GET' } }),
      ] }),
      'us-central1': () => json({}),
    });
    const { tokens, requests } = google(url => answer(url)!);
    const scan = await scanSchedulerJobs(tokens, PROJECT);

    expect(scan.coverage).toEqual({ resourceType: 'schedule', scope: '*', status: 'complete', count: 4, message: null });
    expect(scan.resources.map(item => `${item.resourceType}:${item.nativeName}@${item.region}=${item.status}`).sort()).toEqual([
      'schedule:ping-app@asia-south1=disabled',
      'schedule:publish-digest@europe-west3=enabled',
      'schedule:start-export@asia-south1=paused',
      'schedule:weekly-report@europe-west3=enabled',
    ]);
    const metadataOf = (name: string) => scan.resources.find(item => item.nativeName === name)!.metadata;
    expect(metadataOf('weekly-report')).toMatchObject({
      schedule: '0 6 * * 1', timeZone: 'Europe/Berlin', state: 'ENABLED', description: 'Sends the weekly report',
      targetKind: 'http', targetUri: 'https://reports.example.com/run', httpMethod: 'POST', targetTopic: null, targetJob: null,
    });
    expect(metadataOf('start-export')).toMatchObject({
      targetKind: 'run_job', timeZone: 'Etc/UTC', targetJob: { projectId: PROJECT, region: 'us-central1', name: 'nightly-export' },
    });
    expect(metadataOf('publish-digest')).toMatchObject({ targetKind: 'pubsub', targetTopic: `projects/${PROJECT}/topics/digest`, targetUri: null });
    expect(metadataOf('ping-app')).toMatchObject({ targetKind: 'app_engine', targetUri: '/tasks/ping', httpMethod: 'GET' });
    // Nothing that can hold a credential is kept: no query string, user, password, header or body.
    expect(JSON.stringify(scan.resources)).not.toMatch(/abc123|very-secret|c2VjcmV0|user:pass|runner@/);

    // Read-only, one request per location plus the locations and the second page; never `locations/-`.
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(requests.map(request => request.url).sort()).toEqual([
      `${BASE}/locations`,
      `${BASE}/locations/asia-south1/jobs`,
      `${BASE}/locations/europe-west3/jobs`,
      `${BASE}/locations/europe-west3/jobs?pageToken=p2`,
      `${BASE}/locations/us-central1/jobs`,
    ]);
  });

  test.each([
    ['with the reason Google sends today', serviceDisabled],
    ['with only the older sentence', () => json({ error: {
      code: 403, message: 'Cloud Scheduler API has not been used in project 123456789 before or it is disabled.',
    } }, 403)],
  ])('an API that is not turned on %s means "no scheduler jobs", not a failed sync', async (_label, refusal) => {
    const { tokens, requests } = google(refusal);
    const scan = await scanSchedulerJobs(tokens, PROJECT);
    expect(scan).toEqual({ resources: [], coverage: { resourceType: 'schedule', scope: '*', status: 'complete', count: 0, message: null } });
    expect(requests).toEqual([{ method: 'GET', url: `${BASE}/locations` }]);
  });

  test('a refusal or an outage is reported as such and never as "none"', async () => {
    const denied = await scanSchedulerJobs(google(forbidden).tokens, PROJECT);
    expect(denied).toEqual({ resources: [], coverage: {
      resourceType: 'schedule', scope: '*', status: 'denied', count: 0, message: 'Permission to list resources was denied.',
    } });
    const down = await scanSchedulerJobs(google(() => json({ error: { code: 503, message: 'backend error' } }, 503)).tokens, PROJECT);
    expect(down.coverage).toMatchObject({ status: 'failed', count: 0 });

    // One location could not be read: what was read is kept, and the answer says it is not everything.
    const answer = scheduler({
      'europe-west3': () => json({ jobs: [job('europe-west3', 'weekly-report')] }),
      'us-east1': forbidden,
    });
    const partial = await scanSchedulerJobs(google(url => answer(url)!).tokens, PROJECT);
    expect(partial.coverage).toEqual({
      resourceType: 'schedule', scope: '*', status: 'partial', count: 1, message: 'The inventory listing was incomplete.',
    });
    expect(partial.resources.map(item => item.nativeName)).toEqual(['weekly-report']);
  });

  test('a location closed by the organisation and a job from another location are handled', async () => {
    const closed = () => json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Location me-central2 is not allowed.', details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LOCATION_POLICY_VIOLATED', domain: 'googleapis.com',
    }] } }, 403);
    const answer = scheduler({
      'me-central2': closed,
      // An answer naming another location than the one asked for is not trusted.
      'us-east1': () => json({ jobs: [job('europe-west3', 'misplaced'), job('us-east1', 'in-place')] }),
    });
    const scan = await scanSchedulerJobs(google(url => locationPolicy(url, null) ?? answer(url)!).tokens, PROJECT);
    expect(scan.resources.map(item => `${item.nativeName}@${item.region}`)).toEqual(['in-place@us-east1']);
    expect(scan.coverage).toMatchObject({ status: 'partial', count: 1 });
    // No location policy applies: the closed location holds nothing.
    const onlyClosed = await scanSchedulerJobs(
      google(url => locationPolicy(url, null) ?? scheduler({ 'me-central2': closed })(url)!).tokens, PROJECT);
    expect(onlyClosed.coverage).toMatchObject({ status: 'complete', count: 0 });
  });

  test.each([
    ['a location policy applies', (url: URL) => locationPolicy(url, EU_ONLY_POLICY)],
    ['the location policy cannot be read', (url: URL) => url.hostname === 'cloudresourcemanager.googleapis.com' ? forbidden() : null],
  ])('when %s, closed locations are named gaps, and the policy is read once', async (_label, policy) => {
    const closed = () => json({ error: { code: 403, status: 'PERMISSION_DENIED',
      message: "Permission denied on 'locations/me-central2' (or it may not exist).", details: [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LOCATION_POLICY_VIOLATED', domain: 'googleapis.com',
      }] } }, 403);
    const answer = scheduler({ 'me-central2': closed, 'me-west1': closed, 'europe-west3': () => json({ jobs: [job('europe-west3', 'report')] }) });
    const { tokens, requests } = google(url => policy(url) ?? answer(url)!);
    const scan = await scanSchedulerJobs(tokens, PROJECT);
    expect(scan.coverage).toEqual({ resourceType: 'schedule', scope: '*', status: 'partial', count: 1,
      message: 'Not read in me-central2, me-west1: closed to this project by a location policy.' });
    expect(requests.filter(req => req.url.endsWith(':getEffectiveOrgPolicy'))).toEqual([{ method: 'POST',
      url: `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:getEffectiveOrgPolicy` }]);
    expect(LOCATION_POLICY_GAP).toBe('Not read: closed to this project by a location policy.');
  });
});

describe('the project sync', () => {
  const target: CloudTarget = {
    id: 'target-1', organizationId: 'org-1', projectId: PROJECT, displayName: 'Acme', defaultRegion: 'us-central1',
    status: 'healthy', diagnostics: [],
  };
  /** Everything else in the project is empty. */
  const emptyProject = (url: URL): Response => {
    if (url.pathname.endsWith('/locations/-/services')) return json({ services: [] });
    if (url.pathname.endsWith('/locations')) return json({ locations: [] });
    if (url.pathname.endsWith('/instances')) return json({ items: [] });
    if (url.pathname.endsWith('/secrets')) return json({ secrets: [], totalSize: 0 });
    if (url.hostname === 'storage.googleapis.com') return json({ items: [] });
    throw new Error(`Unexpected request: ${url.href}`);
  };

  test('lists scheduler jobs with the other resources, and keeps them out of the comparison between syncs', async () => {
    const answer = scheduler({ 'europe-west3': () => json({ jobs: [job('europe-west3', 'weekly-report')] }) });
    const { fetchImpl } = google(url => answer(url) ?? emptyProject(url));
    const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl, accessToken: 'user-token' }).discoverExternalResources(target);
    expect(scan.resources).toEqual([expect.objectContaining({
      resourceType: 'schedule', nativeName: 'weekly-report', region: 'europe-west3', status: 'enabled',
    })]);
    expect(scan.coverage).toContainEqual({ resourceType: 'schedule', scope: '*', status: 'complete', count: 1, message: null });
    expect(scan.coverage.every(entry => entry.status === 'complete')).toBe(true);
    expect(scan.snapshotResources).toEqual([]);
  });

  test('a project without the Cloud Scheduler API syncs completely', async () => {
    const { fetchImpl } = google(url => url.hostname === 'cloudscheduler.googleapis.com' ? serviceDisabled() : emptyProject(url));
    const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl, accessToken: 'user-token' }).discoverExternalResources(target);
    expect(scan.resources).toEqual([]);
    expect(scan.coverage.every(entry => entry.status === 'complete')).toBe(true);
    expect(scan.coverage).toContainEqual({ resourceType: 'schedule', scope: '*', status: 'complete', count: 0, message: null });
  });

  test('checking one schedule again reads only that scheduler job', async () => {
    const { fetchImpl, requests } = google(() => json(job('europe-west3', 'weekly-report', { state: 'PAUSED' })));
    const resource = {
      id: 'ext-1', resourceType: 'schedule', nativeName: 'weekly-report', region: 'europe-west3',
    } as ExternalResource;
    const observed = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl, accessToken: 'user-token' })
      .observeExternalResource(target, resource, { includeLogs: false });
    expect(observed).toMatchObject({ resourceType: 'schedule', nativeName: 'weekly-report', region: 'europe-west3', liveStatus: 'paused' });
    expect(requests).toEqual([{ method: 'GET', url: `${BASE}/locations/europe-west3/jobs/weekly-report` }]);
  });
});

describe('deleting a Cloud Scheduler job as the signed-in account', () => {
  type Call = { method: string; url: string; projectId: string | null };
  function deleter(handler: (call: Call) => unknown) {
    const calls: Call[] = [];
    const adapter = new GcpResourceDeletionAdapter({
      requestJson: async <T>(projectId: string | null, url: string, init: RequestInit = {}) => {
        const call = { method: init.method ?? 'GET', url, projectId };
        calls.push(call);
        return await handler(call) as T;
      },
    }, { pollIntervalMs: 1, sleep: async () => undefined });
    return { adapter, calls };
  }
  const schedule = { projectId: PROJECT, resourceType: 'schedule', nativeName: 'weekly-report', region: 'europe-west3' } as const;

  test('one DELETE on exactly that job, nothing else', async () => {
    const { adapter, calls } = deleter(() => ({}));
    expect(await adapter.deleteResourceInGoogleAsUser(schedule)).toEqual({
      alreadyGone: false, logs: ['Deleted the Cloud Scheduler job weekly-report in europe-west3.'],
    });
    expect(calls).toEqual([{ method: 'DELETE', projectId: PROJECT, url: `${BASE}/locations/europe-west3/jobs/weekly-report` }]);
  });

  test('already gone counts as deleted; a refusal is passed on in Google\'s words', async () => {
    const gone = deleter(() => { throw new GcpApiError('Job not found.', 404, 'cloudscheduler.googleapis.com'); });
    expect(await gone.adapter.deleteResourceInGoogleAsUser(schedule)).toMatchObject({ alreadyGone: true });

    const reason = `Your Google account doesn't have cloudscheduler.jobs.delete on projects/${PROJECT}/locations/europe-west3/jobs/weekly-report.`;
    const refused = deleter(() => { throw new GcpApiError(reason, 403, 'cloudscheduler.googleapis.com', 'IAM_PERMISSION_DENIED'); });
    await expect(refused.adapter.deleteResourceInGoogleAsUser(schedule)).rejects.toMatchObject({ code: 'permission_denied', message: reason });
    expect(refused.calls).toHaveLength(1);
  });
});
