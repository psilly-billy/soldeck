/**
 * Every way Soldeck reads Google Cloud is tried again when Google answers 429 (a per-minute quota
 * used up) or a brief 5xx, with a bounded wait; a change is sent once; and a read that still fails
 * says what could not be read and what to do.
 *
 * The 429 answers below are Google's own shapes: `RESOURCE_EXHAUSTED` with an ErrorInfo reason
 * `RATE_LIMIT_EXCEEDED` (Resource Manager, Cloud Run, IAM, Service Usage, Cloud SQL Admin, Logging),
 * and the older `errors[].reason: rateLimitExceeded` form that Cloud Storage answers with 429 and
 * BigQuery answers with 403.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getUserAccessToken: vi.fn(async () => 'token') }));
vi.mock('../packages/gcp/src/gcp-user-credentials', async original => ({
  ...(await original<typeof import('../packages/gcp/src/gcp-user-credentials')>()),
  getUserAccessToken: mocks.getUserAccessToken,
}));

import { fetchCloudSqlHttp } from '../apps/worker/src/cloud-sql-instance-deletion';
import { readCloudRunService } from '../apps/worker/src/gcp-adoption-reader';
import { GcpBillingAdapter } from '../packages/gcp/src/gcp-billing';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { databaseAdminHandler, type DatabaseAdministrationService } from '../apps/web/src/database-admin-api';
import { classifyAdminMutationResult, describeAdminMutation } from '../apps/web/src/components/workspace/database-manage-model';
import { ADMIN_RECOVERY_CODES, DatabaseAdminProviderError, type AdminMutationRecord, type DatabaseTarget } from '../packages/core/src/database-admin';
import { GcpBucketsAdapter } from '../packages/gcp/src/gcp-buckets';
import { GcpIamAdapter } from '../packages/gcp/src/gcp-iam';
import { GcpJobsAdapter } from '../packages/gcp/src/gcp-jobs';
import { GcpApiError, GcpReadUnavailableError } from '../packages/gcp/src/gcp-api-error';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { GcpServiceDomainsAdapter } from '../packages/gcp/src/gcp-service-domains';
import { GcpServiceUsageAdapter } from '../packages/gcp/src/gcp-service-usage';
import { inspectExternalDatabase, readMissingGcpApis } from '../apps/worker/src/opentofu-google-apis';
import { GcsStructuralArtifactStore } from '../packages/gcp/src/structural-artifact-store';
import { checkStructuralServiceTraffic, cloudRunRolloutPort } from '../packages/gcp/src/structural-service-traffic';
import {
  describeGoogleRead, isEtagGuardedWrite, isGoogleRead, MAX_GOOGLE_READ_MS, MAX_TRANSIENT_READ_WAIT_MS, readWithRetry, sendEtagGuardedWrite,
  TRANSIENT_READ_DELAYS_MS,
} from '../packages/gcp/src/transient-read';

const PROJECT = 'example-project';
const NUMBER = '123456789012';

/** Google's answer when a per-minute read quota is used up (most APIs). */
function quotaExceeded(service: string) {
  return Response.json({ error: {
    code: 429,
    message: `Quota exceeded for quota metric 'Read requests' and limit 'Read requests per minute' of service '${service}' for consumer 'project_number:${NUMBER}'.`,
    status: 'RESOURCE_EXHAUSTED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com',
      metadata: { service, consumer: `projects/${NUMBER}`, quota_metric: `${service}/read_requests`, quota_limit: 'ReadRequestsPerMinutePerProject' },
    }],
  } }, { status: 429 });
}

/** Cloud Storage's 429 (JSON API, older error form). */
function storageRateLimit() {
  return Response.json({ error: {
    code: 429, message: 'The project exceeded the rate limit for CloudStorage and project.',
    errors: [{ message: 'The project exceeded the rate limit for CloudStorage and project.', domain: 'usageLimits', reason: 'rateLimitExceeded' }],
  } }, { status: 429 });
}

interface Sent { method: string; url: string }

/**
 * A fake Google that answers the first request to each address (and method) with a 429, then
 * with `answer`. `reads` counts what was sent per address.
 */
function throttledOnce(answer: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const throttled = new Set<string>();
  const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    sent.push({ method, url });
    const key = `${method} ${url}`;
    if (!throttled.has(key)) {
      throttled.add(key);
      const host = new URL(url).hostname;
      return host === 'storage.googleapis.com' ? storageRateLimit() : quotaExceeded(host);
    }
    return answer(new URL(url), init);
  }) as unknown as typeof fetch & { mock: { calls: unknown[][] } };
  /** Every distinct read was sent exactly twice (the 429, then the answer); every change once. */
  const counts = () => {
    const byKey = new Map<string, number>();
    for (const { method, url } of sent) byKey.set(`${method} ${url}`, (byKey.get(`${method} ${url}`) ?? 0) + 1);
    return byKey;
  };
  return { fetchImpl, sent, counts };
}

function expectEveryReadRetried(counts: Map<string, number>) {
  expect(counts.size).toBeGreaterThan(0);
  for (const [key, count] of counts) {
    const [method, url] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)];
    expect(count, key).toBe(isGoogleRead(method, url) ? 2 : 1);
  }
}

const sleep = vi.fn(async (_ms: number) => {});
afterEach(() => { sleep.mockClear(); vi.unstubAllGlobals(); });

describe('every Google read is tried again after 429', () => {
  it('the token provider (requestJson): GET, getIamPolicy, testIamPermissions, log search; a change is sent once', async () => {
    const { fetchImpl, counts } = throttledOnce(() => Response.json({ ok: true }));
    const provider = new GcpUserTokenProvider({ fetchImpl, accessToken: 'token', readRetry: { sleep } });
    const crm = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`;
    await provider.requestJson(PROJECT, `https://run.googleapis.com/v2/projects/${PROJECT}/locations/us-central1/services`);
    await provider.requestJson(PROJECT, `${crm}:getIamPolicy`, { method: 'POST', body: '{}' });
    await provider.requestJson(PROJECT, `${crm}:testIamPermissions`, { method: 'POST', body: '{"permissions":["run.services.get"]}' });
    await provider.requestJson(PROJECT, 'https://logging.googleapis.com/v2/entries:list', { method: 'POST', body: '{}' });
    await provider.requestJson(PROJECT, `https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/db:getIamPolicy`, { method: 'POST' });
    await expect(provider.requestJson(PROJECT, `${crm}:setIamPolicy`, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(GcpApiError);
    expectEveryReadRetried(counts());
    expect(sleep).toHaveBeenCalledTimes(5);
  });

  it('IAM: the project policy, API states, service accounts; a policy change without an etag is sent once', async () => {
    const { fetchImpl, counts } = throttledOnce(url => {
      if (url.pathname.endsWith(':getIamPolicy')) return Response.json({ version: 3, etag: 'BwX', bindings: [] });
      if (url.pathname.endsWith('/services:batchGet')) return Response.json({ services: [{ name: `projects/${NUMBER}/services/run.googleapis.com`, state: 'ENABLED' }] });
      if (url.pathname.endsWith('/serviceAccounts')) return Response.json({ accounts: [{ email: `a@${PROJECT}.iam.gserviceaccount.com` }] });
      if (url.pathname.includes('/serviceAccounts/')) return Response.json({ email: `a@${PROJECT}.iam.gserviceaccount.com` });
      return Response.json({ projectId: PROJECT, projectNumber: NUMBER });
    });
    const iam = new GcpIamAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    expect((await iam.getProjectPolicy(PROJECT)).etag).toBe('BwX');
    expect(await iam.readApiStates(PROJECT, ['run.googleapis.com'])).toEqual({ 'run.googleapis.com': 'enabled' });
    expect(await iam.listServiceAccounts(PROJECT)).toHaveLength(1);
    expect((await iam.getServiceAccount(PROJECT, `a@${PROJECT}.iam.gserviceaccount.com`)).email).toContain('a@');
    await expect(iam.setProjectPolicy(PROJECT, { version: 3, etag: '', bindings: [] })).rejects.toMatchObject({ status: 429 });
    expectEveryReadRetried(counts());
  });

  it('Cloud Storage buckets: bucket, project and object versions', async () => {
    const { fetchImpl, counts } = throttledOnce(url => {
      if (url.hostname === 'cloudresourcemanager.googleapis.com') return Response.json({ projectNumber: NUMBER });
      if (url.pathname.endsWith('/o')) return Response.json({ items: [] });
      return Response.json({ name: 'logs', projectNumber: NUMBER, metageneration: '1', timeCreated: '2026-01-01T00:00:00Z', location: 'US' });
    });
    const buckets = new GcpBucketsAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    expect((await buckets.readBucket({ projectId: PROJECT, bucketName: 'logs' })).identity.bucketName).toBe('logs');
    await buckets.listObjectVersions({ projectId: PROJECT, bucketName: 'logs' }, { maxResults: 10 });
    expectEveryReadRetried(counts());
  });

  it('billing: billing info, the project and its budgets', async () => {
    const { fetchImpl, counts } = throttledOnce(url => {
      if (url.pathname.endsWith('/billingInfo')) return Response.json({ billingEnabled: true, billingAccountName: 'billingAccounts/AA-BB' });
      if (url.hostname === 'cloudresourcemanager.googleapis.com') return Response.json({ projectNumber: NUMBER });
      return Response.json({ budgets: [] });
    });
    const billing = new GcpBillingAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    expect((await billing.readBillingInfo({ projectId: PROJECT })).billingEnabled).toBe(true);
    expect(await billing.listBudgets({ projectId: PROJECT }, 'billingAccounts/AA-BB')).toEqual([]);
    expectEveryReadRetried(counts());
  });

  it('a BigQuery cost query (deduplicated by its requestId) is tried again after the 403 rate limit BigQuery answers', async () => {
    let first = true;
    const fetchImpl = vi.fn(async () => {
      if (first) {
        first = false;
        return Response.json({ error: { code: 403, message: 'Exceeded rate limits: too many api requests per user per method for this user_method.',
          errors: [{ message: 'Exceeded rate limits', domain: 'usageLimits', reason: 'rateLimitExceeded' }], status: 'PERMISSION_DENIED' } }, { status: 403 });
      }
      return Response.json({ jobComplete: true, jobReference: { jobId: 'job-1' }, rows: [] });
    }) as unknown as typeof fetch;
    const billing = new GcpBillingAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    await billing.readCosts({ projectId: PROJECT }, { billingProjectId: PROJECT, datasetId: 'export_data', tableName: 'export_table' }, '202601');
    const bodies = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.map(([, init]) => JSON.parse(String(init.body)).requestId);
    // The refused query is sent again with the same requestId (so BigQuery runs it once); then the next query.
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(new Set(bodies).size).toBe(bodies.length - 1);
  });

  it('Cloud Run Jobs: the Job, its executions and its log entries', async () => {
    const job = { projectId: PROJECT, region: 'us-central1', jobName: 'cleanup' };
    const path = `projects/${PROJECT}/locations/us-central1/jobs/cleanup`;
    const { fetchImpl, counts } = throttledOnce(url => {
      if (url.hostname === 'logging.googleapis.com') return Response.json({ entries: [] });
      if (url.pathname.endsWith('/executions/cleanup-one')) return Response.json({ name: `${path}/executions/cleanup-one`, job: path });
      if (url.pathname.endsWith('/executions')) return Response.json({ executions: [] });
      return Response.json({ name: path, uid: 'uid', template: { template: { containers: [] } } });
    });
    const jobs = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl, readRetry: { sleep } });
    await jobs.readJob(job);
    await jobs.listExecutions(job, { pageSize: 10 } as Parameters<GcpJobsAdapter['listExecutions']>[1]);
    await jobs.readExecutionLogs(job, 'cleanup-one', { startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-02T00:00:00Z', severity: 'all', limit: 10 } as Parameters<GcpJobsAdapter['readExecutionLogs']>[2]);
    expectEveryReadRetried(counts());
  });

  it('Cloud Run domain mappings', async () => {
    const { fetchImpl, counts } = throttledOnce(() => Response.json({ items: [] }));
    const domains = new GcpServiceDomainsAdapter({ fetchImpl, getAccessToken: async () => 'token', readRetry: { sleep } });
    await domains.list({ organizationId: 'org', projectId: PROJECT, region: 'us-central1', serviceName: 'api' });
    expectEveryReadRetried(counts());
  });

  it('Service Usage: the project and its enabled APIs', async () => {
    const { fetchImpl, counts } = throttledOnce(url => url.hostname === 'cloudresourcemanager.googleapis.com'
      ? Response.json({ projectNumber: NUMBER })
      : Response.json({ services: [{ name: `projects/${NUMBER}/services/run.googleapis.com`, state: 'ENABLED' }] }));
    const usage = new GcpServiceUsageAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    expect(await usage.listEnabledServices(PROJECT)).toMatchObject({ complete: true, services: [{ serviceName: 'run.googleapis.com' }] });
    expectEveryReadRetried(counts());
  });

  it('Cloud SQL Admin during a database deletion: a read is tried again, a delete is sent once', async () => {
    const { fetchImpl, counts } = throttledOnce(() => Response.json({ name: 'main', state: 'RUNNABLE' }));
    const http = fetchCloudSqlHttp('token', fetchImpl, { sleep });
    const base = `https://sqladmin.googleapis.com/v1/projects/${PROJECT}/instances/main`;
    expect(await http.json<{ name: string }>(base)).toMatchObject({ name: 'main' });
    await expect(http.json(base, { method: 'DELETE' })).rejects.toMatchObject({ status: 429 });
    expectEveryReadRetried(counts());
  });

  it('the runner: which APIs are on, an outside database, and the Service traffic before an apply', async () => {
    const { fetchImpl, counts } = throttledOnce(url => {
      if (url.hostname === 'serviceusage.googleapis.com') return Response.json({ services: [{ name: `projects/${PROJECT}/services/run.googleapis.com`, state: 'ENABLED' }] });
      if (url.hostname === 'sqladmin.googleapis.com') return Response.json({ connectionName: `${PROJECT}:us-central1:main`, region: 'us-central1', databaseVersion: 'POSTGRES_16' });
      return Response.json({ name: `projects/${PROJECT}/locations/us-central1/services/api`, traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }] });
    });
    expect(await readMissingGcpApis(PROJECT, ['run.googleapis.com'], 'token', { fetchImpl })).toEqual([]);
    vi.stubGlobal('fetch', fetchImpl);
    expect((await inspectExternalDatabase({ projectId: PROJECT, instanceName: 'main' } as Parameters<typeof inspectExternalDatabase>[0], 'token')).region).toBe('us-central1');
    const plan = { resource_changes: [{
      address: 'google_cloud_run_v2_service.api', type: 'google_cloud_run_v2_service', name: 'api', mode: 'managed',
      change: { actions: ['update'], before: { name: 'api', template: [{ revision: '' }], traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }] },
        after: { name: 'api', template: [{ revision: 'x' }], traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }] } },
    }] } as unknown as Parameters<typeof checkStructuralServiceTraffic>[0];
    await checkStructuralServiceTraffic(plan, PROJECT, 'us-central1', 'token', fetchImpl);
    const port = cloudRunRolloutPort(fetchImpl);
    expect(await port.readService(PROJECT, 'us-central1', 'other', 'token')).toMatchObject({ name: expect.stringContaining('/services/api') });
    expectEveryReadRetried(counts());
  });

  it('the read of a Cloud Run service to add it to an Environment', async () => {
    const service = `projects/${PROJECT}/locations/us-central1/services/web`;
    const { fetchImpl, counts } = throttledOnce(() => Response.json({ name: service, uid: 'uid', etag: 'etag', template: { containers: [{ image: 'example/image' }] } }));
    vi.stubGlobal('fetch', fetchImpl);
    expect((await readCloudRunService({ projectId: PROJECT, region: 'us-central1', nativeName: 'web' }))).toBeTruthy();
    expectEveryReadRetried(counts());
  });

  it("Soldeck's records bucket: existence check and listing (reads); an upload is retried by its own guarded loop", async () => {
    const { fetchImpl, counts } = throttledOnce(url => url.pathname.endsWith('/o')
      ? Response.json({ items: [{ name: 'scope/a.json' }] }) : Response.json({ generation: '7' }));
    const store = new GcsStructuralArtifactStore('records', async () => 'token', fetchImpl, { sleep, now: () => 0 });
    expect(await store.exists('scope/a.json')).toEqual({ kind: 'ok', value: true });
    expect(await store.list('scope/')).toEqual({ kind: 'ok', value: ['scope/a.json'] });
    expectEveryReadRetried(counts());
  });
});

describe('a read that still fails', () => {
  it('stops with a message that names what could not be read and what to do', async () => {
    const fetchImpl = vi.fn(async () => quotaExceeded('cloudresourcemanager.googleapis.com')) as unknown as typeof fetch;
    const provider = new GcpUserTokenProvider({ fetchImpl, accessToken: 'token', readRetry: { sleep } });
    const error = await provider.requestJson(PROJECT, `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:getIamPolicy`, { method: 'POST' })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(GcpReadUnavailableError);
    expect((error as Error).message).toBe(`Soldeck could not read the IAM policy of projects/${PROJECT} (Resource Manager): `
      + 'Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota), also after trying again for a while. '
      + 'Soldeck stopped here instead of going on without it. Wait a minute, then try again.');
    expect(fetchImpl).toHaveBeenCalledTimes(TRANSIENT_READ_DELAYS_MS.length + 1);
  });

  it('in the IAM, bucket and Cloud Run adapters too', async () => {
    const throttled = vi.fn(async () => quotaExceeded('iam.googleapis.com')) as unknown as typeof fetch;
    await expect(new GcpIamAdapter({ getAccessToken: async () => 'token' }, throttled, { sleep }).listServiceAccounts(PROJECT))
      .rejects.toMatchObject({ status: 429, message: expect.stringMatching(/^Soldeck could not read projects\/example-project\/serviceAccounts \(IAM\): .*Wait a minute/) });
    const storage = vi.fn(async () => storageRateLimit()) as unknown as typeof fetch;
    await expect(new GcpBucketsAdapter({ getAccessToken: async () => 'token' }, storage, { sleep }).readBucket({ projectId: PROJECT, bucketName: 'logs' }))
      .rejects.toMatchObject({ code: 'provider_unavailable', message: expect.stringMatching(/^Soldeck could not read bucket logs \(Cloud Storage\)/) });
    const run = vi.fn(async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
    await expect(cloudRunRolloutPort(run).readService(PROJECT, 'us-central1', 'api', 'token'))
      .rejects.toThrow(/^Soldeck could not read projects\/example-project\/locations\/us-central1\/services\/api \(Cloud Run\): Google Cloud was briefly unavailable \(HTTP 503\)/);
  });

  it('a 403 that is a rate limit is not answered as a refusal of the account', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ error: { code: 403, message: 'Rate Limit Exceeded',
      errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded' }] } }, { status: 403 })) as unknown as typeof fetch;
    const provider = new GcpUserTokenProvider({ fetchImpl, accessToken: 'token', readRetry: { sleep } });
    await expect(provider.requestJson(PROJECT, 'https://storage.googleapis.com/storage/v1/b/logs')).rejects.toMatchObject({ status: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(TRANSIENT_READ_DELAYS_MS.length + 1);
  });

  it('a refusal or a missing resource is answered at once', async () => {
    const denied = vi.fn(async () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', message: "Permission 'run.services.get' denied" } }, { status: 403 })) as unknown as typeof fetch;
    const provider = new GcpUserTokenProvider({ fetchImpl: denied, accessToken: 'token', readRetry: { sleep } });
    await expect(provider.requestJson(PROJECT, `https://run.googleapis.com/v2/projects/${PROJECT}/locations/us-central1/services/api`)).rejects.toMatchObject({ status: 403 });
    expect(denied).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('the shared retry', () => {
  it('honours Retry-After, and all waits of one read stay within the bound', async () => {
    const waits: number[] = [];
    const send = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
    const response = await readWithRetry(send, { sleep: async ms => { waits.push(ms); } });
    expect(response.status).toBe(429);
    expect(waits).toEqual([30_000, MAX_TRANSIENT_READ_WAIT_MS - 30_000]);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(MAX_TRANSIENT_READ_WAIT_MS);
  });

  it('stops at once when the caller cancels, and returns the last answer when the caller’s deadline passes', async () => {
    const cancel = new AbortController();
    const send = vi.fn(async () => new Response(null, { status: 503 }));
    await expect(readWithRetry(send, { signal: cancel.signal, sleep: async () => { cancel.abort(new DOMException('cancelled', 'AbortError')); } }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(send).toHaveBeenCalledTimes(1);

    const deadline = new AbortController();
    const late = vi.fn(async () => new Response(null, { status: 429 }));
    const response = await readWithRetry(late, { signal: deadline.signal, sleep: async () => { deadline.abort(new DOMException('deadline', 'TimeoutError')); } });
    expect(response.status).toBe(429);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('knows which requests only read', () => {
    expect(isGoogleRead(undefined, 'https://run.googleapis.com/v2/projects/p/locations/r/services/s')).toBe(true);
    expect(isGoogleRead('POST', 'https://cloudresourcemanager.googleapis.com/v1/projects/p:getIamPolicy')).toBe(true);
    expect(isGoogleRead('POST', 'https://cloudresourcemanager.googleapis.com/v1/projects/p:getEffectiveOrgPolicy')).toBe(true);
    expect(isGoogleRead('POST', 'https://cloudresourcemanager.googleapis.com/v3/organizations/1:testIamPermissions')).toBe(true);
    expect(isGoogleRead('POST', 'https://logging.googleapis.com/v2/entries:list')).toBe(true);
    expect(isGoogleRead('POST', 'https://cloudresourcemanager.googleapis.com/v1/projects/p:setIamPolicy')).toBe(false);
    expect(isGoogleRead('POST', 'https://run.googleapis.com/v2/projects/p/locations/r/jobs/j:run')).toBe(false);
    expect(isGoogleRead('PATCH', 'https://run.googleapis.com/v2/projects/p/locations/r/services/s')).toBe(false);
    expect(isGoogleRead('DELETE', 'https://storage.googleapis.com/storage/v1/b/b')).toBe(false);
  });

  it('names what a read asks for in plain words', () => {
    expect(describeGoogleRead('https://cloudresourcemanager.googleapis.com/v1/projects/p:getIamPolicy')).toBe('the IAM policy of projects/p (Resource Manager)');
    expect(describeGoogleRead('https://secretmanager.googleapis.com/v1/projects/p/secrets/db:getIamPolicy')).toBe('the IAM policy of projects/p/secrets/db (Secret Manager)');
    expect(describeGoogleRead('https://storage.googleapis.com/storage/v1/b/logs?fields=x')).toBe('bucket logs (Cloud Storage)');
    expect(describeGoogleRead('https://iam.googleapis.com/v1/projects/p/serviceAccounts/a@p.iam.gserviceaccount.com:getIamPolicy'))
      .toBe('the IAM policy of projects/p/serviceAccounts/a@p.iam.gserviceaccount.com (IAM)');
    expect(describeGoogleRead('https://logging.googleapis.com/v2/entries:list')).toBe('the log entries (Cloud Logging)');
  });
});

describe('database administration reads that stay busy', () => {
  const GENERIC = 'Database administration provider request failed.';
  const target = {
    organizationId: '00000000-0000-4000-8000-000000000000', id: '11111111-1111-4111-8111-111111111111',
    projectId: PROJECT, region: 'europe-west1', name: 'main-db', environmentName: 'dev', protectionTier: 'standard',
  } as DatabaseTarget;
  /** Cloud SQL Admin answering every request with its per-minute quota 429. */
  function alwaysBusy() {
    return vi.fn(async () => quotaExceeded('sqladmin.googleapis.com')) as unknown as typeof fetch & { mock: { calls: unknown[][] } };
  }

  it('an operation read says what could not be read, not that the provider request failed', async () => {
    const fetchImpl = alwaysBusy();
    const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime' });
    const error = await adapter.getCloudSqlOperation({ projectId: PROJECT, operationName: 'op-1' }).catch(e => e);
    expect(error).toBeInstanceOf(DatabaseAdminProviderError);
    // Not definitive: the state machine keeps polling, as before.
    expect(error).toMatchObject({ definitive: false, unavailableRead: true });
    expect(error.message).not.toBe(GENERIC);
    expect(error.message).toMatch(/^Soldeck could not read .*\(Cloud SQL\): Google Cloud is limiting requests from your account right now \(HTTP 429/);
    expect(error.message).toContain('Wait a minute, then try again.');
    expect(fetchImpl.mock.calls).toHaveLength(TRANSIENT_READ_DELAYS_MS.length + 1);
  });

  it('the database page answers 503 with that message', async () => {
    const adapter = new GcpDatabaseAdminAdapter({ fetchImpl: alwaysBusy(), accessToken: 'runtime' });
    const service = { details: () => adapter.details(target) } as unknown as DatabaseAdministrationService;
    const response = await databaseAdminHandler(target.id, 'details', new Request(`http://127.0.0.1:3000/api/databases/${target.id}`), async () => service);
    expect(response.status).toBe(503);
    const body = await response.json() as { error: string };
    expect(body.error).toMatch(/^Soldeck could not read .*\(Cloud SQL\)/);
    expect(body.error).not.toContain('Database administration request failed.');
  });

  it('a change that failed on a busy read says which read and to try again; other failures are not shown as completed', () => {
    const busyRead = 'Soldeck could not read projects/example-project/secrets/db-password (Secret Manager): Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota), also after trying again for a while. Soldeck stopped here instead of going on without it. Wait a minute, then try again.';
    const failed: AdminMutationRecord = {
      id: 'm-1', databaseId: target.id, kind: 'rotate_password', name: 'app_user', status: 'failed', stage: 'complete',
      secretRollout: 'not_applicable', recoveryCode: ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY, busyRead,
    };
    const display = describeAdminMutation(failed);
    expect(display).toMatchObject({ failedOnBusyRead: true, needsRecovery: false });
    expect(display.failureNote).toBe(`${busyRead} Cloud SQL was not changed.`);
    expect(classifyAdminMutationResult({ name: 'app_user', secretRollout: 'not_applicable', mutation: failed }))
      .toMatchObject({ tone: 'warning', title: 'Rotate password app_user failed', description: display.failureNote });

    const other = { ...failed, recoveryCode: undefined, busyRead: undefined };
    expect(describeAdminMutation(other)).toMatchObject({ failedOnBusyRead: false,
      failureNote: 'Cloud SQL database administration failed. Check Cloud SQL operation history.' });
    expect(classifyAdminMutationResult({ name: 'app_user', secretRollout: 'not_applicable', mutation: other }))
      .toMatchObject({ tone: 'warning', title: expect.stringContaining('failed') });
  });
});

describe('an IAM policy write or Cloud Run traffic change that carries its etag', () => {
  const crm = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`;
  const runService = `https://run.googleapis.com/v2/projects/${PROJECT}/locations/us-central1/services/api`;
  const bucketIam = 'https://storage.googleapis.com/storage/v1/b/state-bucket/iam';
  /** Resource Manager's answer when another change landed first (setIamPolicy with a stale etag). */
  const concurrentChange = () => Response.json({ error: {
    code: 409, message: 'There were concurrent policy changes. Please retry the whole read-modify-write with exponential backoff.', status: 'ABORTED',
  } }, { status: 409 });
  /** Cloud Storage's answer to a bucket IAM PUT whose etag no longer matches. */
  const preconditionFailed = () => Response.json({ error: {
    code: 412, message: 'Precondition Failed',
    errors: [{ message: 'Precondition Failed', domain: 'global', reason: 'conditionNotMet', locationType: 'header', location: 'If-Match' }],
  } }, { status: 412 });
  /** Google's answer when a server is briefly unavailable. */
  const unavailable = () => Response.json({ error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }, { status: 503 });
  /** Google's 502: the write may have landed, so it is not sent again. */
  const badGateway = () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } });

  /** A fake that answers each request with the next of `answers`, recording what was sent. */
  function scripted(...answers: (() => Response | Promise<Response>)[]) {
    const sent: { method: string; url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      sent.push({ method: (init.method ?? 'GET').toUpperCase(), url: String(input), body: init.body });
      const next = answers.shift();
      if (!next) throw new Error('unexpected request');
      return next();
    }) as unknown as typeof fetch;
    return { fetchImpl, sent };
  }

  it('the project policy (IAM page) is sent again after 429, with the same etag, and applied once', async () => {
    const { fetchImpl, sent } = scripted(
      () => quotaExceeded('cloudresourcemanager.googleapis.com'),
      () => Response.json({ version: 3, etag: 'BwY', bindings: [] }),
    );
    const iam = new GcpIamAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    await expect(iam.setProjectPolicy(PROJECT, { version: 3, etag: 'BwX', bindings: [] })).resolves.toMatchObject({ etag: 'BwY' });
    expect(sent.map(request => request.method)).toEqual(['POST', 'POST']);
    expect(sent.map(request => JSON.parse(String(request.body)).policy.etag)).toEqual(['BwX', 'BwX']);
  });

  it('a 409 after the retry reads the policy back once and, as someone else changed it, stops with the existing "changed" answer', async () => {
    const { fetchImpl, sent } = scripted(
      () => quotaExceeded('cloudresourcemanager.googleapis.com'),
      concurrentChange,
      () => Response.json({ version: 3, etag: 'BwZ', bindings: [{ role: 'roles/viewer', members: ['user:c@example.com'] }] }),
    );
    const iam = new GcpIamAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    await expect(iam.setProjectPolicy(PROJECT, { version: 3, etag: 'BwX', bindings: [] }))
      .rejects.toMatchObject({ code: 'etag_conflict', status: 409 });
    expect(sent.map(request => request.url.slice(request.url.lastIndexOf(':') + 1))).toEqual(['setIamPolicy', 'setIamPolicy', 'getIamPolicy']);
  });

  it('through the token provider: setIamPolicy after 503, a bucket IAM PUT after 429 that then meets 412 is not sent a third time', async () => {
    const first = scripted(unavailable, () => Response.json({ version: 1, etag: 'BwZ', bindings: [] }));
    const provider = new GcpUserTokenProvider({ fetchImpl: first.fetchImpl, accessToken: 'token', readRetry: { sleep } });
    await expect(provider.requestJson(PROJECT, `${crm}:setIamPolicy`, { method: 'POST', body: JSON.stringify({ policy: { etag: 'BwX', bindings: [] } }) }))
      .resolves.toMatchObject({ etag: 'BwZ' });
    expect(first.sent).toHaveLength(2);

    const second = scripted(() => quotaExceeded('storage.googleapis.com'), preconditionFailed,
      () => Response.json({ kind: 'storage#policy', etag: 'CAI=', bindings: [{ role: 'roles/storage.objectViewer', members: ['user:c@example.com'] }] }));
    const storage = new GcpUserTokenProvider({ fetchImpl: second.fetchImpl, accessToken: 'token', readRetry: { sleep } });
    await expect(storage.requestJson(PROJECT, bucketIam, { method: 'PUT', body: JSON.stringify({ etag: 'CAE=', bindings: [] }) }))
      .rejects.toMatchObject({ name: 'GcpApiError', status: 412 });
    expect(second.sent.map(request => request.method)).toEqual(['PUT', 'PUT', 'GET']);
  });

  it('a Cloud Run traffic change is sent again after 429; the callers still read the service after a 409', async () => {
    const operation = { name: `projects/${PROJECT}/locations/us-central1/operations/op-1`, done: true, response: {} };
    const { fetchImpl, sent } = scripted(() => quotaExceeded('run.googleapis.com'), () => Response.json(operation));
    const port = cloudRunRolloutPort(fetchImpl, 0, async () => {});
    await port.setTraffic(PROJECT, 'us-central1', 'api', 'etag-1', [{ type: 'revision', revision: 'api-00002', percent: 100 }], 'token');
    expect(sent.map(request => request.method)).toEqual(['PATCH', 'PATCH']);
    expect(sent.map(request => JSON.parse(String(request.body)).etag)).toEqual(['etag-1', 'etag-1']);

    const conflict = scripted(() => quotaExceeded('run.googleapis.com'), concurrentChange,
      () => Response.json({ name: 'api', etag: 'etag-3', traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'api-00001', percent: 100 }] }));
    await expect(cloudRunRolloutPort(conflict.fetchImpl, 0, async () => {})
      .setTraffic(PROJECT, 'us-central1', 'api', 'etag-1', [{ type: 'revision', revision: 'api-00002', percent: 100 }], 'token'))
      .rejects.toThrow('HTTP 409');
    expect(conflict.sent.map(request => request.method)).toEqual(['PATCH', 'PATCH', 'GET']);
  });

  it('is not sent again after an answer that leaves it unknown (502, a timeout, a lost connection)', async () => {
    const policy = JSON.stringify({ policy: { etag: 'BwX', bindings: [] } });
    const gateway = scripted(badGateway);
    await expect(new GcpUserTokenProvider({ fetchImpl: gateway.fetchImpl, accessToken: 'token', readRetry: { sleep } })
      .requestJson(PROJECT, `${crm}:setIamPolicy`, { method: 'POST', body: policy })).rejects.toMatchObject({ status: 502 });
    expect(gateway.sent).toHaveLength(1);

    const lost = scripted(() => { throw new TypeError('fetch failed', { cause: new Error('socket hang up') }); });
    await expect(new GcpUserTokenProvider({ fetchImpl: lost.fetchImpl, accessToken: 'token', readRetry: { sleep } })
      .requestJson(PROJECT, `${crm}:setIamPolicy`, { method: 'POST', body: policy })).rejects.toBeInstanceOf(GcpApiError);
    expect(lost.sent).toHaveLength(1);
  });

  it('without an etag in the body it is sent once', async () => {
    const { fetchImpl, sent } = scripted(() => quotaExceeded('run.googleapis.com'));
    await expect(cloudRunRolloutPort(fetchImpl, 0, async () => {})
      .setTraffic(PROJECT, 'us-central1', 'api', '', [{ type: 'revision', revision: 'api-00002', percent: 100 }], 'token')).rejects.toThrow('HTTP 429');
    expect(sent).toHaveLength(1);
  });

  it('knows which writes are guarded by an etag', () => {
    const policy = (etag?: string) => JSON.stringify({ policy: { bindings: [], ...(etag === undefined ? {} : { etag }) } });
    expect(isEtagGuardedWrite('POST', `${crm}:setIamPolicy`, policy('BwX'))).toBe(true);
    expect(isEtagGuardedWrite('POST', `https://artifactregistry.googleapis.com/v1/projects/${PROJECT}/locations/us/repositories/r:setIamPolicy`, policy('BwX'))).toBe(true);
    expect(isEtagGuardedWrite('POST', `${crm}:setIamPolicy`, policy())).toBe(false);
    expect(isEtagGuardedWrite('POST', `${crm}:setIamPolicy`, policy(' '))).toBe(false);
    expect(isEtagGuardedWrite('POST', `${crm}:setIamPolicy`, 'not json')).toBe(false);
    expect(isEtagGuardedWrite('PUT', bucketIam, JSON.stringify({ etag: 'CAE=', bindings: [] }))).toBe(true);
    expect(isEtagGuardedWrite('PUT', bucketIam, JSON.stringify({ bindings: [] }))).toBe(false);
    expect(isEtagGuardedWrite('PATCH', `${runService}?updateMask=traffic`, JSON.stringify({ etag: 'e', traffic: [] }))).toBe(true);
    // A template change is not a traffic change, even with an etag.
    expect(isEtagGuardedWrite('PATCH', `${runService}?updateMask=template`, JSON.stringify({ etag: 'e', template: {} }))).toBe(false);
    expect(isEtagGuardedWrite('DELETE', runService, JSON.stringify({ etag: 'e', traffic: [] }))).toBe(false);
    // A revision delete cannot be done twice; Cloud Run ignores an etag there, so none is needed.
    expect(isEtagGuardedWrite('DELETE', `${runService}/revisions/web-00001-abc`, undefined)).toBe(true);
    expect(isEtagGuardedWrite('POST', `${runService}:run`, JSON.stringify({ etag: 'e' }))).toBe(false);
  });
});

describe('a resent revision delete', () => {
  it('is not read back after 409: the 409 goes to the caller, which reads the revision itself', async () => {
    const url = `https://run.googleapis.com/v2/projects/${PROJECT}/locations/us-central1/services/api/revisions/api-00001-abc`;
    const answers = [503, 409];
    const send = vi.fn(async () => Response.json({ error: { code: answers[0] } }, { status: answers.shift()! }));
    const readBack = vi.fn(async () => ({}));
    const response = await sendEtagGuardedWrite(send, readBack, 'DELETE', url, undefined, { sleep: async () => {} });
    expect(response.status).toBe(409);
    expect(send).toHaveBeenCalledTimes(2);
    expect(readBack).not.toHaveBeenCalled();
  });
});

describe('a resent etag-guarded write that meets 409/412 is read back (review #8)', () => {
  const service = `https://run.googleapis.com/v2/projects/${PROJECT}/locations/europe-west1/services/web`;
  const crmPolicy = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`;
  /** Cloud Run v2 services.patch that commits the change and still answers 503, then 409 ABORTED to the stale etag. */
  function cloudRunLosingAnswer(readBack: 'works' | 'busy' = 'works') {
    let etag = 'e1';
    let traffic: unknown = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'web-old', percent: 100 }];
    const sent: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      sent.push(method);
      if (method === 'GET') {
        return readBack === 'busy' ? quotaExceeded('run.googleapis.com')
          : Response.json({ name: `projects/${PROJECT}/locations/europe-west1/services/web`, etag, traffic });
      }
      const body = JSON.parse(String(init.body)) as { etag: string; traffic: unknown };
      if (body.etag !== etag) {
        return Response.json({ error: { code: 409, message: 'Conflict for resource web: version 2 does not match', status: 'ABORTED' } }, { status: 409 });
      }
      traffic = body.traffic;
      etag = 'e2';
      return Response.json({ error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }, { status: 503 });
    }) as unknown as typeof fetch;
    return { fetchImpl, sent, live: () => traffic };
  }
  const promoted = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'web-new', percent: 100 }];

  it('a Cloud Run traffic change that landed behind a 503 is a success, not a rejection (token provider)', async () => {
    const google = cloudRunLosingAnswer();
    const provider = new GcpUserTokenProvider({ fetchImpl: google.fetchImpl, accessToken: 'token', readRetry: { sleep } });
    const answer = await provider.requestJson<{ done?: boolean; response?: { traffic?: unknown } }>(PROJECT, `${service}?updateMask=traffic`,
      { method: 'PATCH', body: JSON.stringify({ etag: 'e1', traffic: promoted }) });
    expect(answer).toMatchObject({ done: true, response: { traffic: promoted } });
    expect(google.sent).toEqual(['PATCH', 'PATCH', 'GET']);
    expect(google.live()).toEqual(promoted);
  });

  it('the same through googleFetch (structural traffic step), with Cloud Run omitting zero values in its answer', async () => {
    const google = cloudRunLosingAnswer();
    await cloudRunRolloutPort(google.fetchImpl, 0, async () => {})
      .setTraffic(PROJECT, 'europe-west1', 'web', 'e1', [{ type: 'revision', revision: 'web-new', percent: 100 }], 'token');
    expect(google.sent).toEqual(['PATCH', 'PATCH', 'GET']);
  });

  it('when the read-back cannot be made, the outcome is unknown (503), not a rejection', async () => {
    const google = cloudRunLosingAnswer('busy');
    const provider = new GcpUserTokenProvider({ fetchImpl: google.fetchImpl, accessToken: 'token', readRetry: { sleep } });
    const error = await provider.requestJson(PROJECT, `${service}?updateMask=traffic`,
      { method: 'PATCH', body: JSON.stringify({ etag: 'e1', traffic: promoted }) }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ name: 'GcpApiError', status: 503 });
  });

  it('an IAM policy write that landed behind a 503 is a success when the policy read back is the one sent', async () => {
    const intended = [{ role: 'roles/run.invoker', members: ['user:b@example.com', 'user:a@example.com'] }];
    let policy = { version: 3, etag: 'BwX', bindings: [] as unknown[] };
    const sent: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      sent.push(url.slice(url.lastIndexOf(':') + 1));
      if (url.endsWith(':getIamPolicy')) return Response.json(policy);
      const body = JSON.parse(String(init.body)) as { policy: { etag: string; bindings: unknown[] } };
      if (body.policy.etag !== policy.etag) {
        return Response.json({ error: { code: 409, message: 'There were concurrent policy changes. Please retry the whole read-modify-write with exponential backoff.', status: 'ABORTED' } }, { status: 409 });
      }
      // Google keeps members in its own order.
      policy = { version: 3, etag: 'BwY', bindings: [{ role: 'roles/run.invoker', members: ['user:a@example.com', 'user:b@example.com'] }] };
      return Response.json({ error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }, { status: 503 });
    }) as unknown as typeof fetch;
    const iam = new GcpIamAdapter({ getAccessToken: async () => 'token' }, fetchImpl, { sleep });
    await expect(iam.setProjectPolicy(PROJECT, { version: 3, etag: 'BwX', bindings: intended as never })).resolves.toMatchObject({ etag: 'BwY' });
    expect(sent).toEqual(['setIamPolicy', 'setIamPolicy', 'getIamPolicy']);
  });

  it('when someone else changed the policy, the 409 stands ("changed"), after reading it back', async () => {
    const sent: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      sent.push(url.slice(url.lastIndexOf(':') + 1));
      if (url.endsWith(':getIamPolicy')) return Response.json({ version: 3, etag: 'BwZ', bindings: [{ role: 'roles/viewer', members: ['user:c@example.com'] }] });
      return sent.length === 1
        ? Response.json({ error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }, { status: 503 })
        : Response.json({ error: { code: 409, message: 'There were concurrent policy changes. Please retry the whole read-modify-write with exponential backoff.', status: 'ABORTED' } }, { status: 409 });
    }) as unknown as typeof fetch;
    const provider = new GcpUserTokenProvider({ fetchImpl, accessToken: 'token', readRetry: { sleep } });
    await expect(provider.requestJson(PROJECT, `${crmPolicy}:setIamPolicy`, {
      method: 'POST', body: JSON.stringify({ policy: { etag: 'BwX', bindings: [{ role: 'roles/run.invoker', members: ['user:a@example.com'] }] } }),
    })).rejects.toMatchObject({ status: 409 });
    expect(sent).toEqual(['setIamPolicy', 'setIamPolicy', 'getIamPolicy']);
  });
});

describe('one time budget per read (review #16)', () => {
  /** A clock that only moves when the code waits or a try takes time. */
  function clock() {
    let time = 1_000_000;
    return { now: () => time, sleep: async (ms: number) => { time += ms; }, pass: (ms: number) => { time += ms; } };
  }

  it('every try and wait of one read fits in MAX_GOOGLE_READ_MS, each try cut to what is left', async () => {
    const time = clock();
    const start = time.now();
    const tries: number[] = [];
    // Every try hangs until its timeout, then Google answers 503 with Retry-After: 30.
    const send = vi.fn(async (tryMs: number) => {
      tries.push(tryMs);
      time.pass(Math.min(tryMs, 15_000));
      return new Response(null, { status: 503, headers: { 'Retry-After': '30' } });
    });
    const response = await readWithRetry(send, { now: time.now, sleep: time.sleep });
    expect(response.status).toBe(503);
    expect(time.now() - start).toBeLessThanOrEqual(MAX_GOOGLE_READ_MS);
    expect(tries[0]).toBe(MAX_GOOGLE_READ_MS);
    for (const [index, tryMs] of tries.entries()) expect(tryMs, `try ${index}`).toBeGreaterThanOrEqual(1_000);
  });

  it('requestJson shares one budget across the re-send after a sign-in refresh', async () => {
    const time = clock();
    const start = time.now();
    let first = true;
    const fetchImpl = vi.fn(async () => {
      if (first) {
        first = false;
        time.pass(30_000);
        return new Response(JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }), { status: 401 });
      }
      return new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded.', status: 'RESOURCE_EXHAUSTED' } }), { status: 429, headers: { 'Retry-After': '30' } });
    }) as unknown as typeof fetch;
    const credentials = { getAccessToken: async () => 'token', invalidate: () => {}, signedInAccount: async () => null, getIdToken: async () => 'id' };
    const provider = new GcpUserTokenProvider({ fetchImpl, credentials: credentials as never, readRetry: { now: time.now, sleep: time.sleep } });
    await expect(provider.requestJson(PROJECT, `https://run.googleapis.com/v2/projects/${PROJECT}/locations/us-central1/services/web`))
      .rejects.toMatchObject({ status: 429 });
    // Without one shared budget the re-send would get 45 s of its own (30 s + 45 s in all).
    expect(time.now() - start).toBeLessThanOrEqual(MAX_GOOGLE_READ_MS);
  });
});
