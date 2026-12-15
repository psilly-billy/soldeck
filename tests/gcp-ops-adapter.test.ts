import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpCloudAuditAdapter } from '../packages/gcp/src/gcp-cloud-audit-adapter';
import { GcpDay2OperationsAdapter } from '../packages/gcp/src/gcp-day2-operations-adapter';
import { GcpDeploymentExecutionAdapter } from '../packages/gcp/src/gcp-deployment-adapter';
import { GcpExternalResourceDiscoveryAdapter } from '../packages/gcp/src/gcp-discovery-adapter';
import { GcpCredentialsError } from '../packages/gcp/src/gcp-user-credentials';
import { GcpUserTokenProvider, type GcpFetch } from '../packages/gcp/src/gcp-token-provider';
import { LOCATION_POLICY_GAP } from '../packages/gcp/src/gcp-location-policy';
import { SOLDECK_ENV_LABEL, SOLDECK_MANAGED_BY_LABEL, SOLDECK_MANAGED_BY_VALUE } from '../packages/gcp/src/gcp-resource-shapes';
import { EU_ONLY_POLICY, NO_LOCATION_POLICY } from './location-policy-answers';
import { SignInRequiredError, resetQuotaProjectMemory, userCredentials } from '../packages/gcp/src/gcp-user-credentials';
import {
  JobRolloutPending, JobRolloutRejected, type JobRolloutCheckpoint,
  CloudSqlSubmissionRejectedError,
  CloudSqlTerminalOperationError,
  InvalidOperationError,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  type CloudSqlOperationHandle,
  type CloudSqlOperationSnapshot,
  type CloudSqlStepKey,
  type CloudTarget,
  type DeploymentExecution,
  type StagedBuildSource,
  type DurableDatabaseExecutionContext,
  type ExternalResource,
} from '../packages/core/src/index';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function createMockFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { fetchImpl: GcpFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl: GcpFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    let body: unknown = undefined;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const recorded: RecordedRequest = { url, method, headers, body };
    requests.push(recorded);
    return handler(recorded);
  };
  return { fetchImpl, requests };
}

/** The signed-in Google account's token (the process-wide credentials are stubbed with it below). */
const USER_TOKEN = 'user-token-123';

beforeEach(() => {
  resetQuotaProjectMemory();
  vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue(USER_TOKEN);
  vi.spyOn(userCredentials, 'signedInAccount').mockResolvedValue('you@example.com');
});
afterEach(() => { vi.restoreAllMocks(); });

function withUserAuth(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): (req: RecordedRequest) => Response | Promise<Response> {
  return req => {
    expect(req.url).not.toMatch(/metadata\.google\.internal|iamcredentials|oauth2\.googleapis/);
    expect(req.headers.get('authorization')).toBe(`Bearer ${USER_TOKEN}`);
    return handler(req);
  };
}

const sampleTarget: CloudTarget = {
  id: 'target-1',
  organizationId: 'org-1',
  projectId: 'soldeck-demo-proj',
  displayName: 'Demo Target',
  defaultRegion: 'europe-west1',
  status: 'healthy',
  diagnostics: [],
};

describe('GcpUserTokenProvider', () => {
  test('passes caller cancellation through to the in-flight API request', async () => {
    const abort = new AbortController();
    const reason = new DOMException('Monitoring request cancelled', 'AbortError');
    const fetchImpl: GcpFetch = async (_url, init) => {
      abort.abort(reason);
      expect(init?.signal?.aborted).toBe(true);
      init?.signal?.throwIfAborted();
      throw new Error('Expected caller cancellation.');
    };
    const provider = new GcpUserTokenProvider({ fetchImpl });
    vi.spyOn(provider, 'getAccessToken').mockResolvedValue('test-token');
    await expect(provider.requestJson('project', 'https://monitoring.googleapis.com/', { signal: abort.signal }))
      .rejects.toBe(reason);
  });

  test('acts as the signed-in account in every project: one token, no service account in between', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(() => jsonResponse({ ok: true })));
    const provider = new GcpUserTokenProvider({ fetchImpl });
    expect(await provider.getAccessToken('project-a')).toBe(USER_TOKEN);
    expect(await provider.getAccessToken('project-b')).toBe(USER_TOKEN);
    await provider.requestJson('project-a', 'https://run.googleapis.com/v2/projects/project-a/locations/-/services');
    expect(requests).toHaveLength(1);
    expect(await provider.signedInAccount()).toBe('you@example.com');
  });

  test('a fixed accessToken is used as it is, without the signed-in credentials', async () => {
    const { fetchImpl, requests } = createMockFetch(() => jsonResponse({}));
    const provider = new GcpUserTokenProvider({ fetchImpl, accessToken: 'fixed-token', account: 'fixed@example.com' });
    await provider.requestJson('soldeck-demo-proj', 'https://run.googleapis.com/x');
    expect(requests[0].headers.get('authorization')).toBe('Bearer fixed-token');
    expect(await provider.signedInAccount()).toBe('fixed@example.com');
    expect(userCredentials.getAccessToken).not.toHaveBeenCalled();
  });

  test('bills API quota to the target project, and sends no quota project for calls outside a project', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(() => jsonResponse({})));
    const provider = new GcpUserTokenProvider({ fetchImpl });
    await provider.requestJson('soldeck-demo-proj', 'https://run.googleapis.com/x');
    await provider.requestJson(null, 'https://cloudresourcemanager.googleapis.com/v3/projects:search');
    expect(requests[0].headers.get('x-goog-user-project')).toBe('soldeck-demo-proj');
    expect(requests[1].headers.has('x-goog-user-project')).toBe(false);
  });

  test('USER_PROJECT_DENIED: asks once more without the quota project and remembers that for the project', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => req.headers.has('x-goog-user-project')
      ? jsonResponse({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Caller does not have required permission to use project soldeck-demo-proj.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'USER_PROJECT_DENIED', metadata: { consumer: 'projects/soldeck-demo-proj' } }] } }, 403)
      : jsonResponse({ name: 'ok' })));
    const provider = new GcpUserTokenProvider({ fetchImpl });
    expect(await provider.requestJson('soldeck-demo-proj', 'https://cloudresourcemanager.googleapis.com/v1/projects/soldeck-demo-proj')).toEqual({ name: 'ok' });
    await provider.requestJson('soldeck-demo-proj', 'https://cloudresourcemanager.googleapis.com/v1/projects/soldeck-demo-proj');
    expect(requests.map(r => r.headers.get('x-goog-user-project'))).toEqual(['soldeck-demo-proj', null, null]);
  });

  test('401: refreshes the sign-in once and retries; a second 401 asks the user to sign in again', async () => {
    let calls = 0;
    const { fetchImpl } = createMockFetch(() => (++calls === 1 ? jsonResponse({ error: { code: 401 } }, 401) : jsonResponse({ ok: 1 })));
    const provider = new GcpUserTokenProvider({ fetchImpl });
    await expect(provider.requestJson('p', 'https://run.googleapis.com/x')).resolves.toEqual({ ok: 1 });
    expect(userCredentials.getAccessToken).toHaveBeenLastCalledWith(expect.objectContaining({ forceRefresh: true }));

    const { fetchImpl: always401 } = createMockFetch(() => jsonResponse({ error: { code: 401 } }, 401));
    const error = await new GcpUserTokenProvider({ fetchImpl: always401 }).requestJson('p', 'https://run.googleapis.com/x').then(() => null, (e: unknown) => e as Error & { code?: string });
    expect(error).toBeInstanceOf(SignInRequiredError);
    expect(error).toBeInstanceOf(GcpCredentialsError);
    expect(error?.code).toBe('sign_in_required');
    expect(error?.message).toContain('Sign in with Google');
  });

  test('no sign-in: the credentials error reaches the caller unchanged and nothing is sent', async () => {
    vi.mocked(userCredentials.getAccessToken).mockRejectedValue(new SignInRequiredError());
    const { fetchImpl, requests } = createMockFetch(() => jsonResponse({}));
    await expect(new GcpUserTokenProvider({ fetchImpl }).requestJson('p', 'https://run.googleapis.com/x'))
      .rejects.toThrow('Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".');
    expect(requests).toHaveLength(0);
  });

  test('a 403 names the missing permission in plain words', async () => {
    const { fetchImpl } = createMockFetch(withUserAuth(() => jsonResponse({ error: { code: 403, status: 'PERMISSION_DENIED',
      message: "Permission 'run.services.create' denied on resource 'projects/p/locations/europe-west1/services/web'.",
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED',
        metadata: { permission: 'run.services.create', resource: 'projects/p/locations/europe-west1/services/web' } }] } }, 403)));
    const error = await new GcpUserTokenProvider({ fetchImpl }).requestJson('p', 'https://run.googleapis.com/x', { method: 'POST', body: '{}' }).then(() => null, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(GcpApiError);
    expect(error).toMatchObject({ status: 403, reason: 'IAM_PERMISSION_DENIED' });
    expect(error?.message).toContain("Your Google account doesn't have run.services.create");
  });
});

describe('GcpExternalResourceDiscoveryAdapter', () => {
  test('discovers External Resources across regions and passes managed-by=soldeck resources on with their labels', async () => {
    const { fetchImpl } = createMockFetch(
      withUserAuth(req => {
        if (req.url.includes('/locations/-/services') && !req.url.includes('pageToken=')) {
          return jsonResponse({
            services: [
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/legacy-api',
                uri: 'https://legacy-api.run.app',
                template: {
                  containers: [{ env: [
                    { name: 'TOKEN', valueSource: { secretKeyRef: { secret: 'stripe-key', version: 'latest' } } },
                    { name: 'CONFIG', value: 'keep-out-of-discovery-metadata' },
                  ] }],
                  volumes: [{ cloudSqlInstance: { instances: ['soldeck-demo-proj:europe-west1:legacy-postgres'] } }],
                },
                labels: { team: 'payments' },
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/managed-web',
                uri: 'https://managed-web.run.app',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE, [SOLDECK_ENV_LABEL]: 'env-1' },
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
            ],
            nextPageToken: 'page-2',
          });
        }
        if (req.url.includes('/locations/-/services') && req.url.includes('pageToken=page-2')) {
          return jsonResponse({
            services: [
              {
                name: 'projects/soldeck-demo-proj/locations/us-central1/services/us-gateway',
                uri: 'https://us-gateway.run.app',
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
            ],
          });
        }
        if (/run\.googleapis\.com\/v1\/projects\/[^/]+\/locations/.test(req.url)) {
          return req.url.includes('pageToken=next')
            ? jsonResponse({ locations: [{ locationId: 'asia-northeast1' }] })
            : jsonResponse({ locations: [{ locationId: 'europe-west1' }], nextPageToken: 'next' });
        }
        if (req.url.endsWith('/europe-west1/jobs')) return jsonResponse({ jobs: [] });
        if (req.url.endsWith('/asia-northeast1/jobs')) {
          return jsonResponse({
            jobs: [
              {
                name: 'projects/soldeck-demo-proj/locations/asia-northeast1/jobs/nightly-etl',
                executionCount: 14,
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
              {
                name: 'projects/soldeck-demo-proj/locations/asia-northeast1/jobs/soldeck-migrate',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE },
              },
            ],
          });
        }
        if (req.url.includes('sqladmin.googleapis.com/v1/projects/soldeck-demo-proj/instances')) {
          return jsonResponse({
            items: [
              {
                name: 'legacy-postgres',
                region: 'europe-west1',
                state: 'RUNNABLE',
                databaseVersion: 'POSTGRES_15',
                settings: { tier: 'db-custom-1-3840', userLabels: { app: 'legacy' } },
              },
              {
                name: 'soldeck-managed-db',
                region: 'europe-west1',
                state: 'RUNNABLE',
                settings: {
                  tier: 'db-f1-micro',
                  userLabels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE },
                },
              },
            ],
          });
        }
        if (req.url.includes('secretmanager.googleapis.com/v1/projects/soldeck-demo-proj/secrets')) {
          return jsonResponse({
            secrets: [
              { name: 'projects/soldeck-demo-proj/secrets/stripe-key', labels: { env: 'prod' } },
              {
                name: 'projects/soldeck-demo-proj/secrets/managed-secret',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE },
              },
            ],
          });
        }
        if (req.url.includes('storage.googleapis.com/storage/v1/b/') && new URL(req.url).pathname.endsWith('/o')) {
          // Content probe for Soldeck state: only legacy-uploads has a `soldeck/` object.
          const url = new URL(req.url);
          const holds = url.pathname.includes('/b/legacy-uploads/') && url.searchParams.get('prefix') === 'soldeck/';
          expect(url.searchParams.get('versions')).toBe('true');
          expect(url.searchParams.get('maxResults')).toBe('1');
          return jsonResponse(holds ? { items: [{ name: 'soldeck/org/env/default.tfstate' }] } : {});
        }
        if (req.url.includes('storage.googleapis.com/storage/v1/b')) {
          return jsonResponse({
            items: [
              { name: 'legacy-uploads', location: 'EUROPE-WEST1', storageClass: 'STANDARD' },
              {
                name: 'managed-assets',
                location: 'EUROPE-WEST1',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE },
              },
            ],
          });
        }
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
    const { resources: discovered, coverage } = await adapter.discoverExternalResources(sampleTarget);

    expect(coverage).toEqual(expect.arrayContaining([
      { resourceType: 'job', scope: '*', status: 'complete', count: 2, message: null },
      { resourceType: 'job', scope: 'asia-northeast1', status: 'complete', count: 2, message: null },
    ]));

    // Soldeck-labelled resources are kept, labels included: the inventory step decides whether they
    // are this install's (dropped) or another install's (kept read-only).
    const labelsOf = (r: (typeof discovered)[number]) => (r.metadata.labels ?? {}) as Record<string, string>;
    const unlabelled = discovered.filter(r => labelsOf(r)[SOLDECK_MANAGED_BY_LABEL] !== SOLDECK_MANAGED_BY_VALUE);
    expect(unlabelled.map(r => `${r.resourceType}:${r.nativeName}@${r.region}`)).toEqual([
      'service:legacy-api@europe-west1',
      'service:us-gateway@us-central1',
      'job:nightly-etl@asia-northeast1',
      'database:legacy-postgres@europe-west1',
      'secret:stripe-key@global',
      'bucket:legacy-uploads@europe-west1',
    ]);
    expect(discovered.length).toBeGreaterThan(unlabelled.length);
    expect(labelsOf(discovered.find(r => r.nativeName === 'managed-assets')!))
      .toEqual({ [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE });
    expect(discovered.find(r => r.nativeName === 'legacy-uploads')?.metadata.holdsSoldeckState).toBe(true);
    expect(discovered.find(r => r.nativeName === 'managed-assets')?.metadata.holdsSoldeckState).toBeUndefined();
    expect(discovered[0]?.metadata).toMatchObject({
      secretReferences: ['stripe-key'],
      cloudSqlConnections: ['soldeck-demo-proj:europe-west1:legacy-postgres'],
    });
    expect(JSON.stringify(discovered[0]?.metadata)).not.toContain('keep-out-of-discovery-metadata');
  });

  test('preserves observations through malformed pages, warnings and denied sources, while audit fails closed', async () => {
    const { fetchImpl } = createMockFetch(withUserAuth(req => {
      const url = new URL(req.url);
      if (url.pathname.endsWith('/services')) {
        return url.searchParams.has('pageToken')
          ? jsonResponse({ services: { unexpected: true } })
          : jsonResponse({
            services: [{ name: 'projects/soldeck-demo-proj/locations/europe-west1/services/known' }],
            nextPageToken: 'next',
          });
      }
      if (url.pathname.endsWith('/locations')) return jsonResponse({ locations: [{ locationId: 'asia-northeast1' }] });
      if (url.pathname.endsWith('/jobs')) return jsonResponse({ jobs: [], unreachable: ['asia-northeast1'] });
      if (url.pathname.endsWith('/instances')) return jsonResponse({ error: { message: 'private details' } }, 403);
      if (url.pathname.endsWith('/secrets')) return jsonResponse({ secrets: [] });
      if (url.hostname === 'storage.googleapis.com') return jsonResponse({ items: [] });
      throw new Error('Unexpected request.');
    }));
    const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
    expect(scan.resources).toMatchObject([{ resourceType: 'service', nativeName: 'known' }]);
    expect(scan.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceType: 'service', scope: '*', status: 'partial', count: 1 }),
      expect.objectContaining({ resourceType: 'database', scope: '*', status: 'denied', count: 0 }),
      expect.objectContaining({ resourceType: 'secret', scope: '*', status: 'complete', count: 0 }),
      expect.objectContaining({ resourceType: 'job', scope: 'asia-northeast1', status: 'partial', count: 0 }),
    ]));
    expect(JSON.stringify(scan.coverage)).not.toContain('private details');
    const audit = new GcpCloudAuditAdapter({ fetchImpl });
    const target = { organizationId: sampleTarget.organizationId, cloudTargetId: sampleTarget.id, projectId: sampleTarget.projectId };
    await expect(audit.auditCloudTarget({
      ...target, defaultRegion: sampleTarget.defaultRegion, managedResources: [], externalResources: [],
    })).rejects.toThrow('GCP inventory is incomplete.');
    await expect(audit.auditEnvironmentPostTeardown({
      ...target, region: sampleTarget.defaultRegion, environmentId: 'env-test', environmentName: 'Test', destroyedResources: [],
    })).rejects.toThrow('GCP inventory is incomplete.');
  });

  describe('regions closed by location policy', () => {
    const closedRegions = ['europe-west15', 'me-central2', 'us-central2', 'us-east7', 'us-west8'];
    const policyViolation = (location: string) => jsonResponse({
      error: {
        code: 403, status: 'PERMISSION_DENIED', message: `Location ${location} is not allowed.`,
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LOCATION_POLICY_VIOLATED', domain: 'googleapis.com',
          metadata: { location, service: 'run.googleapis.com' },
        }],
      },
    }, 403);
    const auditTarget = {
      organizationId: sampleTarget.organizationId, cloudTargetId: sampleTarget.id, projectId: sampleTarget.projectId,
      defaultRegion: sampleTarget.defaultRegion, managedResources: [], externalResources: [],
    };

    /** Resource Manager v1 projects.getEffectiveOrgPolicy, as Google answers it (location-policy-answers.ts). */
    const noLocationPolicy = () => jsonResponse(NO_LOCATION_POLICY);
    const euOnlyPolicy = () => jsonResponse(EU_ONLY_POLICY);
    const policyRequests = (requests: { url: string }[]) => requests.filter(req => req.url.endsWith(':getEffectiveOrgPolicy'));

    function inventoryFetch(regional: (region: string, kind: 'services' | 'jobs', url: URL) => Response, jobRegions: string[] = [],
      locationPolicy: () => Response = noLocationPolicy) {
      return createMockFetch(withUserAuth(req => {
        const url = new URL(req.url);
        if (url.hostname === 'cloudresourcemanager.googleapis.com' && url.pathname.endsWith(':getEffectiveOrgPolicy')) {
          expect(req).toMatchObject({ method: 'POST', body: { constraint: 'constraints/gcp.resourceLocations' } });
          return locationPolicy();
        }
        // Cloud Scheduler is read in the same sync: this project has no scheduler jobs.
        if (url.hostname === 'cloudscheduler.googleapis.com') return jsonResponse({});
        const regionalMatch = /\/v2\/projects\/[^/]+\/locations\/([a-z0-9-]+)\/(services|jobs)$/.exec(url.pathname);
        if (regionalMatch && regionalMatch[1] !== '-') return regional(regionalMatch[1]!, regionalMatch[2] as 'services' | 'jobs', url);
        if (url.pathname.endsWith('/locations/-/services')) {
          return jsonResponse({
            services: [{ name: 'projects/soldeck-demo-proj/locations/europe-west1/services/known' }],
            unreachable: closedRegions,
          });
        }
        if (url.pathname.endsWith('/locations')) return jsonResponse({ locations: jobRegions.map(locationId => ({ locationId })) });
        if (url.pathname.endsWith('/instances')) return jsonResponse({ items: [] });
        if (url.pathname.endsWith('/secrets')) return jsonResponse({ secrets: [], totalSize: 0 }) /* Secret Manager's real listing carries totalSize */;
        if (url.hostname === 'storage.googleapis.com') return jsonResponse({ items: [] });
        throw new Error(`Unexpected request: ${req.url}`);
      }));
    }

    test('unreachable service regions that are all closed by policy give complete coverage', async () => {
      const { fetchImpl, requests } = inventoryFetch(region => policyViolation(region));
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage.every(entry => entry.status === 'complete')).toBe(true);
      expect(scan.coverage).toEqual(expect.arrayContaining([
        { resourceType: 'service', scope: '*', status: 'complete', count: 1, message: null },
      ]));
      for (const region of closedRegions) {
        expect(requests.some(req => req.url.endsWith(`/locations/${region}/services`))).toBe(true);
      }
      // Five closed regions, one read of the location policy.
      expect(policyRequests(requests)).toHaveLength(1);
      await expect(new GcpCloudAuditAdapter({ fetchImpl }).auditCloudTarget(auditTarget)).resolves.toEqual(expect.any(Array));
    });

    test.each([
      ['a location policy applies', euOnlyPolicy],
      ['the location policy cannot be read', () => jsonResponse({ error: { code: 403, status: 'PERMISSION_DENIED',
        message: 'The caller does not have permission' } }, 403)],
    ])('when %s, closed regions are named gaps, never complete and empty', async (_label, locationPolicy) => {
      const { fetchImpl, requests } = inventoryFetch((region, kind) => kind === 'jobs' && region === 'europe-west1'
        ? jsonResponse({ jobs: [] })
        : policyViolation(region), ['europe-west1', 'me-central2'], locationPolicy);
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage).toEqual(expect.arrayContaining([
        { resourceType: 'service', scope: '*', status: 'partial', count: 1,
          message: `Not read in ${[...closedRegions].sort().join(', ')}: closed to this project by a location policy.` },
        { resourceType: 'job', scope: 'me-central2', status: 'denied', count: 0, message: LOCATION_POLICY_GAP },
        { resourceType: 'job', scope: 'europe-west1', status: 'complete', count: 0, message: null },
      ]));
      // One read for the whole sync: services and jobs share it.
      expect(policyRequests(requests)).toHaveLength(1);
      await expect(new GcpCloudAuditAdapter({ fetchImpl }).auditCloudTarget(auditTarget))
        .rejects.toThrow('GCP inventory is incomplete.');
    });

    test('jobs are read in every region the services list names as unreachable, also those the locations list leaves out', async () => {
      // Live: the locations list named one closed region, the services list five.
      const answer = (region: string, kind: 'services' | 'jobs') => kind === 'jobs' && region === 'europe-west1'
        ? jsonResponse({ jobs: [] }) : policyViolation(region);
      const plain = inventoryFetch(answer, ['europe-west1', 'me-central2']);
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl: plain.fetchImpl }).discoverExternalResources(sampleTarget);
      for (const region of closedRegions) {
        expect(plain.requests.some(req => req.url.endsWith(`/v2/projects/soldeck-demo-proj/locations/${region}/jobs`))).toBe(true);
        expect(scan.coverage).toContainEqual({ resourceType: 'job', scope: region, status: 'complete', count: 0, message: null });
      }
      expect(scan.coverage).toContainEqual(expect.objectContaining({ resourceType: 'job', scope: '*', status: 'complete', count: 6 }));
      // Under a location policy each is a named gap, never left unread.
      const limited = inventoryFetch(answer, ['europe-west1', 'me-central2'], euOnlyPolicy);
      const gaps = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl: limited.fetchImpl }).discoverExternalResources(sampleTarget);
      for (const region of closedRegions) {
        expect(gaps.coverage).toContainEqual({ resourceType: 'job', scope: region, status: 'denied', count: 0, message: LOCATION_POLICY_GAP });
      }
    });

    test('when the services list cannot be read, the job regions are not known to be complete', async () => {
      const { fetchImpl } = createMockFetch(withUserAuth(req => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/locations/-/services')) return jsonResponse({ error: { code: 503, message: 'unavailable' } }, 503);
        if (url.pathname.endsWith('/locations')) return jsonResponse({ locations: [{ locationId: 'europe-west1' }] });
        if (url.pathname.endsWith('/jobs') || url.pathname.endsWith('/instances')) return jsonResponse({});
        if (url.pathname.endsWith('/secrets')) return jsonResponse({ secrets: [], totalSize: 0 });
        if (url.hostname === 'storage.googleapis.com' || url.hostname === 'cloudscheduler.googleapis.com') return jsonResponse({});
        throw new Error(`Unexpected request: ${req.url}`);
      }));
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl, readRetry: { sleep: async () => {} } })
        .discoverExternalResources(sampleTarget);
      expect(scan.coverage).toContainEqual(expect.objectContaining({ resourceType: 'job', scope: '*', status: 'partial',
        message: 'Soldeck could not read which regions Cloud Run names as unreachable, so jobs there may be missing.' }));
    });

    test('a project with no closed region never reads the location policy', async () => {
      const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/locations/-/services')) return jsonResponse({ services: [] });
        if (url.pathname.endsWith('/locations')) return jsonResponse({ locations: [{ locationId: 'europe-west1' }] });
        if (url.pathname.endsWith('/jobs') || url.pathname.endsWith('/instances')) return jsonResponse({});
        if (url.pathname.endsWith('/secrets')) return jsonResponse({ secrets: [], totalSize: 0 });
        if (url.hostname === 'storage.googleapis.com' || url.hostname === 'cloudscheduler.googleapis.com') return jsonResponse({});
        throw new Error(`Unexpected request: ${req.url}`);
      }));
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage.every(entry => entry.status === 'complete')).toBe(true);
      expect(policyRequests(requests)).toEqual([]);
    });

    test('merges services from an unreachable region that answers the direct listing, following pagination', async () => {
      const { fetchImpl } = inventoryFetch((region, _kind, url) => {
        if (region !== 'us-east7') return policyViolation(region);
        return url.searchParams.get('pageToken') === 'p2'
          ? jsonResponse({ services: [{ name: 'projects/soldeck-demo-proj/locations/us-east7/services/second' }] })
          : jsonResponse({ services: [{ name: 'projects/soldeck-demo-proj/locations/us-east7/services/first' }], nextPageToken: 'p2' });
      });
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage).toEqual(expect.arrayContaining([
        { resourceType: 'service', scope: '*', status: 'complete', count: 3, message: null },
      ]));
      expect(scan.resources.filter(r => r.resourceType === 'service').map(r => `${r.nativeName}@${r.region}`).sort())
        .toEqual(['first@us-east7', 'known@europe-west1', 'second@us-east7']);
    });

    test.each([
      ['a plain 403', () => jsonResponse({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } }, 403)],
      ['a 403 with another ErrorInfo reason', () => jsonResponse({ error: { code: 403, details: [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED' }] } }, 403)],
      ['a 500', () => jsonResponse({ error: { code: 500, message: 'boom' } }, 500)],
    ])('one unreachable service region failing with %s keeps coverage incomplete', async (_label, failure) => {
      const { fetchImpl } = inventoryFetch(region => region === 'me-central2' ? failure() : policyViolation(region));
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage).toEqual(expect.arrayContaining([
        expect.objectContaining({ resourceType: 'service', scope: '*', status: 'partial', count: 1 }),
      ]));
      await expect(new GcpCloudAuditAdapter({ fetchImpl }).auditCloudTarget(auditTarget))
        .rejects.toThrow('GCP inventory is incomplete.');
    });

    test('a job region closed by location policy is complete with no jobs', async () => {
      const { fetchImpl } = inventoryFetch((region, kind) => kind === 'jobs' && region === 'europe-west1'
        ? jsonResponse({ jobs: [] })
        : policyViolation(region), ['europe-west1', 'me-central2']);
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage).toEqual(expect.arrayContaining([
        { resourceType: 'job', scope: 'me-central2', status: 'complete', count: 0, message: null },
        { resourceType: 'job', scope: 'europe-west1', status: 'complete', count: 0, message: null },
      ]));
      expect(scan.coverage.every(entry => entry.status === 'complete')).toBe(true);
    });

    test('a job region answering a plain 403 stays denied', async () => {
      const { fetchImpl } = inventoryFetch((region, kind) => kind === 'jobs'
        ? jsonResponse({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } }, 403)
        : policyViolation(region), ['me-central2']);
      const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).discoverExternalResources(sampleTarget);
      expect(scan.coverage).toEqual(expect.arrayContaining([
        expect.objectContaining({ resourceType: 'job', scope: 'me-central2', status: 'denied', count: 0 }),
      ]));
      await expect(new GcpCloudAuditAdapter({ fetchImpl }).auditCloudTarget(auditTarget))
        .rejects.toThrow('GCP inventory is incomplete.');
    });

    test('GcpApiError exposes the location policy reason', async () => {
      const { fetchImpl } = inventoryFetch(region => policyViolation(region));
      const provider = new GcpUserTokenProvider({ fetchImpl });
      const error = await provider.requestJson('soldeck-demo-proj',
        'https://run.googleapis.com/v2/projects/soldeck-demo-proj/locations/me-central2/jobs').catch(e => e);
      expect(error).toBeInstanceOf(GcpApiError);
      expect(error).toMatchObject({ status: 403, reason: 'LOCATION_POLICY_VIOLATED' });
    });
  });

  test('observes External Cloud Run Service revisions, traffic, and Cloud Logging entries', async () => {
    const { fetchImpl, requests } = createMockFetch(
      withUserAuth(req => {
        if (req.url.endsWith('/services/legacy-api')) {
          return jsonResponse({
            name: 'projects/soldeck-demo-proj/locations/europe-west1/services/legacy-api',
            latestReadyRevision:
              'projects/soldeck-demo-proj/locations/europe-west1/services/legacy-api/revisions/legacy-api-00002',
            conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
            trafficStatuses: [
              { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'legacy-api-00002', percent: 80 },
              { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'legacy-api-00001', percent: 20 },
            ],
          });
        }
        if (req.url.includes('/services/legacy-api/revisions')) {
          return jsonResponse({
            revisions: [
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/legacy-api/revisions/legacy-api-00002',
                createTime: '2026-11-25T10:00:00Z',
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/legacy-api/revisions/legacy-api-00001',
                createTime: '2026-11-24T10:00:00Z',
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
            ],
          });
        }
        if (req.url === 'https://logging.googleapis.com/v2/entries:list') {
          return jsonResponse({
            entries: [
              {
                timestamp: '2026-11-25T10:05:00Z',
                severity: 'INFO',
                textPayload: 'GET /healthz 200',
              },
              {
                timestamp: '2026-11-25T10:04:00Z',
                severity: 'CRITICAL',
                jsonPayload: { message: 'Upstream timeout' },
              },
            ],
          });
        }
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
    const resource: ExternalResource = {
      id: 'ext-1',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      projectId: 'soldeck-demo-proj',
      cloudTargetDisplayName: 'Demo Target',
      ownership: 'external',
      resourceType: 'service',
      nativeName: 'legacy-api',
      region: 'europe-west1',
      status: 'healthy',
      metadata: {},
      consoleUrl: 'https://console.cloud.google.com/run/detail/europe-west1/legacy-api/metrics?project=soldeck-demo-proj',
      lastSyncedAt: '2026-11-25T09:00:00Z',
    };

    const obs = await adapter.observeExternalResource(sampleTarget, resource);

    expect(obs.liveStatus).toBe('healthy');
    expect(obs.revisionsOrExecutions).toMatchObject([
      {
        id: 'legacy-api-00002',
        label: 'legacy-api-00002',
        status: 'healthy',
        createdAt: '2026-11-25T10:00:00Z',
        trafficPercent: 80,
      },
      {
        id: 'legacy-api-00001',
        label: 'legacy-api-00001',
        status: 'healthy',
        createdAt: '2026-11-24T10:00:00Z',
        trafficPercent: 20,
      },
    ]);
    expect(obs.logs).toEqual([
      { timestamp: '2026-11-25T10:05:00Z', severity: 'INFO', message: 'GET /healthz 200' },
      { timestamp: '2026-11-25T10:04:00Z', severity: 'ERROR', message: 'Upstream timeout' },
    ]);
    expect(requests.some(req => req.url.endsWith('/revisions?pageSize=20'))).toBe(true);
    expect(obs.serviceOverview?.authentication.state).toBe('unknown');
    const logCall = requests.find(r => r.url.includes('logging.googleapis.com'));
    expect(logCall?.body).toMatchObject({
      resourceNames: ['projects/soldeck-demo-proj'],
      filter: expect.stringContaining('resource.labels.service_name="legacy-api"'),
    });
  });

  test('observes External Secret versions without ever accessing plaintext values', async () => {
    const { fetchImpl, requests } = createMockFetch(
      withUserAuth(req => {
        if (req.url.includes('/secrets/stripe-key/versions')) {
          return jsonResponse({
            versions: [
              { name: 'projects/123/secrets/stripe-key/versions/3', state: 'ENABLED', createTime: '2026-11-25T08:00:00Z' },
              { name: 'projects/123/secrets/stripe-key/versions/2', state: 'DISABLED', createTime: '2026-11-20T08:00:00Z' },
            ],
          });
        }
        if (req.url.includes('logging.googleapis.com')) {
          return jsonResponse({ entries: [] });
        }
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
    const obs = await adapter.observeExternalResource(sampleTarget, {
      id: 'ext-sec-1',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      projectId: 'soldeck-demo-proj',
      cloudTargetDisplayName: 'Demo Target',
      ownership: 'external',
      resourceType: 'secret',
      nativeName: 'stripe-key',
      region: 'global',
      status: 'active',
      metadata: {},
      consoleUrl: '',
      lastSyncedAt: '2026-11-25T08:00:00Z',
    });

    expect(obs.liveStatus).toBe('active');
    expect(obs.revisionsOrExecutions.map(v => v.label)).toEqual(['v3', 'v2']);
    expect(requests.some(r => r.url.includes(':access'))).toBe(false);
  });

  test('formats Cloud Run httpRequest log entries cleanly when textPayload and jsonPayload are absent', async () => {
    const { fetchImpl } = createMockFetch(
      withUserAuth(req => {
        if (req.url.endsWith('/services/web-svc')) {
          return jsonResponse({
            name: 'projects/soldeck-demo-proj/locations/europe-west1/services/web-svc',
            uri: 'https://web-svc-abc.a.run.app',
            conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
          });
        }
        if (req.url.includes('/services/web-svc/revisions')) {
          return jsonResponse({ revisions: [] });
        }
        if (req.url === 'https://logging.googleapis.com/v2/entries:list') {
          return jsonResponse({
            entries: [
              {
                timestamp: '2026-11-25T10:06:00Z',
                severity: 'INFO',
                httpRequest: {
                  requestMethod: 'GET',
                  requestUrl: 'https://web-svc-abc.a.run.app/healthz',
                  status: 200,
                  latency: '0.012s',
                },
              },
              {
                timestamp: '2026-11-25T10:05:30Z',
                severity: 'WARNING',
                httpRequest: {
                  requestMethod: 'POST',
                  requestUrl: 'https://web-svc-abc.a.run.app/api/orders',
                  status: 429,
                },
              },
              {
                timestamp: '2026-11-25T10:05:00Z',
                severity: 'INFO',
              },
            ],
          });
        }
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
    const obs = await adapter.observeExternalResource(sampleTarget, {
      id: 'ext-web-1',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      projectId: 'soldeck-demo-proj',
      cloudTargetDisplayName: 'Demo Target',
      ownership: 'external',
      resourceType: 'service',
      nativeName: 'web-svc',
      region: 'europe-west1',
      status: 'healthy',
      metadata: {},
      consoleUrl: '',
      lastSyncedAt: '2026-11-25T10:00:00Z',
    });

    expect(obs.serviceUrl).toBe('https://web-svc-abc.a.run.app');
    expect(obs.logs).toEqual([
      {
        timestamp: '2026-11-25T10:06:00Z',
        severity: 'INFO',
        message: 'GET https://web-svc-abc.a.run.app/healthz -> 200 (0.012s)',
      },
      {
        timestamp: '2026-11-25T10:05:30Z',
        severity: 'WARNING',
        message: 'POST https://web-svc-abc.a.run.app/api/orders -> 429',
      },
      {
        timestamp: '2026-11-25T10:05:00Z',
        severity: 'INFO',
        message: '(empty log entry)',
      },
    ]);
  });
});

describe('GcpDeploymentExecutionAdapter', () => {
  const baseExecution: DeploymentExecution = {
    deploymentId: '11111111-2222-3333-4444-555555555555',
    organizationId: 'org-1',
    environmentId: 'env-1',
    projectId: 'soldeck-demo-proj',
    region: 'europe-west1',
    managedResourceId: 'res-1',
    resourceName: 'api-svc',
    resourceType: 'service',
    source: {
      sourceType: 'git_cloud_build',
      repo: 'acme/api',
      branch: 'main',
      buildStrategy: 'dockerfile',
    },
    commitSha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
  };

  test('executes Cloud Build (dockerfile & buildpacks) and pre-deploy migration', async () => {
    let buildPollCount = 0;
    let migratePollCount = 0;
    const operationName = 'projects/soldeck-demo-proj/locations/europe-west1/operations/op-mig';
    const onOperationStarted = vi.fn(async (_operationName: string) => {});

    const { fetchImpl, requests } = createMockFetch(
      withUserAuth(req => {
        // Cloud Build POST
        if (req.method === 'POST' && req.url.endsWith('/builds')) {
          return jsonResponse({ metadata: { build: { id: 'bld-99', status: 'QUEUED' } } });
        }
        // Cloud Build poll
        if (req.method === 'GET' && req.url.endsWith('/builds/bld-99')) {
          buildPollCount += 1;
          return jsonResponse({
            id: 'bld-99',
            status: buildPollCount < 2 ? 'WORKING' : 'SUCCESS',
            results: {
              images: [{ name: 'europe-west1-docker.pkg.dev/soldeck-demo-proj/soldeck/api-svc:' + baseExecution.deploymentId, digest: 'sha256:' + 'a'.repeat(64) }],
            },
          });
        }
        // Migration Job :run
        if (req.method === 'POST' && req.url.endsWith('/jobs/db-migrate:run')) {
          return jsonResponse({ name: 'projects/soldeck-demo-proj/locations/europe-west1/operations/op-mig', done: false });
        }
        if (req.method === 'GET' && req.url.endsWith('/operations/op-mig')) {
          expect(onOperationStarted).toHaveBeenCalledWith(operationName);
          migratePollCount += 1;
          return jsonResponse({
            name: 'projects/soldeck-demo-proj/locations/europe-west1/operations/op-mig',
            done: migratePollCount >= 1,
            response: { name: 'projects/soldeck-demo-proj/locations/europe-west1/jobs/db-migrate/executions/db-migrate-xyz', succeededCount: 1, failedCount: 0 },
          });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      }),
    );

    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    const logs: string[] = [];
    const log = async (chunk: string) => {
      logs.push(chunk);
    };

    const { image } = await adapter.build(baseExecution, log);
    expect(image).toBe('europe-west1-docker.pkg.dev/soldeck-demo-proj/soldeck/api-svc@sha256:' + 'a'.repeat(64));

    await adapter.migrate(baseExecution, { id: 'job-1', name: 'db-migrate' }, log, { onOperationStarted });
    await adapter.pollMigration(baseExecution, operationName, log);
    expect(migratePollCount).toBe(2);
    expect(requests.filter(r => r.url.endsWith(':run'))).toHaveLength(1);

    // Also verify buildpacks strategy uses pack builder
    const buildpacksExecution: DeploymentExecution = {
      ...baseExecution,
      source: { sourceType: 'git_cloud_build', repo: 'acme/api', branch: 'main', buildStrategy: 'buildpacks' },
    };
    buildPollCount = 2;
    await adapter.build(buildpacksExecution, log);
    const buildPosts = requests.filter(r => r.method === 'POST' && r.url.endsWith('/builds'));
    expect(buildPosts[1].body).toMatchObject({
      steps: [{ name: 'gcr.io/k8s-skaffold/pack', entrypoint: 'pack' }],
    });
  });

  test('adopts only a Cloud Run operation that links to the deployment-specific migration execution', async () => {
    const project = baseExecution.projectId;
    const region = baseExecution.region;
    const jobName = 'db-migrate';
    const job = `projects/${project}/locations/${region}/jobs/${jobName}`;
    const execution = job + '/executions/db-migrate-001';
    const operation = `projects/123456789012/locations/${region}/operations/op-mig`;
    const canonicalJob = job.replace(project, '123456789012');
    const marker = '98a23c58-9626-4b6b-9d1f-abe8c05ef460';
    let correlation = 'different-run';
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url.endsWith(':testIamPermissions')) return jsonResponse({ permissions: ['run.jobs.runWithOverrides'] });
      if (req.url.endsWith(':run')) {
        expect(req.body).toEqual({ overrides: { containerOverrides: [
          { env: [{ name: 'SOLDECK_MIGRATION_CORRELATION_ID', value: marker }] },
        ] } });
        return jsonResponse({ done: true, name: operation, response: { name: execution, succeededCount: 1, taskCount: 1 } });
      }
      if (req.url.endsWith('/' + operation)) return jsonResponse({ name: operation, metadata: { name: execution }, done: false });
      if (req.url.endsWith('/' + execution)) return jsonResponse({
        name: canonicalJob + '/executions/db-migrate-001', createTime: '2026-11-28T10:00:01Z',
        template: { containers: [{ env: [{ name: 'SOLDECK_MIGRATION_CORRELATION_ID', value: correlation }] }] },
      });
      if (req.url.endsWith('/' + job)) return jsonResponse({ name: canonicalJob });
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    const onOperationStarted = vi.fn(async (_name: string) => {});
    await adapter.migrate(baseExecution, { id: 'migration', name: jobName }, async () => {},
      { correlationId: marker, onOperationStarted });
    expect(onOperationStarted).toHaveBeenCalledWith(operation);
    await expect(adapter.readMigrationOperation(baseExecution, operation)).resolves.toBe('running');
    const verify = (name: string) => adapter.verifyMigrationOperation(baseExecution, jobName, name, marker,
      new Date('2026-11-28T10:00:00Z'));
    await expect(verify(operation)).resolves.toBe(false);
    correlation = marker;
    await expect(verify(operation)).resolves.toBe(true);
    await expect(verify(operation.replace('123456789012', '999999999999'))).resolves.toBe(false);
    expect(requests.filter(req => req.url.endsWith(':run'))).toHaveLength(1);
    expect(requests.some(req => req.url.includes('999999999999'))).toBe(false);
  });

  test('resumes a persisted Cloud Build after interruption without submitting again', async () => {
    const buildId = 'bld-99';
    const targetImage = 'europe-west1-docker.pkg.dev/soldeck-demo-proj/soldeck/api-svc:' + baseExecution.deploymentId;
    let persistedIntent = false;
    let persistedId: string | null = null;
    let providerAccepted = false;
    let interrupt = true;
    let buildStepName = 'gcr.io/cloud-builders/docker';
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'POST' && req.url.endsWith('/builds')) {
        expect(persistedIntent).toBe(true);
        providerAccepted = true;
        if (interrupt) throw new Error('connection closed after provider accepted request');
        return jsonResponse({ metadata: { build: { id: buildId, status: 'QUEUED' } } });
      }
      if (req.method === 'GET' && req.url.endsWith('/builds/' + buildId)) {
        return jsonResponse({
          id: buildId,
          status: 'SUCCESS',
          tags: ['soldeck-deploy-' + baseExecution.deploymentId],
          images: [targetImage],
          steps: [{ name: buildStepName, args: ['build', '-t', targetImage, '.'] }],
          source: { gitSource: { url: 'https://github.com/acme/api.git', revision: baseExecution.commitSha } },
          results: { images: [{ name: targetImage, digest: 'sha256:' + 'a'.repeat(64) }] },
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    const log = async () => {};
    const hooks = () => ({
      submitted: persistedIntent,
      buildId: persistedId,
      saveIntent: async () => { persistedIntent = true; },
      saveBuildId: async (id: string) => { persistedId = id; },
    });
    await expect(adapter.build(baseExecution, log, hooks())).rejects.toThrow();
    expect(providerAccepted).toBe(true);
    expect(persistedId).toBeNull();
    interrupt = false;
    await expect(adapter.build(baseExecution, log, hooks())).rejects.toThrow('submission is unconfirmed');
    expect(requests.filter(req => req.method === 'POST' && req.url.endsWith('/builds'))).toHaveLength(1);

    // Recovery attaches the ID found in Cloud Build, and subsequent attempts only poll.
    persistedId = buildId;
    buildStepName = 'gcr.io/k8s-skaffold/pack';
    await expect(adapter.build(baseExecution, log, hooks())).rejects.toThrow('build strategy');
    buildStepName = 'gcr.io/cloud-builders/docker';
    await expect(adapter.build(baseExecution, log, hooks())).resolves.toMatchObject({ image: expect.stringContaining('@sha256:') });
    expect(requests.filter(req => req.method === 'POST' && req.url.endsWith('/builds'))).toHaveLength(1);
  });

  const privateSourceIam = { publicAccessPrevention: 'enforced', uniformBucketLevelAccess: { enabled: true } };

  test.each(['created', 'concurrent', 'foreign'] as const)('handles a %s managed GitHub source bucket', async scenario => {
    const bucket = `${baseExecution.projectId}-github-app-source`;
    const prefix = `soldeck-github-app/${baseExecution.projectId}/`;
    const metadata = {
      projectNumber: scenario === 'foreign' ? '456' : '123',
      labels: { 'soldeck-purpose': 'soldeck-github-app-source' },
      iamConfiguration: privateSourceIam,
      lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 3, matchesPrefix: [prefix] } }] },
    };
    let bucketReads = 0;
    let policyWrites = 0;
    const existing = { role: 'roles/storage.objectViewer', members: ['serviceAccount:existing@example.com'] };
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url.includes('cloudresourcemanager.googleapis.com')) return jsonResponse({ projectNumber: '123' });
      if (req.url.endsWith('/locations/global/defaultServiceAccount')) {
        return jsonResponse({ serviceAccountEmail: `projects/${baseExecution.projectId}/serviceAccounts/123-compute@developer.gserviceaccount.com` });
      }
      if (req.url.endsWith(`/b/${bucket}`)) {
        return ++bucketReads === 1 ? jsonResponse({}, 404) : jsonResponse(metadata);
      }
      if (req.url.endsWith(`/b?project=${baseExecution.projectId}`)) {
        expect(req.method).toBe('POST');
        expect(req.body).toEqual({
          name: bucket,
          location: baseExecution.region,
          labels: metadata.labels,
          iamConfiguration: metadata.iamConfiguration,
          lifecycle: metadata.lifecycle,
          softDeletePolicy: { retentionDurationSeconds: '0' },
        });
        return scenario === 'created' ? jsonResponse(metadata) : jsonResponse({}, 409);
      }
      if (req.url.endsWith('/iam?optionsRequestedPolicyVersion=3')) {
        return jsonResponse({ etag: `etag-${policyWrites}`, bindings: [existing] });
      }
      if (req.url.endsWith('/iam') && req.method === 'PUT') {
        expect(req.body).toEqual({ version: 3, etag: `etag-${policyWrites}`, bindings: [existing, {
          role: 'roles/storage.objectViewer',
          members: ['serviceAccount:123-compute@developer.gserviceaccount.com'],
          condition: {
            title: 'soldeck-github-app-build-source',
            expression: `resource.name.startsWith("projects/_/buckets/${bucket}/objects/${prefix}")`,
          },
        }] });
        return ++policyWrites === 1 ? jsonResponse({}, 412) : jsonResponse({});
      }
      throw new Error(`Unexpected request to ${req.url}`);
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl });
    const prepared = adapter.prepareGitHubSourceBucket(baseExecution);
    if (scenario === 'foreign') {
      await expect(prepared).rejects.toThrow('does not match the managed bucket ownership');
      expect(requests.some(req => req.url.includes('/iam?optionsRequestedPolicyVersion=3'))).toBe(false);
      return;
    }
    await expect(prepared).resolves.toBe(bucket);
    expect(bucketReads).toBe(scenario === 'created' ? 1 : 2);
    expect(policyWrites).toBe(2);
  });

  test('reports a missing shared GitHub source bucket without attempting to create it', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      expect(req.url).toBe('https://storage.googleapis.com/storage/v1/b/shared-source');
      expect(req.method).toBe('GET');
      return jsonResponse({}, 404);
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, githubAppSourceBucket: 'shared-source' });
    await expect(adapter.prepareGitHubSourceBucket(baseExecution)).rejects.toMatchObject({ status: 404 });
    expect(requests.filter(req => req.url.startsWith('https://storage.googleapis.com/'))).toHaveLength(1);
  });

  test('pins a private GitHub source generation and rechecks App access before recovering it', async () => {
    const input: DeploymentExecution = { ...baseExecution,
      source: { sourceType: 'git_cloud_build', repo: 'acme/api', branch: 'main', buildStrategy: 'dockerfile',
        githubInstallationId: '101', githubRepositoryId: '202' } };
    const directory = 'acme-api-abc1234';
    const tar = Buffer.alloc(1536);
    tar.write(`${directory}/`);
    tar.write('5', 156);
    tar.write('ustar', 257);
    const archive = gzipSync(tar);
    const githubArchiveFetch = vi.fn<GcpFetch>().mockImplementation(async (url, init) => {
      if (String(url).startsWith('https://api.github.com/')) {
        expect(url).toBe(`https://api.github.com/repositories/202/tarball/${input.commitSha}`);
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer installation-secret');
        expect(init?.redirect).toBe('manual');
        return new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/acme/api/tar.gz?token=archive-secret' } });
      }
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      expect(init?.redirect).toBe('error');
      return new Response(archive);
    });
    const repositoryToken = vi.fn().mockResolvedValue('installation-secret');
    let stagedSource: StagedBuildSource | undefined;
    let submitted = false;
    let buildId: string | null = null;
    let build: { source: { storageSource: { generation: string } }; images: string[]; steps: { dir: string }[] };
    const log = vi.fn().mockResolvedValue(undefined);
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url === 'https://storage.googleapis.com/storage/v1/b/private-source') {
        return jsonResponse({ iamConfiguration: privateSourceIam });
      }
      if (req.url.startsWith('https://storage.googleapis.com/upload/')) {
        const params = new URL(req.url).searchParams;
        expect(params.get('ifGenerationMatch')).toBe('0');
        expect(params.get('name')).toContain(`/soldeck-demo-proj/org-1/${input.deploymentId}/${input.commitSha}-`);
        expect(req.headers.get('content-type')).toBe('application/gzip');
        return jsonResponse({ generation: '4291234567890123456' });
      }
      if (req.method === 'POST' && req.url.endsWith('/builds')) {
        expect(submitted).toBe(true);
        expect(stagedSource).toMatchObject({ bucket: 'private-source', generation: '4291234567890123456', directory });
        build = req.body as typeof build;
        expect(build.source).toEqual({ storageSource: {
          bucket: stagedSource?.bucket, object: stagedSource?.object, generation: stagedSource?.generation,
        } });
        expect(build.steps[0].dir).toBe(directory);
        return jsonResponse({ metadata: { build: { id: 'private-build', status: 'QUEUED' } } });
      }
      return jsonResponse({ ...build, id: 'private-build', status: 'SUCCESS',
        results: { images: [{ name: build.images[0], digest: 'sha256:' + 'a'.repeat(64) }] } });
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0,
      githubApp: { repositoryToken }, githubAppSourceBucket: 'private-source', githubArchiveFetch });
    const hooks = () => ({ submitted, buildId, stagedSource,
      saveIntent: async (source?: StagedBuildSource) => { submitted = true; stagedSource = source; },
      saveBuildId: async (id: string) => { buildId = id; } });

    const built = await adapter.build(input, log, hooks());
    expect(built.image).toContain('@sha256:');
    expect(repositoryToken).toHaveBeenCalledWith('101', '202', 'acme/api');
    await expect(adapter.build(input, log, hooks())).resolves.toEqual(built);
    build!.source.storageSource.generation = '1';
    await expect(adapter.build(input, log, hooks())).rejects.toThrow('does not match');
    repositoryToken.mockRejectedValueOnce(new Error('Repository access was revoked.'));
    await expect(adapter.build(input, log, hooks())).rejects.toThrow('access was revoked');
    expect(githubArchiveFetch).toHaveBeenCalledTimes(2);
    githubArchiveFetch.mockResolvedValueOnce(new Response(null, { status: 302,
      headers: { location: 'https://codeload.github.com.attacker.example/archive?token=archive-secret' } }));
    await expect(adapter.build(input, log)).rejects.toThrow('unexpected archive host');
    expect(githubArchiveFetch).toHaveBeenCalledTimes(3);
    expect(repositoryToken).toHaveBeenCalledTimes(5);
    expect(requests.filter(req => req.url.startsWith('https://storage.googleapis.com/upload/'))).toHaveLength(1);
    expect(requests.filter(req => req.method === 'POST' && req.url.endsWith('/builds'))).toHaveLength(1);
    expect(JSON.stringify({ requests, logs: log.mock.calls })).not.toMatch(/installation-secret|archive-secret|codeload/);
  });

  test.each([
    { resourceType: 'job', mask: 'template.template.containers', status: 412 },
  ] as const)('forwards the $resourceType etag and propagates HTTP $status', async ({ resourceType, mask, status }) => {
    const containers = [{ image: 'old:img', env: [{ name: 'KEEP', value: 'yes' }] }, { image: 'sidecar:img' }];
    const newImage = `us-docker.pkg.dev/demo/app/job@sha256:${'d'.repeat(64)}`;
    const updatedContainers = [{ ...containers[0], image: newImage }, containers[1]];
    const template = { template: { containers } };
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET') return jsonResponse({ etag: 'current-etag', template });
      return jsonResponse({ error: { message: 'Concurrent update' } }, status);
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });

    await expect(adapter.rollout({ ...baseExecution, resourceType }, newImage, async () => {}, { checkpoint: null, save: async () => {}, beforeMutation: async () => {} }))
      .rejects.toBeInstanceOf(JobRolloutRejected);
    const patches = requests.filter(req => req.method === 'PATCH');
    expect(patches).toHaveLength(1);
    // jobs.patch takes no update mask (Cloud Run rejects one): the whole Job is sent, only `mask` changed.
    expect(mask).toBe('template.template.containers');
    expect(patches[0].url).toMatch(new RegExp(`/${resourceType}s/api-svc$`));
    expect(patches[0].body).toMatchObject({
      etag: 'current-etag',
      template: { template: { containers: updatedContainers } },
    });
  });

  test.each([
    'timeout', 'lost PATCH response', 'checkpoint write failure', 'handle write failure',
    'terminal error with matching Job', 'terminal error with different image', 'unreadable Job', 'reconciling Job',
  ])('reconciles Job updates after %s', async scenario => {
    const image = 'us-docker.pkg.dev/demo/app/job@sha256:' + 'a'.repeat(64);
    const operationName = 'projects/demo/locations/us-central1/operations/update-job';
    let saved: JobRolloutCheckpoint | null = null;
    let patched = false;
    let restarted = false;
    const beforeMutation = vi.fn(async () => {});
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'PATCH') {
        expect(saved).toEqual({ image, etag: 'job-etag', submitted: true });
        patched = true;
        if (scenario === 'lost PATCH response') throw new Error('Connection lost');
        return jsonResponse({ name: operationName });
      }
      if (req.url.endsWith(operationName)) {
        if (scenario === 'timeout') return jsonResponse({ name: operationName, done: restarted });
        return jsonResponse({ done: true, error: { code: 13, message: 'Operation failed' } });
      }
      if (patched && scenario === 'unreadable Job') return jsonResponse({}, 503);
      const matched = patched && (restarted || ['lost PATCH response', 'terminal error with matching Job', 'reconciling Job'].includes(scenario));
      return jsonResponse({
        etag: 'job-etag',
        reconciling: patched && scenario === 'reconciling Job',
        terminalCondition: { state: 'CONDITION_SUCCEEDED' },
        template: { template: { containers: [{ image: matched ? image : 'old:image' }] } },
      });
    }));
    const adapter = () => new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0, maxPollAttempts: 1 });
    const roll = () => adapter().rollout({ ...baseExecution, resourceType: 'job' }, restarted ? `us-docker.pkg.dev/demo/app/job@sha256:${'9'.repeat(64)}` : image, async () => {}, {
      checkpoint: saved,
      beforeMutation,
      save: async checkpoint => {
        if ((scenario === 'checkpoint write failure' && checkpoint.submitted) ||
          (scenario === 'handle write failure' && checkpoint.operationName)) throw new Error('Write failed');
        saved = checkpoint;
      },
    });
    if (scenario === 'checkpoint write failure') {
      await expect(roll()).rejects.toThrow('Write failed');
      expect(patched).toBe(false);
      return;
    }
    if (scenario === 'terminal error with different image') {
      await expect(roll()).rejects.toBeInstanceOf(JobRolloutRejected);
    } else if (['lost PATCH response', 'terminal error with matching Job'].includes(scenario)) {
      await expect(roll()).resolves.toHaveProperty('revisionName');
    } else {
      await expect(roll()).rejects.toBeInstanceOf(JobRolloutPending);
      if (scenario === 'timeout' || scenario === 'handle write failure') {
        expect(saved).toEqual({ image, etag: 'job-etag', submitted: true,
          ...(scenario === 'timeout' ? { operationName } : {}) });
        restarted = true;
        await expect(roll()).resolves.toHaveProperty('revisionName');
        expect(requests.filter(req => req.url.endsWith(operationName))).toHaveLength(scenario === 'timeout' ? 2 : 0);
      }
    }
    expect(beforeMutation).toHaveBeenCalledOnce();
    expect(requests.filter(req => req.method === 'PATCH')).toHaveLength(1);
  });

  // A real image deploy to a Job (no commit) logged 'Updated Cloud Run Job "zz-job" (zz-job-).'
  test('a Job image deploy without a commit names the update by the image digest', async () => {
    const image = 'docker.io/library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028';
    let current = 'us-docker.pkg.dev/cloudrun/container/job@sha256:' + 'b'.repeat(64);
    const { fetchImpl } = createMockFetch(withUserAuth(req => {
      if (req.method === 'PATCH') {
        current = image;
        return jsonResponse({ name: 'projects/p/locations/europe-west1/operations/o', done: true });
      }
      return jsonResponse({ etag: 'job-etag', terminalCondition: { state: 'CONDITION_SUCCEEDED' }, template: { template: { containers: [{ image: current }] } } });
    }));
    const lines: string[] = [];
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    await expect(adapter.rollout({ ...baseExecution, resourceType: 'job', commitSha: '' }, image, async line => { lines.push(line); }, {
      checkpoint: null, save: async () => {}, beforeMutation: async () => {},
    })).resolves.toEqual({ revisionName: 'api-svc-5b0da975' });
    expect(lines.at(-1)).toBe('Updated Cloud Run Job "api-svc" (api-svc-5b0da975).\n');
  });

  test('a Job image deploy refuses an image that is not pinned by digest, before asking Cloud Run anything', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(() => jsonResponse({})));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    for (const image of ['docker.io/library/busybox:1.37', 'busybox@sha256:' + '5'.repeat(64), 'ghcr.io/a/b@sha256:' + '5'.repeat(64)]) {
      await expect(adapter.rollout({ ...baseExecution, resourceType: 'job', commitSha: '' }, image, async () => {}, {
        checkpoint: null, save: async () => {}, beforeMutation: async () => {},
      })).rejects.toThrow('Enter an image pinned by digest');
    }
    expect(requests.filter(request => request.url.includes('run.googleapis.com'))).toEqual([]);
  });

  test.each([
    { automatic: false, loseResponse: false },
    { automatic: true, loseResponse: false },
    { automatic: false, loseResponse: true },
  ])('pins traffic before staging and recovers a lost response ($automatic, $loseResponse)', async ({ automatic, loseResponse }) => {
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'a'.repeat(64);
    const previous = { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'api-svc-previous', percent: 85 };
    const latest = { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 15, tag: 'current' };
    const preview = { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'api-svc-preview', percent: 0, tag: 'preview' };
    const pinnedLatest = { ...latest, ...{ type: previous.type, revision: 'api-svc-ready' } };
    let traffic: unknown[] = [previous, latest, preview];
    let trafficStatuses: unknown[] = [previous, { ...latest, revision: 'api-svc-ready' }, preview];
    let etag = 0;
    const containers = [{
      image: 'old:img', env: [{ name: 'KEEP', value: 'yes' }],
      resources: { limits: { cpu: '1', memory: '512Mi' }, cpuIdle: true },
    }, { image: 'sidecar:img' }];
    let revisionName = '';
    let checkpoint: import('../packages/core/src/deployments').ServiceRolloutCheckpoint | null = null;
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET' && req.url.endsWith('/services/api-svc')) {
        return jsonResponse({ traffic, trafficStatuses, etag: String(etag), latestReadyRevision: revisionName || 'api-svc-ready', template: { containers } });
      }
      if (req.method === 'GET' && req.url.includes('/revisions/')) {
        if (revisionName && req.url.endsWith('/' + revisionName)) {
          return jsonResponse({ containers: [{ image }], conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }] });
        }
        return jsonResponse({ error: { message: 'Missing' } }, 404);
      }
      const body = req.body as { etag: string; template?: { revision: string }; traffic?: unknown[] };
      expect(body.etag).toBe(String(etag++));
      if (req.url.endsWith('updateMask=traffic')) {
        expect(checkpoint).toMatchObject({ submitted: true, phase: revisionName ? 'promote' : 'pin' });
        traffic = trafficStatuses = body.traffic!;
      } else {
        expect(traffic).toEqual([previous, pinnedLatest, preview]);
        expect(checkpoint).toMatchObject({ phase: 'stage', submitted: true });
        expect(body.template).toMatchObject({ containers: [{ ...containers[0], image }, containers[1]] });
        // The candidate revision keeps request-based CPU instead of falling back to always-allocated CPU.
        expect((body.template as unknown as { containers: { resources?: unknown }[] }).containers[0].resources)
          .toEqual({ limits: { cpu: '1', memory: '512Mi' }, cpuIdle: true });
        revisionName = body.template!.revision;
        if (loseResponse) return jsonResponse({ error: { message: 'Connection interrupted' } }, 503);
      }
      return jsonResponse({ done: true });
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    const run = () => adapter.rolloutService(baseExecution, image, async () => {}, {
      checkpoint, save: async state => { checkpoint = state; }, allowPromotion: async () => automatic,
    });
    if (loseResponse) await expect(run()).rejects.toThrow('Connection interrupted');
    const result = await run();
    expect(result).toEqual({ revisionName: expect.stringMatching(/^api-svc-[a-f0-9]{13}$/), promoted: automatic });
    const patches = requests.filter(req => req.method === 'PATCH');
    expect(patches.map(req => req.url.split('=').at(-1))).toEqual([
      'traffic', 'template.revision,template.containers', ...(automatic ? ['traffic'] : []),
    ]);
    expect(traffic).toEqual(automatic ? [
      { revision: revisionName, type: previous.type, percent: 100 },
      { ...pinnedLatest, percent: 0 }, preview,
    ] : [previous, pinnedLatest, preview]);
  });

  test('preserves exact approved tagged traffic when Cloud Run coalesces effective allocations', async () => {
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'a'.repeat(64);
    const revisionType = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';
    const first = { type: revisionType, revision: 'api-svc-prior', percent: 100 };
    const tagged = { ...first, percent: 0, tag: 'prior' };
    let candidate = '';
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET' && req.url.endsWith('/services/api-svc')) {
        return jsonResponse({
          traffic: [first, tagged], trafficStatuses: [{ ...tagged, percent: 100 }],
          latestReadyRevision: candidate || first.revision,
          etag: candidate ? 'stage-verified' : 'before-stage', template: { containers: [{ image: 'old:image' }] },
        });
      }
      if (req.method === 'PATCH' && req.url.endsWith('updateMask=template.revision,template.containers')) {
        candidate = (req.body as { template: { revision: string } }).template.revision;
        return jsonResponse({ done: true });
      }
      if (req.method === 'GET' && req.url.includes('/revisions/')) {
        return candidate
          ? jsonResponse({ conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }], containers: [{ image }] })
          : jsonResponse({}, 404);
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    }));
    const save = vi.fn(async (_checkpoint: import('../packages/core/src/deployments').ServiceRolloutCheckpoint) => {});
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    await expect(adapter.rolloutService(baseExecution, image, async () => {}, {
      checkpoint: null, save, allowPromotion: async () => false,
    })).resolves.toMatchObject({ promoted: false });
    expect(save.mock.calls[0][0].baseline).toEqual([
      { ...first, type: 'revision' }, { ...tagged, type: 'revision' },
    ]);
    expect(requests.filter(request => request.method === 'PATCH')).toHaveLength(1);
  });

  // Measured on real Cloud Run (europe-west1): the template set to docker.io/library/nginx@<index digest>
  // stays as set on the service, while the revision made from it reports Google's mirror and the digest
  // of the linux/amd64 image inside that index.
  describe('a Docker Hub image, which Cloud Run reports as its mirror', () => {
    const indexDigest = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
    const amd64Digest = 'sha256:fafd5f55296511cd0f1c991efa0cb85f323449bf643f3b6d760c6542f020d6e5';
    const image = `docker.io/library/nginx@${indexDigest}`;
    const revisionType = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';

    function cloudRun(options: { reported: (candidate: string) => string; templateImage?: (set: string) => string; registry?: unknown[] }) {
      let traffic: unknown[] = [{ type: revisionType, revision: 'api-svc-00001-ps8', percent: 100 }];
      let template: { revision?: string; containers: { name?: string; image: string }[] } = {
        revision: 'api-svc-00001-ps8', containers: [{ name: 'hello-1', image: 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'b'.repeat(64) }],
      };
      let etag = 0;
      const google = withUserAuth(req => {
        if (req.method === 'GET' && req.url.endsWith('/services/api-svc')) {
          return jsonResponse({ traffic, trafficStatuses: traffic, etag: String(etag), latestReadyRevision: template.revision, template });
        }
        if (req.method === 'GET' && req.url.includes('/revisions/')) {
          const name = req.url.split('/revisions/')[1];
          if (name !== template.revision) return jsonResponse({ error: { code: 404, status: 'NOT_FOUND' } }, 404);
          return jsonResponse({
            containers: [{ name: 'nginx-1', image: options.reported(name) }],
            conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }, { type: 'ContainerReady', state: 'CONDITION_SUCCEEDED' }],
          });
        }
        if (req.method === 'PATCH') {
          etag++;
          const body = req.body as { template?: typeof template; traffic?: unknown[] };
          if (body.traffic) traffic = body.traffic;
          if (body.template) {
            template = { revision: body.template.revision, containers: body.template.containers.map(container =>
              ({ ...container, image: options.templateImage ? options.templateImage(container.image) : container.image })) };
          }
          return jsonResponse({ done: true });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });
      return createMockFetch(req => {
        if (!/^https:\/\/(auth|registry-1)\.docker\.io\//.test(req.url)) return google(req);
        // Docker Hub, asked only once the template moved on (answers as measured: an anonymous token, then the index).
        // It never gets the Google token.
        expect(req.headers.get('authorization') ?? '').not.toContain(USER_TOKEN);
        if (options.registry && req.url.startsWith('https://auth.docker.io/token')) return jsonResponse({ token: 'anonymous-pull-token' });
        if (options.registry && req.url === `https://registry-1.docker.io/v2/library/nginx/manifests/${indexDigest}`) {
          return jsonResponse({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: options.registry });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });
    }

    test('once the template moved on (a console deploy meanwhile), the candidate is verified only when Docker Hub lists its digest in the image', async () => {
      const console = () => `docker.io/library/nginx@sha256:${'c'.repeat(64)}`;
      const listed = [
        { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: amd64Digest, platform: { architecture: 'amd64', os: 'linux' } },
        { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'e'.repeat(64)}`, platform: { architecture: 'arm64', os: 'linux', variant: 'v8' } },
      ];
      const run = async (registry: unknown[], reported: string) => {
        const { fetchImpl } = cloudRun({ reported: () => reported, templateImage: console, registry });
        const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
        let checkpoint: import('../packages/core/src/deployments').ServiceRolloutCheckpoint | null = null;
        return adapter.rolloutService(baseExecution, image, async () => {}, {
          checkpoint, save: async state => { checkpoint = state; }, allowPromotion: async () => false,
        });
      };
      await expect(run(listed, `mirror.gcr.io/library/nginx@${amd64Digest}`)).resolves.toMatchObject({ promoted: false });
      // The arm64 image, or a digest the index does not list, is not this deployment's image.
      await expect(run(listed, `mirror.gcr.io/library/nginx@sha256:${'e'.repeat(64)}`)).rejects.toThrow('Cloud Run has not verified the requested rollout state.');
      await expect(run(listed, `mirror.gcr.io/library/nginx@sha256:${'f'.repeat(64)}`)).rejects.toThrow('Cloud Run has not verified the requested rollout state.');
    });

    test('the candidate is verified and promoted while the template that made it holds the image', async () => {
      const { fetchImpl } = cloudRun({ reported: () => `mirror.gcr.io/library/nginx@${amd64Digest}` });
      let checkpoint: import('../packages/core/src/deployments').ServiceRolloutCheckpoint | null = null;
      const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
      await expect(adapter.rolloutService(baseExecution, image, async () => {}, {
        checkpoint, save: async state => { checkpoint = state; }, allowPromotion: async () => true,
      })).resolves.toEqual({ revisionName: expect.stringMatching(/^api-svc-[a-f0-9]{13}$/), promoted: true });
    });

    test('an Artifact Registry image index: the revision reports the same repository with its linux/amd64 digest', async () => {
      const ar = 'europe-west1-docker.pkg.dev/example-project/app/nginx';
      const { fetchImpl } = cloudRun({ reported: () => `${ar}@${amd64Digest}` });
      const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
      let checkpoint: import('../packages/core/src/deployments').ServiceRolloutCheckpoint | null = null;
      await expect(adapter.rolloutService(baseExecution, `${ar}@${indexDigest}`, async () => {}, {
        checkpoint, save: async state => { checkpoint = state; }, allowPromotion: async () => true,
      })).resolves.toMatchObject({ promoted: true });
    });

    test('another repository in the mirror, or a template that holds another image, is not verified', async () => {
      for (const options of [
        { reported: () => `mirror.gcr.io/library/httpd@${amd64Digest}` },
        { reported: () => `mirror.gcr.io/library/nginx@${amd64Digest}`, templateImage: () => `docker.io/library/nginx@sha256:${'c'.repeat(64)}` },
      ]) {
        const { fetchImpl } = cloudRun(options);
        const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
        let checkpoint: import('../packages/core/src/deployments').ServiceRolloutCheckpoint | null = null;
        await expect(adapter.rolloutService(baseExecution, image, async () => {}, {
          checkpoint, save: async state => { checkpoint = state; }, allowPromotion: async () => true,
        })).rejects.toThrow('Cloud Run has not verified the requested rollout state.');
      }
    });
  });

  test('fails before submitting when candidate verification is denied', async () => {
    const baseline = [{ type: 'revision' as const, revision: 'api-svc-previous', percent: 100 }];
    const traffic = baseline.map(allocation => ({ ...allocation, type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' }));
    const save = vi.fn(async () => {});
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET' && req.url.endsWith('/services/api-svc')) {
        return jsonResponse({ etag: 'before-stage', traffic, trafficStatuses: traffic, template: { containers: [{ image: 'old:img' }] } });
      }
      if (req.method === 'GET' && req.url.includes('/revisions/')) {
        return jsonResponse({ error: { message: 'Revision read denied' } }, 403);
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    }));
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'a'.repeat(64);
    await expect(adapter.rolloutService(baseExecution, image, async () => {}, {
      checkpoint: { phase: 'stage', etag: 'before-stage', baseline },
      save,
      allowPromotion: async () => false,
    })).rejects.toMatchObject({ name: 'GcpApiError', status: 403 });
    expect(save).not.toHaveBeenCalled();
    expect(requests.filter(req => req.method === 'PATCH')).toHaveLength(0);
  });

  test('polls a recorded candidate rollout before blocking a new promotion after GitHub access is revoked', async () => {
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'a'.repeat(64);
    const baseline = [{ type: 'revision' as const, revision: 'api-svc-previous', percent: 100 }];
    const traffic = baseline.map(allocation => ({ ...allocation, type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' }));
    const operationName = 'projects/soldeck-demo-proj/locations/europe-west1/operations/stage';
    let settled = false;
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET' && req.url.endsWith('/services/api-svc')) {
        return jsonResponse({ traffic, trafficStatuses: traffic, etag: settled ? 'after-stage' : 'before-stage',
          latestReadyRevision: baseline[0].revision, template: { containers: [{ image: 'old:img' }] } });
      }
      if (req.method === 'GET' && req.url.includes('/revisions/')) {
        return settled ? jsonResponse({ containers: [{ image }], conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }] })
          : jsonResponse({ error: { message: 'Missing' } }, 404);
      }
      if (req.method === 'GET' && req.url.endsWith(operationName)) {
        settled = true;
        return jsonResponse({ done: true });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    }));
    const beforeMutation = vi.fn(async () => {
      expect(settled).toBe(true);
      throw new Error('GitHub repository access was revoked.');
    });
    const save = vi.fn(async () => {});
    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    await expect(adapter.rolloutService(baseExecution, image, async () => {}, {
      checkpoint: { phase: 'stage', etag: 'before-stage', baseline, submitted: true, operationName },
      beforeMutation, save, allowPromotion: async () => true,
    })).rejects.toThrow('GitHub repository access was revoked.');
    expect(requests.filter(req => req.url.endsWith(operationName))).toHaveLength(1);
    expect(requests.filter(req => req.method === 'PATCH')).toHaveLength(0);
    expect(beforeMutation).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledExactlyOnceWith({ phase: 'promote', etag: 'after-stage', baseline });
  });

  test('throws GcpApiError when Cloud Build fails', async () => {
    const { fetchImpl } = createMockFetch(
      withUserAuth(req => {
        if (req.method === 'POST' && req.url.endsWith('/builds')) {
          return jsonResponse({ metadata: { build: { id: 'bld-fail', status: 'FAILURE', statusDetail: 'Dockerfile syntax error' } } });
        }
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpDeploymentExecutionAdapter({ fetchImpl, pollIntervalMs: 0 });
    await expect(adapter.build(baseExecution, async () => {})).rejects.toThrow(GcpApiError);
  });
});

describe('GcpDay2OperationsAdapter', () => {
  test('promotes an external read replica once, resumes from its handle, and rejects changed topology', async () => {
    let master = 'primary';
    let managed = false;
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET' && req.url.endsWith('/instances/reader')) {
        return jsonResponse({
          instanceType: 'READ_REPLICA_INSTANCE', masterInstanceName: master,
          settings: { userLabels: managed ? { 'managed-by': 'soldeck' } : {} },
        });
      }
      if (req.method === 'POST' && req.url.endsWith('/promoteReplica')) {
        return jsonResponse({ name: 'promotion', status: 'PENDING' });
      }
      if (req.method === 'GET' && req.url.endsWith('/operations/promotion')) {
        return jsonResponse({ name: 'promotion', status: 'DONE' });
      }
      throw new Error('Unexpected request: ' + req.url);
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    const input = {
      operationId: 'op', organizationId: 'org', ownership: 'external', databaseId: 'db',
      nativeName: 'reader', projectId: 'soldeck-demo-proj', region: 'europe-west1',
      operationType: 'db_promote_replica', masterInstanceName: 'primary',
    } as const;
    await expect(adapter.inspectExternalReplica(input.projectId, input.nativeName)).resolves.toBe('primary');
    await adapter.executeDatabaseOperation(input, createTestExecutionContext(adapter).context);
    master = 'new-primary';
    await expect(adapter.executeDatabaseOperation(input, createTestExecutionContext(adapter).context)).rejects.toThrow('changed');
    const resume = createTestExecutionContext(adapter, {
      primary: { handle: { projectId: input.projectId, operationName: 'promotion' } },
    });
    await adapter.executeDatabaseOperation(input, resume.context);
    managed = true;
    await expect(adapter.inspectExternalReplica(input.projectId, input.nativeName)).rejects.toThrow('external');
    expect(requests.filter(r => r.method === 'POST' && r.url.endsWith('/promoteReplica'))).toHaveLength(1);
  });

  test('runs Cloud Run Job with args override and fetches execution logs', async () => {
    const { fetchImpl, requests } = createMockFetch(
      withUserAuth(req => {
        if (req.method === 'POST' && req.url.endsWith('/jobs/nightly-etl:run')) {
          return jsonResponse({
            name: 'projects/soldeck-demo-proj/locations/europe-west1/operations/op-job',
            done: true,
            response: {
              name: 'projects/soldeck-demo-proj/locations/europe-west1/jobs/nightly-etl/executions/nightly-etl-run42',
              succeededCount: 1,
              failedCount: 0,
            },
          });
        }
        if (req.url === 'https://logging.googleapis.com/v2/entries:list') {
          return jsonResponse({
            entries: [{ timestamp: '2026-11-25T11:00:00Z', severity: 'INFO', textPayload: 'Processed 500 rows' }],
          });
        }
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0 });
    const result = await adapter.runJob({
      operationId: 'op-1',
      organizationId: 'org-1',
      ownership: 'external',
      resourceId: 'ext-job-1',
      nativeName: 'nightly-etl',
      projectId: 'soldeck-demo-proj',
      region: 'europe-west1',
      args: ['--dry-run', '--limit=500'],
    });

    expect(result.exitCode).toBe(0);
    expect(result.executionName).toBe('nightly-etl-run42');
    expect(result.logs).toContain('[INFO] Processed 500 rows');
    const runReq = requests.find(r => r.url.endsWith(':run'));
    expect(runReq?.body).toEqual({
      overrides: { containerOverrides: [{ args: ['--dry-run', '--limit=500'] }] },
    });
  });

  function createTestExecutionContext(
    adapter: GcpDay2OperationsAdapter,
    seedSteps: Partial<Record<CloudSqlStepKey, {
      handle?: CloudSqlOperationHandle;
      done?: Extract<CloudSqlOperationSnapshot, { status: 'DONE' }>;
    }>> = {},
  ) {
    const steps = new Map<CloudSqlStepKey, {
      handle?: CloudSqlOperationHandle;
      done?: Extract<CloudSqlOperationSnapshot, { status: 'DONE' }>;
    }>();
    for (const [key, value] of Object.entries(seedSteps)) {
      if (value) steps.set(key as CloudSqlStepKey, { ...value });
    }
    const events: string[] = [];
    const progress: Array<{ resultPatch: Record<string, unknown>; logs: readonly string[] }> = [];

    const context: DurableDatabaseExecutionContext = {
      async ensureTemporaryBucketGrant(grant) {
        const { uniformBucketLevelAccess, hasUnconditionalGrant } = await adapter.inspectBucketTransferGrant(grant);
        if (!uniformBucketLevelAccess) throw new InvalidOperationError('Enable uniform bucket-level access.');
        if (!hasUnconditionalGrant) {
          await adapter.ensureOwnedBucketTransferGrant(grant, 'test-condition', 'resource.name.startsWith("projects/_/buckets/backups")');
        }
      },
      async runCloudSqlStep(key, submission) {
        const existing = steps.get(key);
        if (existing?.done) {
          events.push(`cached:${key}`);
          if (existing.done.errors.length > 0) {
            throw new CloudSqlTerminalOperationError(
              existing.done.errors[0].message,
              existing.done.errors,
              existing.done.handle,
            );
          }
          return existing.done;
        }
        let handle = existing?.handle;
        if (!handle) {
          if (submission.prepare) {
            events.push(`prepare:${key}`);
            await submission.prepare();
          }
          events.push(`submit:${key}`);
          handle = await submission.submit();
          events.push(`persisted:${key}:${handle.projectId}/${handle.operationName}`);
          steps.set(key, { handle });
        } else {
          events.push(`resume:${key}:${handle.projectId}/${handle.operationName}`);
        }
        events.push(`poll:${key}:${handle.projectId}/${handle.operationName}`);
        const snapshot = await adapter.getCloudSqlOperation(handle);
        if (snapshot.status !== 'DONE') {
          throw new OperationDeferredError('Cloud SQL operation is still running.', {
            state: 'polling',
            providerOperation: handle,
          });
        }
        steps.set(key, { handle, done: snapshot });
        if (snapshot.errors.length > 0) {
          throw new CloudSqlTerminalOperationError(
            snapshot.errors[0].message,
            snapshot.errors,
            snapshot.handle,
          );
        }
        return snapshot;
      },
      async recordProgress(resultPatch, logs) {
        events.push(`progress:${Object.keys(resultPatch).sort().join(',')}`);
        progress.push({ resultPatch, logs });
      },
    };

    return { context, steps, events, progress };
  }

  function readyNetworkHandler(projectId: string, networkName: string, options: {
    connectionNetworkRef?: string;
    projectNumber?: string;
    peeringState?: string;
    reservedPeeringRanges?: string[];
  } = {}) {
    const peeringName = 'servicenetworking-googleapis-com';
    const expectedRef = options.connectionNetworkRef ?? `projects/${projectId}/global/networks/${networkName}`;
    return (req: RecordedRequest): Response | undefined => {
      if (req.method === 'GET' && req.url.endsWith(`/projects/${projectId}/global/networks/${networkName}`)) {
        return jsonResponse({
          name: networkName,
          selfLink: `https://www.googleapis.com/compute/v1/projects/${projectId}/global/networks/${networkName}`,
          peerings: [{ name: peeringName, state: options.peeringState ?? 'ACTIVE' }],
        });
      }
      if (req.method === 'GET' && req.url.includes('servicenetworking.googleapis.com/v1/services/servicenetworking.googleapis.com/connections')) {
        return jsonResponse({
          connections: [{
            network: expectedRef,
            peering: peeringName,
            reservedPeeringRanges: options.reservedPeeringRanges ?? [networkName],
          }],
        });
      }
      if (options.projectNumber && req.method === 'GET' && req.url.endsWith(`cloudresourcemanager.googleapis.com/v1/projects/${projectId}`)) {
        return jsonResponse({ projectNumber: options.projectNumber });
      }
      return undefined;
    };
  }

  const backupInput = {
    operationId: 'op-exact',
    organizationId: 'org-1',
    ownership: 'managed' as const,
    databaseId: 'db-1',
    nativeName: 'main-pg',
    projectId: 'soldeck-demo-proj',
    region: 'europe-west1',
  };
  const marker = 'Soldeck on-demand backup (op-exact)';
  const matchingBackup = { id: '9007199254740993', status: 'SUCCESSFUL', description: marker };

  test('identifies the exact marker on a later page after a deferred visibility retry without resubmitting', async () => {
    let listAttempts = 0;
    let postCount = 0;
    const { fetchImpl } = createMockFetch(withUserAuth(req => {
      if (req.method === 'POST') {
        postCount += 1;
        expect(req.body).toEqual({ description: marker });
        return jsonResponse({ name: 'operation-name', status: 'PENDING' });
      }
      if (req.method === 'GET' && req.url.endsWith('/operations/operation-name')) {
        return jsonResponse({ name: 'operation-name', status: 'DONE' });
      }
      const pageToken = new URL(req.url).searchParams.get('pageToken');
      if (!pageToken) {
        listAttempts++;
        return jsonResponse({
          items: [{ ...matchingBackup, id: '42', description: 'Unrelated (op-exact)' }],
          nextPageToken: '+ second/page',
        });
      }
      expect(pageToken).toBe('+ second/page');
      return jsonResponse({ items: listAttempts === 1 ? [] : [matchingBackup] });
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0, maxPollAttempts: 2 });
    const runner = createTestExecutionContext(adapter);

    // First pass: primary completes, backup not yet visible -> defers postprocessing.
    await expect(adapter.createDatabaseBackup(backupInput, runner.context)).rejects.toThrow(OperationDeferredError);
    // Second pass: resumes cached DONE primary step without re-POSTing, finds exact backup on page 2.
    await expect(adapter.createDatabaseBackup(backupInput, runner.context)).resolves.toMatchObject({ externalBackupId: matchingBackup.id });
    expect(postCount).toBe(1);
    expect(listAttempts).toBe(2);
    expect(runner.events).toContain('persisted:primary:soldeck-demo-proj/operation-name');
    expect(runner.events.indexOf('persisted:primary:soldeck-demo-proj/operation-name')).toBeLessThan(
      runner.events.indexOf('poll:primary:soldeck-demo-proj/operation-name'),
    );
  });

  test.each([
    ['multiple matches', { items: [matchingBackup, { ...matchingBackup, id: '22' }] }, OperationSubmissionUnknownError, /Multiple/],
    ['malformed ID', { items: [{ ...matchingBackup, id: '23e2' }] }, InvalidOperationError, /ID is invalid/],
    ['unsafe numeric ID', { items: [{ ...matchingBackup, id: Number(matchingBackup.id) }] }, InvalidOperationError, /ID is invalid/],
    ['failed run', { items: [{ ...matchingBackup, status: 'FAILED' }] }, InvalidOperationError, /status FAILED/],
    ['pagination cycle', { items: [], nextPageToken: 'cycle' }, InvalidOperationError, /pagination cycle/],
  ] as const)('rejects backup identification with %s', async (_case, listing, ErrorClass, pattern) => {
    const { fetchImpl } = createMockFetch(withUserAuth(req => {
      if (req.method === 'POST') return jsonResponse({ name: 'operation-name', status: 'PENDING' });
      if (req.url.endsWith('/operations/operation-name')) return jsonResponse({ name: 'operation-name', status: 'DONE' });
      return jsonResponse(listing);
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0, maxPollAttempts: 2 });
    const { context } = createTestExecutionContext(adapter);
    const result = adapter.createDatabaseBackup(backupInput, context);
    await expect(result).rejects.toThrow(ErrorClass);
    await expect(result).rejects.toThrow(pattern);
    await expect(result).rejects.toThrow(/op-exact.*main-pg.*Inspect Cloud SQL backup history/);
  });

  test('defers backup postprocessing when marker is not yet visible or run is still pending', async () => {
    for (const listing of [
      { items: [{ ...matchingBackup, description: 'op-exact' }] },
      { items: [{ ...matchingBackup, status: 'RUNNING' }] },
    ]) {
      const { fetchImpl } = createMockFetch(withUserAuth(req => {
        if (req.method === 'POST') return jsonResponse({ name: 'operation-name', status: 'PENDING' });
        if (req.url.endsWith('/operations/operation-name')) return jsonResponse({ name: 'operation-name', status: 'DONE' });
        return jsonResponse(listing);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0 });
      const { context } = createTestExecutionContext(adapter);
      await expect(adapter.createDatabaseBackup(backupInput, context)).rejects.toThrow(OperationDeferredError);
    }
  });

  test.each(['EXPIRED', 'FAILED', 'missing'])('does not submit a restore when the source run is %s', async status => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(() => jsonResponse({
      items: status === 'missing' ? [] : [{ ...matchingBackup, status }],
    })));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    const { context } = createTestExecutionContext(adapter);
    await expect(adapter.restoreDatabaseBackup({
      operationId: 'restore', organizationId: 'org-1', targetEnvironmentId: 'env-1',
      targetEnvironmentName: 'staging', targetDatabaseId: 'db-2', targetNativeName: 'staging-pg',
      projectId: 'soldeck-staging-proj', region: 'europe-west1', backupId: 'record-1',
      sourceProjectId: backupInput.projectId, sourceNativeName: backupInput.nativeName,
      externalBackupId: matchingBackup.id,
    }, context)).rejects.toThrow(/unavailable or unsuccessful/);
    expect(requests.some(req => req.url.endsWith('/restoreBackup'))).toBe(false);
  });

  describe('deleteDatabaseBackup', () => {
    const deleteInput = {
      operationId: 'op-del-1', organizationId: 'org-1', ownership: 'managed' as const, databaseId: 'db-1',
      nativeName: 'main-pg', projectId: 'soldeck-demo-proj', externalBackupId: '1732531200000',
    };
    const runUrl = '/projects/soldeck-demo-proj/instances/main-pg/backupRuns/1732531200000';

    test('reads the backup run, issues backupRuns.delete and waits for the Cloud SQL operation', async () => {
      let polls = 0;
      const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
        if (req.method === 'GET' && req.url.endsWith(runUrl)) {
          return jsonResponse({ id: '1732531200000', instance: 'main-pg', type: 'ON_DEMAND', status: 'SUCCESSFUL' });
        }
        if (req.method === 'DELETE' && req.url.endsWith(runUrl)) return jsonResponse({ name: 'sql-op-del', status: 'PENDING' });
        if (req.method === 'GET' && req.url.endsWith('/projects/soldeck-demo-proj/operations/sql-op-del')) {
          polls += 1;
          return jsonResponse({ name: 'sql-op-del', status: polls > 1 ? 'DONE' : 'RUNNING' });
        }
        return jsonResponse({ error: { message: 'unexpected' } }, 500);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0 });
      const runner = createTestExecutionContext(adapter);
      await expect(adapter.deleteDatabaseBackup(deleteInput, runner.context)).rejects.toThrow(OperationDeferredError);
      await expect(adapter.deleteDatabaseBackup(deleteInput, runner.context)).resolves.toEqual({
        alreadyDeleted: false, logs: [expect.stringContaining('Deleted on-demand Cloud SQL backup 1732531200000')],
      });
      const sqlRequests = requests.filter(req => req.url.startsWith('https://sqladmin.googleapis.com/'));
      expect(sqlRequests.map(req => `${req.method} ${new URL(req.url).pathname}`)).toEqual([
        `GET /v1${runUrl}`,
        `DELETE /v1${runUrl}`,
        'GET /v1/projects/soldeck-demo-proj/operations/sql-op-del',
        'GET /v1/projects/soldeck-demo-proj/operations/sql-op-del',
      ]);
      expect(runner.events).toEqual([
        'prepare:primary', 'submit:primary', 'persisted:primary:soldeck-demo-proj/sql-op-del',
        'poll:primary:soldeck-demo-proj/sql-op-del',
        'resume:primary:soldeck-demo-proj/sql-op-del', 'poll:primary:soldeck-demo-proj/sql-op-del',
      ]);
    });

    test.each([['AUTOMATED'], [undefined], ['UNKNOWN']])('refuses a backup run of type %s without sending DELETE', async type => {
      const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
        if (req.method === 'GET' && req.url.endsWith(runUrl)) {
          return jsonResponse({ id: '1732531200000', instance: 'main-pg', status: 'SUCCESSFUL', ...(type ? { type } : {}) });
        }
        return jsonResponse({ name: 'sql-op-del', status: 'DONE' });
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const { context } = createTestExecutionContext(adapter);
      await expect(adapter.deleteDatabaseBackup(deleteInput, context)).rejects.toThrow('Only on-demand backups can be deleted');
      expect(requests.some(req => req.method === 'DELETE')).toBe(false);
    });

    test('listDatabaseBackups reports missing or blank backup type as UNKNOWN instead of ON_DEMAND', async () => {
      const { fetchImpl } = createMockFetch(withUserAuth(req => {
        if (req.method === 'GET' && req.url.endsWith('/instances/main-pg/backupRuns')) {
          return jsonResponse({
            items: [
              { id: '101', status: 'SUCCESSFUL' },
              { id: '102', status: 'SUCCESSFUL', type: '   ' },
              { id: '103', status: 'SUCCESSFUL', type: 'AUTOMATED' },
              { id: '104', status: 'SUCCESSFUL', type: 'ON_DEMAND' },
            ],
          });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const listed = await adapter.listDatabaseBackups('soldeck-demo-proj', 'main-pg');
      expect(listed.map(item => [item.id, item.type])).toEqual([
        ['101', 'UNKNOWN'],
        ['102', 'UNKNOWN'],
        ['103', 'AUTOMATED'],
        ['104', 'ON_DEMAND'],
      ]);
    });

    test('refuses a backup run that belongs to another instance', async () => {
      const { fetchImpl, requests } = createMockFetch(withUserAuth(() =>
        jsonResponse({ id: '1732531200000', instance: 'other-pg', type: 'ON_DEMAND', status: 'SUCCESSFUL' })));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const { context } = createTestExecutionContext(adapter);
      await expect(adapter.deleteDatabaseBackup(deleteInput, context)).rejects.toThrow(InvalidOperationError);
      expect(requests.some(req => req.method === 'DELETE')).toBe(false);
    });

    test.each(['GET', 'DELETE'])('finishes as already deleted when %s returns 404', async notFoundOn => {
      const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
        if (req.method === notFoundOn && req.url.endsWith(runUrl)) {
          return jsonResponse({ error: { code: 404, message: 'The backup run does not exist.' } }, 404);
        }
        if (req.method === 'GET' && req.url.endsWith(runUrl)) {
          return jsonResponse({ id: '1732531200000', instance: 'main-pg', type: 'ON_DEMAND', status: 'SUCCESSFUL' });
        }
        return jsonResponse({ error: { message: 'unexpected' } }, 500);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const { context } = createTestExecutionContext(adapter);
      await expect(adapter.deleteDatabaseBackup(deleteInput, context)).resolves.toEqual({
        alreadyDeleted: true, logs: [expect.stringContaining('no longer exists')],
      });
      expect(requests.filter(req => req.method === 'DELETE')).toHaveLength(notFoundOn === 'DELETE' ? 1 : 0);
    });

    test('a denied DELETE fails with a submission rejection', async () => {
      const { fetchImpl } = createMockFetch(withUserAuth(req => {
        if (req.method === 'GET' && req.url.endsWith(runUrl)) {
          return jsonResponse({ id: '1732531200000', instance: 'main-pg', type: 'ON_DEMAND', status: 'SUCCESSFUL' });
        }
        return jsonResponse({ error: { code: 403, message: 'Permission cloudsql.backupRuns.delete denied.' } }, 403);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const { context } = createTestExecutionContext(adapter);
      await expect(adapter.deleteDatabaseBackup(deleteInput, context)).rejects.toThrow(CloudSqlSubmissionRejectedError);
    });

    test('a terminal Cloud SQL error fails the delete', async () => {
      const { fetchImpl } = createMockFetch(withUserAuth(req => {
        if (req.method === 'GET' && req.url.endsWith(runUrl)) {
          return jsonResponse({ id: '1732531200000', instance: 'main-pg', type: 'ON_DEMAND', status: 'SUCCESSFUL' });
        }
        if (req.method === 'DELETE') return jsonResponse({ name: 'sql-op-del', status: 'PENDING' });
        return jsonResponse({ name: 'sql-op-del', status: 'DONE', error: { errors: [{ code: 'INTERNAL_ERROR', message: 'boom' }] } });
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const { context } = createTestExecutionContext(adapter);
      await expect(adapter.deleteDatabaseBackup(deleteInput, context)).rejects.toThrow(CloudSqlTerminalOperationError);
    });
  });

  test('triggers and lists Cloud SQL backups, restores backup, and clones database with durable steps and network preflight', async () => {
    let sqlOpPoll = 0;
    let cloneLabelsCleaned = false;
    const targetNetwork = readyNetworkHandler('soldeck-staging-proj', 'soldeck-92bf76527467dba9c32c');
    const { fetchImpl, requests } = createMockFetch(
      withUserAuth(req => {
        const net = targetNetwork(req);
        if (net) return net;
        if (req.method === 'POST' && req.url.endsWith('/instances/main-pg/backupRuns')) {
          return jsonResponse({ name: 'sql-op-bkp', status: 'RUNNING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/operations/sql-op-bkp')) {
          sqlOpPoll += 1;
          return jsonResponse({ name: 'sql-op-bkp', status: sqlOpPoll >= 1 ? 'DONE' : 'RUNNING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/instances/main-pg/backupRuns')) {
          return jsonResponse({
            items: [
              {
                id: '1732531200000',
                status: 'SUCCESSFUL',
                type: 'ON_DEMAND',
                description: 'Soldeck on-demand backup (op-bkp-1)',
              },
            ],
          });
        }
        if (req.method === 'POST' && req.url.endsWith('/projects/soldeck-staging-proj/instances/staging-pg/restoreBackup')) {
          return jsonResponse({ name: 'sql-op-restore', status: 'RUNNING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/projects/soldeck-staging-proj/operations/sql-op-restore')) {
          return jsonResponse({ name: 'sql-op-restore', status: 'DONE', endTime: '2026-11-25T12:00:00Z' });
        }
        if (req.method === 'POST' && req.url.endsWith('/instances/main-pg/clone')) {
          return jsonResponse({ name: 'sql-op-clone', status: 'RUNNING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/projects/soldeck-demo-proj/operations/sql-op-clone')) {
          return jsonResponse({ name: 'sql-op-clone', status: 'DONE', endTime: '2026-11-25T12:05:00Z' });
        }
        if (req.url.endsWith('/projects/soldeck-staging-proj/instances/staging-pg')) {
          if (req.method === 'GET') {
            return jsonResponse({
              settings: {
                userLabels: cloneLabelsCleaned
                  ? { owner: 'orders' }
                  : { 'managed-by': 'soldeck', 'soldeck-org': 'org-1', 'soldeck-env': 'env-prod', owner: 'orders' },
              },
            });
          }
          if (req.method === 'PATCH') {
            cloneLabelsCleaned = true;
            return jsonResponse({ name: 'sql-op-labels', status: 'RUNNING' });
          }
        }
        if (req.method === 'GET' && req.url.endsWith('/projects/soldeck-staging-proj/operations/sql-op-labels')) {
          return jsonResponse({ name: 'sql-op-labels', status: 'DONE' });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      }),
    );

    const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0 });

    const backup = await adapter.createDatabaseBackup({
      operationId: 'op-bkp-1',
      organizationId: 'org-1',
      ownership: 'managed',
      databaseId: 'db-1',
      nativeName: 'main-pg',
      projectId: 'soldeck-demo-proj',
      region: 'europe-west1',
    }, createTestExecutionContext(adapter).context);
    expect(backup.externalBackupId).toBe('1732531200000');

    const listed = await adapter.listDatabaseBackups('soldeck-demo-proj', 'main-pg');
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe('1732531200000');
    expect(listed[0].type).toBe('ON_DEMAND');

    const restored = await adapter.restoreDatabaseBackup({
      operationId: 'op-rst-1',
      organizationId: 'org-1',
      targetEnvironmentId: 'env-staging',
      targetEnvironmentName: 'staging',
      targetDatabaseId: 'db-1',
      targetNativeName: 'staging-pg',
      projectId: 'soldeck-staging-proj',
      sourceProjectId: 'soldeck-demo-proj',
      sourceNativeName: 'main-pg',
      region: 'europe-west1',
      backupId: 'bkp-record-1',
      externalBackupId: '1732531200000',
    }, createTestExecutionContext(adapter).context);
    expect(restored.restoredAt).toBe('2026-11-25T12:00:00Z');
    const restoreReq = requests.find(r => r.url.endsWith('/restoreBackup'));
    expect(restoreReq?.url).toContain('/projects/soldeck-staging-proj/instances/staging-pg/');
    expect(restoreReq?.body).toEqual({
      restoreBackupContext: {
        backupRunId: '1732531200000',
        project: 'soldeck-demo-proj',
        instanceId: 'main-pg',
      },
    });

    const cloneRunner = createTestExecutionContext(adapter);
    const cloned = await adapter.cloneDatabase({
      operationId: 'op-cln-1',
      organizationId: 'org-1',
      sourceOwnership: 'external',
      sourceEnvironmentId: null,
      sourceDatabaseId: 'db-src',
      sourceNativeName: 'main-pg',
      sourceProjectId: 'soldeck-demo-proj',
      sourceRegion: 'europe-west1',
      targetEnvironmentId: 'env-staging',
      targetEnvironmentName: 'staging',
      targetDatabaseId: 'db-dst',
      targetNativeName: 'staging-pg',
      targetProjectId: 'soldeck-staging-proj',
      targetRegion: 'europe-west1',
    }, cloneRunner.context);
    expect(cloned).toMatchObject({
      created: true,
      clonedAt: '2026-11-25T12:05:00Z',
      ownershipLabelCleanup: 'succeeded',
      warnings: [],
    });
    expect(cloneRunner.progress[0]?.resultPatch).toMatchObject({
      created: true,
      targetProjectId: 'soldeck-staging-proj',
      targetInstanceName: 'staging-pg',
      ownershipLabelCleanup: 'pending',
    });
    expect(cloneRunner.steps.get('primary')?.handle).toEqual({
      projectId: 'soldeck-demo-proj',
      operationName: 'sql-op-clone',
    });
    expect(cloneRunner.steps.get('clone_label_cleanup')?.handle).toEqual({
      projectId: 'soldeck-staging-proj',
      operationName: 'sql-op-labels',
    });
    const cloneReq = requests.find(r => r.url.endsWith('/clone'));
    expect(cloneReq?.body).toEqual({
      cloneContext: {
        destinationInstanceName: 'staging-pg',
        destinationProject: 'soldeck-staging-proj',
        destinationNetwork: 'projects/soldeck-staging-proj/global/networks/soldeck-92bf76527467dba9c32c',
      },
    });
    expect(requests.find(req => req.url.endsWith('/instances/staging-pg') && req.method === 'PATCH')?.body)
      .toEqual({ settings: { userLabels: { 'managed-by': null, 'soldeck-env': null, 'soldeck-org': null, 'soldeck-install': null } } });
  });

  const databaseOperation = {
    operationId: 'op-db-1',
    organizationId: 'org-1',
    ownership: 'managed' as const,
    databaseId: 'db-1',
    nativeName: 'main-pg',
    projectId: 'soldeck-demo-proj',
    region: 'europe-west1',
  };

  test('starts, stops, restarts, and fails over Cloud SQL instances', async () => {
    let settings: { availabilityType: string; settingsVersion?: string; activationPolicy?: string } = { availabilityType: 'ZONAL' };
    let state = 'RUNNABLE';
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url.endsWith('/instances/main-pg') && req.method === 'GET') return jsonResponse({ state, settings });
      if (req.url.endsWith('/operations/sql-op') && req.method === 'GET') return jsonResponse({ name: 'sql-op', status: 'DONE' });
      return jsonResponse({ name: 'sql-op', status: 'PENDING' });
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    await adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_start' }, createTestExecutionContext(adapter).context);
    await adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_stop' }, createTestExecutionContext(adapter).context);
    await adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_restart' }, createTestExecutionContext(adapter).context);

    await expect(adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_failover' }, createTestExecutionContext(adapter).context))
      .rejects.toThrow('regional high-availability');
    settings = { availabilityType: 'REGIONAL' };
    await expect(adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_failover' }, createTestExecutionContext(adapter).context))
      .rejects.toThrow('settings version');
    expect(requests.some(req => req.url.endsWith('/failover'))).toBe(false);

    settings.settingsVersion = '9007199254740993';
    settings.activationPolicy = 'NEVER';
    await expect(adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_failover' }, createTestExecutionContext(adapter).context))
      .rejects.toThrow('Start the Cloud SQL instance');
    settings.activationPolicy = 'ALWAYS';
    state = 'MAINTENANCE';
    await expect(adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_failover' }, createTestExecutionContext(adapter).context))
      .rejects.toThrow('RUNNABLE');
    expect(requests.filter(req => req.method === 'POST' && req.url.endsWith('/failover'))).toHaveLength(0);

    state = 'RUNNABLE';
    await adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_failover' }, createTestExecutionContext(adapter).context);
    expect(requests.filter(req => req.method === 'PATCH').map(req => req.body)).toEqual([
      { settings: { activationPolicy: 'ALWAYS' } },
      { settings: { activationPolicy: 'NEVER' } },
    ]);
    expect(requests.find(req => req.url.endsWith('/restart'))?.method).toBe('POST');
    expect(requests.find(req => req.url.endsWith('/failover'))?.body).toEqual({
      failoverContext: { settingsVersion: '9007199254740993' },
    });
  });

  test('exports and imports through bucket IAM without disturbing existing grants', async () => {
    const conditionalBinding = {
      role: 'roles/storage.objectCreator', members: ['serviceAccount:existing@example.com'],
      condition: { title: 'prefix-only', expression: 'resource.name.startsWith("exports")' },
    };
    const otherBinding = { role: 'roles/storage.objectAdmin', members: ['user:owner@example.com'] };
    const member = 'serviceAccount:sql-instance@example.com';
    let policy = { etag: 'initial', version: 3, bindings: [conditionalBinding, otherBinding] };
    let needsRetry = true;
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url.includes('?fields=projectNumber') || req.url.includes('cloudresourcemanager.googleapis.com/v1/projects/')) {
        return jsonResponse({ projectNumber: '123456', iamConfiguration: { uniformBucketLevelAccess: { enabled: true } } });
      }
      if (req.url.endsWith('/instances/main-pg')) {
        return jsonResponse({ serviceAccountEmailAddress: 'sql-instance@example.com' });
      }
      if (req.url.endsWith('/iam?optionsRequestedPolicyVersion=3')) return jsonResponse(policy);
      if (req.url.endsWith('/iam') && req.method === 'PUT') {
        expect(req.body).toMatchObject({ etag: policy.etag, version: 3 });
        if (needsRetry) {
          needsRetry = false;
          policy = { ...policy, etag: 'changed' };
          return jsonResponse({ error: { message: 'Concurrent update' } }, 412);
        }
        policy = req.body as typeof policy;
        return jsonResponse(policy);
      }
      if (req.url.endsWith('/operations/sql-op') && req.method === 'GET') {
        return jsonResponse({ name: 'sql-op', status: 'DONE' });
      }
      return jsonResponse({ name: 'sql-op', status: 'PENDING' });
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    await adapter.executeDatabaseOperation({
      ...databaseOperation, operationType: 'db_export', gsUri: 'gs://backups/orders.csv', databaseName: 'orders',
      fileType: 'CSV', tableName: 'public.orders',
    }, createTestExecutionContext(adapter).context);
    await adapter.executeDatabaseOperation({
      ...databaseOperation, operationType: 'db_export', gsUri: 'gs://backups/orders.sql', databaseName: 'orders',
      fileType: 'SQL',
    }, createTestExecutionContext(adapter).context);
    await adapter.executeDatabaseOperation({
      ...databaseOperation, operationType: 'db_import', gsUri: 'gs://backups/orders.sql', databaseName: 'orders',
      fileType: 'SQL',
    }, createTestExecutionContext(adapter).context);
    expect(requests.filter(req => req.method === 'PUT')).toHaveLength(3);
    expect(policy.bindings).toEqual([
      conditionalBinding, otherBinding,
      { role: 'roles/storage.objectCreator', members: [member],
        condition: { title: 'test-condition', expression: 'resource.name.startsWith("projects/_/buckets/backups")' } },
      { role: 'roles/storage.objectViewer', members: [member],
        condition: { title: 'test-condition', expression: 'resource.name.startsWith("projects/_/buckets/backups")' } },
    ]);
    expect(requests.filter(req => req.url.endsWith('/export')).map(req => req.body)).toEqual([
      {
        exportContext: {
          uri: 'gs://backups/orders.csv', fileType: 'CSV', databases: ['orders'],
          csvExportOptions: { selectQuery: 'SELECT * FROM "public"."orders"' },
        },
      },
      { exportContext: { uri: 'gs://backups/orders.sql', fileType: 'SQL', databases: ['orders'] } },
    ]);
    expect(requests.find(req => req.url.endsWith('/import'))?.body).toEqual({
      importContext: { uri: 'gs://backups/orders.sql', fileType: 'SQL', database: 'orders' },
    });
  });

  test('reports missing bucket IAM permissions without echoing provider details', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url.endsWith('/instances/main-pg')) {
        return jsonResponse({ serviceAccountEmailAddress: 'sql-instance@example.com' });
      }
      return jsonResponse({ error: { message: 'private-data-from-gcp' } }, 403);
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    await expect(adapter.executeDatabaseOperation({
      ...databaseOperation, operationType: 'db_import', gsUri: 'gs://backups/orders.sql', databaseName: 'orders',
      fileType: 'SQL',
    }, createTestExecutionContext(adapter).context)).rejects.toThrow(/^Could not grant roles\/storage\.objectViewer to the Cloud SQL instance service account on the source bucket "backups"\./);
    expect(requests.some(req => req.url.endsWith('/import'))).toBe(false);
  });

  test('rejects a cross-project transfer bucket before granting IAM or exporting', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.url.endsWith('/instances/main-pg')) return jsonResponse({ serviceAccountEmailAddress: 'sql@example.com' });
      return jsonResponse({ projectNumber: req.url.includes('storage.googleapis.com') ? '999' : '123' });
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    await expect(adapter.executeDatabaseOperation({
      ...databaseOperation, operationType: 'db_export', gsUri: 'gs://other-project/data.sql',
      databaseName: 'orders', fileType: 'SQL',
    }, createTestExecutionContext(adapter).context)).rejects.toThrow('bucket in the database Cloud Project');
    expect(requests.some(req => req.url.includes('/iam?') || req.url.endsWith('/iam') || req.url.endsWith('/export'))).toBe(false);
  });

  test('keeps Cloud SQL operation error details out of results', async () => {
    const { fetchImpl } = createMockFetch(withUserAuth(req => {
      if (req.method === 'POST') return jsonResponse({ name: 'sql-op', status: 'PENDING' });
      return jsonResponse({
        name: 'sql-op', status: 'DONE', error: { errors: [{ code: 'INTERNAL', message: 'private-data-from-gcp' }] },
      });
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
    await expect(adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_restart' }, createTestExecutionContext(adapter).context))
      .rejects.toThrow('Cloud SQL restart failed.');
    await expect(adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_restart' }, createTestExecutionContext(adapter).context))
      .rejects.not.toThrow('private-data-from-gcp');
  });

  test('resumed durable steps skip preflight and mutation callbacks across operations', async () => {
    const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
      if (req.method === 'GET' && req.url.endsWith('/projects/soldeck-staging-proj/operations/existing-restore-op')) {
        return jsonResponse({ name: 'existing-restore-op', status: 'DONE', endTime: '2026-11-27T15:00:00Z' });
      }
      if (req.method === 'GET' && req.url.endsWith('/projects/soldeck-demo-proj/operations/existing-failover-op')) {
        return jsonResponse({ name: 'existing-failover-op', status: 'DONE' });
      }
      throw new Error(`Preflight or mutation should not be called on resume: ${req.method} ${req.url}`);
    }));
    const adapter = new GcpDay2OperationsAdapter({ fetchImpl });

    // Resumed restore skips backupRuns preflight and POST /restoreBackup.
    const restoreRunner = createTestExecutionContext(adapter, {
      primary: { handle: { projectId: 'soldeck-staging-proj', operationName: 'existing-restore-op' } },
    });
    const restored = await adapter.restoreDatabaseBackup({
      operationId: 'op-rst-resume',
      organizationId: 'org-1',
      targetEnvironmentId: 'env-staging',
      targetEnvironmentName: 'staging',
      targetDatabaseId: 'db-2',
      targetNativeName: 'staging-pg',
      projectId: 'soldeck-staging-proj',
      sourceProjectId: 'soldeck-demo-proj',
      sourceNativeName: 'main-pg',
      region: 'europe-west1',
      backupId: 'bkp-1',
      externalBackupId: '123456',
    }, restoreRunner.context);
    expect(restored.restoredAt).toBe('2026-11-27T15:00:00Z');
    expect(restoreRunner.events).toEqual([
      'resume:primary:soldeck-staging-proj/existing-restore-op',
      'poll:primary:soldeck-staging-proj/existing-restore-op',
    ]);

    // Resumed failover skips instance settings lookup and POST /failover.
    const failoverRunner = createTestExecutionContext(adapter, {
      primary: { handle: { projectId: 'soldeck-demo-proj', operationName: 'existing-failover-op' } },
    });
    await adapter.executeDatabaseOperation({ ...databaseOperation, operationType: 'db_failover' }, failoverRunner.context);
    expect(
      requests.filter(r => r.method === 'POST' || r.method === 'PATCH'),
    ).toHaveLength(0);
  });

  test('distinguishes uncertain submission outcomes from definitive rejections', async () => {
    // 1. Transport loss -> OperationSubmissionUnknownError
    const transportAdapter = new GcpDay2OperationsAdapter({
      fetchImpl: async () => { throw new TypeError('socket hang up'); },
    });
    await expect(
      transportAdapter.executeDatabaseOperation(
        { ...databaseOperation, operationType: 'db_restart' },
        createTestExecutionContext(transportAdapter).context,
      ),
    ).rejects.toThrow(OperationSubmissionUnknownError);

    // 2. Malformed accepted 200 response missing operation name -> OperationSubmissionUnknownError
    const malformedAdapter = new GcpDay2OperationsAdapter({
      fetchImpl: createMockFetch(withUserAuth(() => jsonResponse({ status: 'RUNNING' }))).fetchImpl,
    });
    await expect(
      malformedAdapter.executeDatabaseOperation(
        { ...databaseOperation, operationType: 'db_restart' },
        createTestExecutionContext(malformedAdapter).context,
      ),
    ).rejects.toThrow(OperationSubmissionUnknownError);

    // 3. Definitive 409 / 403 rejection -> CloudSqlSubmissionRejectedError
    for (const status of [409, 403]) {
      const rejectedAdapter = new GcpDay2OperationsAdapter({
        fetchImpl: createMockFetch(withUserAuth(() => jsonResponse({ error: { message: 'rejected' } }, status))).fetchImpl,
      });
      await expect(
        rejectedAdapter.executeDatabaseOperation(
          { ...databaseOperation, operationType: 'db_restart' },
          createTestExecutionContext(rejectedAdapter).context,
        ),
      ).rejects.toThrow(CloudSqlSubmissionRejectedError);
    }
  });

  test('clone enforces region match, VPC/PSA preflight, all 4 network topologies, and separates cleanup warnings from clone creation', async () => {
    const baseClone = {
      operationId: 'op-cln-matrix',
      organizationId: 'org-1',
      sourceOwnership: 'managed' as const,
      sourceEnvironmentId: 'env-staging',
      sourceDatabaseId: 'db-src',
      sourceNativeName: 'main-pg',
      sourceProjectId: 'soldeck-staging-proj',
      sourceRegion: 'europe-west1',
      targetEnvironmentId: 'env-staging',
      targetEnvironmentName: 'staging',
      targetDatabaseId: 'db-dst',
      targetNativeName: 'clone-pg',
      targetProjectId: 'soldeck-staging-proj',
      targetRegion: 'europe-west1',
    };
    const envStagingNet = 'soldeck-92bf76527467dba9c32c';

    // 1. Region mismatch rejects before any HTTP call.
    const unusedFetch = vi.fn<GcpFetch>();
    const regionAdapter = new GcpDay2OperationsAdapter({ fetchImpl: unusedFetch });
    await expect(
      regionAdapter.cloneDatabase({ ...baseClone, targetRegion: 'us-central1' }, createTestExecutionContext(regionAdapter).context),
    ).rejects.toThrow(/Cross-region Cloud SQL cloning/);
    expect(unusedFetch).not.toHaveBeenCalled();

    // 2. Missing VPC network, missing PSA connection, inactive peering, and permission denial all reject before POST /clone.
    for (const [label, handler, pattern] of [
      [
        'missing network',
        (req: RecordedRequest) => req.url.includes('/global/networks/') ? jsonResponse({}, 404) : jsonResponse({}),
        /Target environment networking is not ready/,
      ],
      [
        'missing PSA',
        (req: RecordedRequest) => {
          if (req.url.includes('/global/networks/')) {
            return jsonResponse({ name: envStagingNet, peerings: [{ name: 'servicenetworking-googleapis-com', state: 'ACTIVE' }] });
          }
          return jsonResponse({ connections: [] });
        },
        /Target environment networking is not ready/,
      ],
      [
        'inactive peering',
        (req: RecordedRequest) => readyNetworkHandler('soldeck-staging-proj', envStagingNet, { peeringState: 'INACTIVE' })(req) ?? jsonResponse({}),
        /Target environment networking is not ready/,
      ],
      [
        'permission denial',
        () => jsonResponse({ error: { message: 'denied' } }, 403),
        /refused it for your Google account/,
      ],
      [
        'project-number lookup permission denial',
        (req: RecordedRequest) => {
          if (req.url.includes('cloudresourcemanager.googleapis.com/v1/projects/')) {
            return jsonResponse({ error: { message: 'denied' } }, 403);
          }
          return readyNetworkHandler('soldeck-staging-proj', envStagingNet, {
            connectionNetworkRef: `projects/999888777/global/networks/${envStagingNet}`,
          })(req) ?? jsonResponse({});
        },
        /refused it for your Google account/,
      ],
    ] as const) {
      const { fetchImpl, requests } = createMockFetch(withUserAuth(handler));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      await expect(
        adapter.cloneDatabase({ ...baseClone, sourceEnvironmentId: 'env-other' }, createTestExecutionContext(adapter).context),
        label,
      ).rejects.toThrow(pattern);
      expect(requests.some(r => r.url.endsWith('/clone'))).toBe(false);
    }

    // 3. Same-project/same-env managed clone preserves source network (omits destinationNetwork & destinationProject) and normalizes project number.
    {
      const net = readyNetworkHandler('soldeck-staging-proj', envStagingNet, {
        connectionNetworkRef: `projects/999888777/global/networks/${envStagingNet}`,
        projectNumber: '999888777',
      });
      const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
        const netRes = net(req);
        if (netRes) return netRes;
        if (req.url.endsWith('/getLatestRecoveryTime')) {
          return jsonResponse({ earliestRecoveryTime: '2024-01-01T00:00:00Z', latestRecoveryTime: '2024-01-02T00:00:00Z' });
        }
        if (req.method === 'GET' && req.url.endsWith('/instances/main-pg')) {
          return jsonResponse({ settings: { backupConfiguration: { pointInTimeRecoveryEnabled: true }, ipConfiguration: { privateNetwork: `projects/999888777/global/networks/${envStagingNet}` } } });
        }
        if (req.method === 'POST' && req.url.endsWith('/instances/main-pg/clone')) {
          return jsonResponse({ name: 'op-same-env', status: 'PENDING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/operations/op-same-env')) {
          return jsonResponse({ name: 'op-same-env', status: 'DONE' });
        }
        if (req.method === 'GET' && req.url.endsWith('/instances/clone-pg')) {
          return jsonResponse({ settings: { userLabels: { owner: 'app' } } });
        }
        throw new Error(`Unexpected: ${req.method} ${req.url}`);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const pointInTime = '2024-01-01T00:00:00.123456789Z';
      const res = await adapter.cloneDatabase({ ...baseClone, pointInTime }, createTestExecutionContext(adapter).context);
      expect(res).toMatchObject({ created: true, pointInTime, ownershipLabelCleanup: 'not_needed', warnings: [] });
      expect(requests.find(r => r.url.endsWith('/clone'))?.body).toEqual({
        cloneContext: { destinationInstanceName: 'clone-pg', pointInTime },
      });
      const resume = createTestExecutionContext(adapter, {
        primary: { handle: { projectId: baseClone.sourceProjectId, operationName: 'op-same-env' } },
      });
      await expect(adapter.cloneDatabase({ ...baseClone, pointInTime }, resume.context))
        .resolves.toMatchObject({ pointInTime });
      expect(requests.filter(r => r.url.endsWith('/getLatestRecoveryTime'))).toHaveLength(1);
      expect(requests.filter(r => r.url.endsWith('/clone'))).toHaveLength(1);
    }

    // 4. Same-project/different-env clone supplies destinationNetwork and omits destinationProject.
    {
      const net = readyNetworkHandler('soldeck-staging-proj', envStagingNet);
      const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
        const netRes = net(req);
        if (netRes) return netRes;
        if (req.url.endsWith('/getLatestRecoveryTime')) {
          return jsonResponse({ earliestRecoveryTime: '2024-01-01T00:00:00Z', latestRecoveryTime: '2024-01-02T00:00:00Z' });
        }
        if (req.url.endsWith('/instances/main-pg')) {
          return jsonResponse({ settings: { backupConfiguration: { pointInTimeRecoveryEnabled: true } } });
        }
        if (req.method === 'POST' && req.url.endsWith('/instances/main-pg/clone')) {
          return jsonResponse({ name: 'op-diff-env', status: 'PENDING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/operations/op-diff-env')) {
          return jsonResponse({ name: 'op-diff-env', status: 'DONE' });
        }
        if (req.method === 'GET' && req.url.endsWith('/instances/clone-pg')) {
          return jsonResponse({ settings: { userLabels: { 'managed-by': 'soldeck', owner: 'orders' } } });
        }
        if (req.method === 'PATCH' && req.url.endsWith('/instances/clone-pg')) {
          // Definitive cleanup failure must still return created: true with warning.
          return jsonResponse({ error: { message: 'forbidden' } }, 403);
        }
        throw new Error(`Unexpected: ${req.method} ${req.url}`);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const pointInTime = '2024-01-01T00:00:00.123456789Z';
      const res = await adapter.cloneDatabase(
        { ...baseClone, sourceEnvironmentId: 'env-other', pointInTime },
        createTestExecutionContext(adapter).context,
      );
      expect(requests.find(r => r.url.endsWith('/clone'))?.body).toEqual({
        cloneContext: {
          destinationInstanceName: 'clone-pg', pointInTime,
          destinationNetwork: `projects/soldeck-staging-proj/global/networks/${envStagingNet}`,
        },
      });
      expect(res).toMatchObject({
        created: true,
        ownershipLabelCleanup: 'failed',
        warnings: [expect.objectContaining({ code: 'CLONE_OWNERSHIP_LABEL_CLEANUP_FAILED' })],
      });
    }

    // 5. Uncertain cleanup submission (503) rethrows OperationSubmissionUnknownError after recording created: true.
    {
      const net = readyNetworkHandler('soldeck-staging-proj', envStagingNet);
      const { fetchImpl } = createMockFetch(withUserAuth(req => {
        const netRes = net(req);
        if (netRes) return netRes;
        if (req.method === 'POST' && req.url.endsWith('/instances/main-pg/clone')) {
          return jsonResponse({ name: 'op-uncertain-cleanup', status: 'PENDING' });
        }
        if (req.method === 'GET' && req.url.endsWith('/operations/op-uncertain-cleanup')) {
          return jsonResponse({ name: 'op-uncertain-cleanup', status: 'DONE' });
        }
        if (req.method === 'GET' && req.url.endsWith('/instances/clone-pg')) {
          return jsonResponse({ settings: { userLabels: { 'managed-by': 'soldeck' } } });
        }
        if (req.method === 'PATCH' && req.url.endsWith('/instances/clone-pg')) {
          return jsonResponse({ error: { message: 'transient' } }, 503);
        }
        throw new Error(`Unexpected: ${req.method} ${req.url}`);
      }));
      const adapter = new GcpDay2OperationsAdapter({ fetchImpl });
      const runner = createTestExecutionContext(adapter);
      await expect(
        adapter.cloneDatabase({ ...baseClone, sourceEnvironmentId: 'env-other' }, runner.context),
      ).rejects.toThrow(OperationSubmissionUnknownError);
      expect(runner.progress[0]?.resultPatch).toMatchObject({
        created: true,
        targetInstanceName: 'clone-pg',
        ownershipLabelCleanup: 'pending',
      });
    }
  });

  test('adds Secret Manager version with base64 payload and never leaks plaintext in errors or logs', async () => {
    const plaintext = 'super-secret-value-!@#987';
    const expectedBase64 = Buffer.from(plaintext, 'utf8').toString('base64');
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { fetchImpl, requests } = createMockFetch(
        withUserAuth(req => {
          if (req.method === 'POST' && req.url.endsWith('/secrets/api-key:addVersion')) {
            return jsonResponse({ name: 'projects/12345/secrets/api-key/versions/7' });
          }
          if (req.method === 'POST' && req.url.endsWith('/secrets/broken-key:addVersion')) {
            // Simulate an API error that echoes secret material back
            return jsonResponse(
              { error: { code: 400, message: `Invalid payload ${plaintext} (${expectedBase64})` } },
              400,
            );
          }
          throw new Error(`Unexpected request: ${req.method} ${req.url}`);
        }),
      );

      const adapter = new GcpDay2OperationsAdapter({ fetchImpl, pollIntervalMs: 0 });

      const extRes = await adapter.addExternalSecretVersion({
        organizationId: 'org-1',
        externalResourceId: 'ext-sec-1',
        nativeName: 'api-key',
        projectId: 'soldeck-demo-proj',
        secretValue: plaintext,
      });
      expect(extRes).toEqual({ version: '7' });

      const managedRes = await adapter.writeVersion(
        { organizationId: 'org-1', environmentId: 'env-1', projectId: 'soldeck-demo-proj', name: 'api-key' },
        plaintext,
      );
      expect(managedRes).toEqual({ version: '7' });

      const addVersionReqs = requests.filter(r => r.url.endsWith('/secrets/api-key:addVersion'));
      expect(addVersionReqs).toHaveLength(2);
      for (const req of addVersionReqs) {
        expect(req.body).toEqual({ payload: { data: expectedBase64 } });
      }

      // Verify zero plaintext or base64 leakage on error
      let caught: Error | undefined;
      try {
        await adapter.addExternalSecretVersion({
          organizationId: 'org-1',
          externalResourceId: 'ext-sec-2',
          nativeName: 'broken-key',
          projectId: 'soldeck-demo-proj',
          secretValue: plaintext,
        });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(GcpApiError);
      expect(caught?.message).not.toContain(plaintext);
      expect(caught?.message).not.toContain(expectedBase64);
      expect(caught?.message).toContain('[REDACTED]');

      expect(consoleSpy).not.toHaveBeenCalled();
      expect(consoleErrSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
      consoleErrSpy.mockRestore();
    }
  });
});

describe('GcpCloudAuditAdapter', () => {
  test('audits Cloud Target billable resources, separates Managed vs External, and flags orphans/drift', async () => {
    const { fetchImpl } = createMockFetch(
      withUserAuth(req => {
        if (req.url.includes('/locations/-/services')) {
          return jsonResponse({
            services: [
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/web-prod',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE, [SOLDECK_ENV_LABEL]: 'env-prod' },
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/orphan-svc',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE, [SOLDECK_ENV_LABEL]: 'env-deleted' },
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/external-svc',
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
            ],
          });
        }
        if (req.url.endsWith('/locations')) return jsonResponse({ locations: [{ locationId: 'europe-west1' }] });
        if (/\/locations\/[^/]+\/jobs/.test(req.url)) return jsonResponse({ jobs: [] });
        if (req.url.includes('/instances')) return jsonResponse({ items: [] });
        if (req.url.includes('/secrets')) return jsonResponse({ secrets: [] });
        if (req.url.includes('storage.googleapis.com')) return jsonResponse({ items: [] });
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpCloudAuditAdapter({ fetchImpl });
    const items = await adapter.auditCloudTarget({
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      projectId: 'soldeck-demo-proj',
      defaultRegion: 'europe-west1',
      managedResources: [
        { id: 'mr-1', environmentId: 'env-prod', resourceType: 'service', name: 'web-prod', status: 'active' },
        { id: 'mr-2', environmentId: 'env-prod', resourceType: 'database', name: 'missing-db', status: 'active' },
      ],
      externalResources: [],
    });

    const byName = new Map(items.map(item => [item.nativeName, item]));
    expect(byName.get('web-prod')).toMatchObject({
      ownership: 'managed',
      billable: true,
      driftOrOrphan: false,
      environmentId: 'env-prod',
    });
    expect(byName.get('orphan-svc')).toMatchObject({
      ownership: 'managed',
      billable: true,
      driftOrOrphan: true,
      environmentId: 'env-deleted',
    });
    expect(byName.get('external-svc')).toMatchObject({
      ownership: 'external',
      billable: true,
      driftOrOrphan: false,
      environmentId: null,
    });
    expect(byName.get('missing-db')).toMatchObject({
      ownership: 'managed',
      billable: false,
      driftOrOrphan: true,
      environmentId: 'env-prod',
    });
  });

  test('runs post-teardown Environment audit filtered by soldeck-env label', async () => {
    let leftoverExists = true;
    const { fetchImpl } = createMockFetch(
      withUserAuth(req => {
        if (req.url.includes('/locations/-/services')) {
          return jsonResponse({
            services: [
              ...(leftoverExists
                ? [
                    {
                      name: 'projects/soldeck-demo-proj/locations/europe-west1/services/preview-api',
                      labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE, [SOLDECK_ENV_LABEL]: 'env-teardown' },
                    },
                  ]
                : []),
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/prod-api',
                labels: { [SOLDECK_MANAGED_BY_LABEL]: SOLDECK_MANAGED_BY_VALUE, [SOLDECK_ENV_LABEL]: 'env-prod' },
              },
              {
                name: 'projects/soldeck-demo-proj/locations/europe-west1/services/external-api',
              },
            ],
          });
        }
        if (req.url.endsWith('/locations')) return jsonResponse({ locations: [{ locationId: 'europe-west1' }] });
        if (/\/locations\/[^/]+\/jobs/.test(req.url)) return jsonResponse({ jobs: [] });
        if (req.url.includes('/instances')) return jsonResponse({ items: [] });
        if (req.url.includes('/secrets')) return jsonResponse({ secrets: [] });
        if (req.url.includes('storage.googleapis.com')) return jsonResponse({ items: [] });
        throw new Error(`Unexpected request: ${req.url}`);
      }),
    );

    const adapter = new GcpCloudAuditAdapter({ fetchImpl });
    const ctx = {
      organizationId: 'org-1',
      environmentId: 'env-teardown',
      environmentName: 'preview-42',
      cloudTargetId: 'target-1',
      projectId: 'soldeck-demo-proj',
      region: 'europe-west1',
      destroyedResources: [{ id: 'mr-1', resourceType: 'service' as const, name: 'preview-api' }],
    };

    const withLeftover = await adapter.auditEnvironmentPostTeardown(ctx);
    expect(withLeftover).toHaveLength(1);
    expect(withLeftover[0]).toMatchObject({
      nativeName: 'preview-api',
      billable: true,
      driftOrOrphan: true,
      environmentId: 'env-teardown',
    });

    leftoverExists = false;
    const clean = await adapter.auditEnvironmentPostTeardown(ctx);
    expect(clean).toEqual([]);
  });
});

test.each(['MAINTENANCE', 'FAILED', 'SUSPENDED'])('database observation preserves %s despite a NEVER activation policy', async state => {
  const { fetchImpl } = createMockFetch(withUserAuth(req => {
    if (req.url.endsWith('/instances/main-pg')) return jsonResponse({ state, settings: {
      activationPolicy: 'NEVER', dataDiskSizeGb: '25', storageAutoResizeLimit: '50',
      backupConfiguration: { enabled: true, backupRetentionSettings: { retainedBackups: 3 } },
      databaseFlags: [{ name: 'max_connections', value: '150' }],
    } });
    return jsonResponse({ items: [], entries: [] });
  }));
  const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
  const result = await adapter.observeExternalResource(sampleTarget, {
    id: 'db-1', organizationId: 'org-1', cloudTargetId: 'target-1', projectId: sampleTarget.projectId,
    cloudTargetDisplayName: 'Demo', ownership: 'external', resourceType: 'database', nativeName: 'main-pg',
    region: 'europe-west1', status: 'healthy', metadata: {}, consoleUrl: '', lastSyncedAt: new Date().toISOString(),
  });
  expect(result.liveStatus).not.toBe('stopped');
  expect(result.databaseOverview).toMatchObject({ state, diskSizeGb: 25, diskAutoresizeLimitGb: 50,
    backupRetentionCount: 3, databaseFlags: [{ name: 'max_connections', value: '150' }] });
});

const serviceObservationResource: ExternalResource = {
  id: 'service-observation',
  organizationId: sampleTarget.organizationId,
  cloudTargetId: sampleTarget.id,
  projectId: sampleTarget.projectId,
  cloudTargetDisplayName: sampleTarget.displayName,
  ownership: 'external',
  resourceType: 'service',
  nativeName: 'example-api',
  region: 'europe-west1',
  status: 'healthy',
  metadata: {},
  consoleUrl: '',
  lastSyncedAt: '2026-11-25T09:00:00Z',
};

test.each([
  { policy: 403, disabled: false, expected: 'unknown' },
  { policy: 401, disabled: true, expected: 'anonymous_allowed' },
  { policy: 404, disabled: false, expected: 'unknown' },
  { policy: 'network', disabled: false, expected: 'unknown' },
  { policy: 'allUsers', disabled: false, expected: 'anonymous_allowed' },
  { policy: 'allAuthenticatedUsers', disabled: false, expected: 'unknown' },
  { policy: 'conditional', disabled: false, expected: 'unknown' },
  { policy: 'serviceInvoker', disabled: false, expected: 'anonymous_allowed' },
])('observes service configuration and revisions with IAM result $policy', async ({ policy, disabled, expected }) => {
  const name = 'projects/example/locations/europe-west1/services/example-api';
  const revision = 'example-api-00007';
  const revisionPath = `${name}/revisions/${revision}`;
  const condition = { type: 'Ready', state: 'CONDITION_SUCCEEDED', reason: 'Reason', message: 'Condition detail' };
  const { fetchImpl, requests } = createMockFetch(withUserAuth(req => {
    if (req.url.endsWith(':getIamPolicy?options.requestedPolicyVersion=3')) {
      if (typeof policy === 'number') return jsonResponse({}, policy);
      if (policy === 'network') throw new Error('Network failure');
      if (policy === 'conditional') {
        return jsonResponse({ bindings: [{ role: 'roles/run.invoker', members: ['allUsers'], condition: { expression: 'false' } }] });
      }
      if (policy === 'serviceInvoker') return jsonResponse({ bindings: [{ role: 'roles/run.servicesInvoker', members: ['allUsers'] }] });
      return jsonResponse({ bindings: [{ role: 'roles/run.invoker', members: [policy] }] });
    }
    if (req.url.endsWith('/services/example-api')) {
      return jsonResponse({
        name,
        uri: 'https://example-api.run.app',
        etag: 'service-etag',
        ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
        invokerIamDisabled: disabled,
        reconciling: true,
        latestReadyRevision: revisionPath,
        latestCreatedRevision: revisionPath,
        updateTime: '2026-11-25T10:00:00Z',
        conditions: [condition],
        traffic: [
          { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 },
          { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionPath, tag: 'preview' },
        ],
        trafficStatuses: [
          { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionPath, percent: 35, tag: 'live', uri: 'https://live.run.app' },
        ],
        template: {
          serviceAccount: 'service@example.iam.gserviceaccount.com',
          maxInstanceRequestConcurrency: 40,
          timeout: '120s',
          scaling: { minInstanceCount: 0, maxInstanceCount: 10 },
          containers: [{
            image: 'example:desired',
            resources: { limits: { cpu: '1', memory: '512Mi' } },
            ports: [{ containerPort: 8080 }],
            env: [
              { name: 'SETTING', value: 'never-return-this-value' },
              { name: 'AUTH', valueSource: { secretKeyRef: { secret: 'auth', version: 'latest' } } },
            ],
          }],
        },
      });
    }
    if (req.url.includes('/revisions?')) {
      return jsonResponse({
        revisions: [{ name: revisionPath, conditions: [condition], reconciling: false, containers: [{ image: 'example:actual' }] }],
        nextPageToken: 'next-token',
      });
    }
    if (req.url.includes('logging.googleapis.com')) {
      return jsonResponse({}, 403);
    }
    throw new Error(`Unexpected request: ${req.url}`);
  }));

  const result = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl }).observeExternalResource(
    sampleTarget,
    serviceObservationResource,
    { revisionsPageToken: 'cursor+/=', revisionsPageSize: 99, logRevisionName: revision },
  );

  expect(result.serviceOverview).toMatchObject({
    nativeResourceName: name,
    etag: 'service-etag',
    uri: 'https://example-api.run.app',
    ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
    reconciling: true,
    authentication: { state: expected, invokerIamDisabled: disabled },
    serviceAccount: 'service@example.iam.gserviceaccount.com',
    latestReadyRevision: revisionPath,
    latestCreatedRevision: revisionPath,
    conditions: [condition],
    cpu: '1',
    memory: '512Mi',
    port: 8080,
    concurrency: 40,
    timeout: '120s',
    minInstances: 0,
    maxInstances: 10,
    image: 'example:desired',
    envVarNames: ['SETTING'],
    secretRefs: [{ envName: 'AUTH', secret: 'auth', version: 'latest' }],
    desiredTraffic: [{ type: 'latest', percent: 100 }, { type: 'revision', revision, percent: 0, tag: 'preview' }],
    effectiveTraffic: [{ type: 'revision', revision, percent: 35, tag: 'live', uri: 'https://live.run.app' }],
  });
  expect(JSON.stringify(result)).not.toContain('never-return-this-value');
  expect(result.revisionsOrExecutions).toMatchObject([{
    id: revision,
    trafficPercent: 35,
    tags: ['live', 'preview'],
    tagUrls: ['https://live.run.app'],
    image: 'example:actual',
    reconciling: false,
    conditions: [condition],
  }]);
  expect(result.revisionsNextPageToken).toBe('next-token');
  expect(result.logFilterRevision).toBe(revision);
  expect(result.logs).toEqual([]);
  expect(result.logsUnavailableReason).toMatch(/Logging Viewer/);
  expect(requests.some(req => req.url.endsWith('/revisions?pageSize=50&pageToken=cursor%2B%2F%3D'))).toBe(true);
  expect(requests.find(req => req.url.includes('logging.googleapis.com'))?.body).toMatchObject({
    filter: expect.stringContaining(`AND resource.labels.revision_name="${revision}"`),
  });
});

test('rejects an invalid revision filter before making GCP requests', async () => {
  const fetchImpl = vi.fn<GcpFetch>();
  const adapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl });
  await expect(adapter.observeExternalResource(sampleTarget, serviceObservationResource, {
    logRevisionName: 'example" OR true',
  })).rejects.toThrow('Invalid revision name filter.');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('aborts an in-flight GcpCloudAuditAdapter scan when its lease signal aborts', async () => {
  const controller = new AbortController();
  const seenSignals: AbortSignal[] = [];
  const fetchImpl = vi.fn<GcpFetch>(async (_input, init) => {
    if (init?.signal) seenSignals.push(init.signal);
    return await new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true });
      if (seenSignals.length === 1) {
        controller.abort(new Error('Cloud audit worker lease lost.'));
      }
    });
  });

  const adapter = new GcpCloudAuditAdapter({ fetchImpl, accessToken: 'runtime-token-abc' });

  await expect(adapter.auditCloudTarget({
    organizationId: 'org-1',
    cloudTargetId: 'target-1',
    projectId: 'demo-project',
    defaultRegion: 'us-central1',
    managedResources: [],
    externalResources: [],
    signal: controller.signal,
  })).rejects.toThrow('Cloud audit worker lease lost.');

  expect(seenSignals.length).toBeGreaterThan(0);
  expect(seenSignals.every(sig => sig.aborted)).toBe(true);
});
