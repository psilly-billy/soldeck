import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { GET as observeManaged } from '../apps/web/src/app/api/environments/[id]/observe/route';
import { GET as observeExternal } from '../apps/web/src/app/api/external-resources/[id]/observe/route';
import { linkedRequest } from './access-cookie';

const environmentId = '10000000-0000-4000-8000-000000000002';
const resourceId = '10000000-0000-4000-8000-000000000003';
const cloudTargetId = '10000000-0000-4000-8000-000000000004';

const { query, getExternalResourcesRuntime, getRuntime, observe } = vi.hoisted(() => ({
  query: vi.fn(),
  getExternalResourcesRuntime: vi.fn(),
  getRuntime: vi.fn(),
  observe: vi.fn(),
}));

vi.mock('../apps/web/src/runtime', () => ({ getExternalResourcesRuntime, getRuntime }));

const endpoints = {
  managed(request: Request) {
    return observeManaged(request, { params: Promise.resolve({ id: environmentId }) });
  },
  external(request: Request) {
    return observeExternal(request, { params: Promise.resolve({ id: resourceId }) });
  },
};

function request(queryString: string, signal?: AbortSignal) {
  return linkedRequest(`http://127.0.0.1/api/observe?resourceId=${resourceId}&${queryString}`, { signal });
}

beforeEach(() => {
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  vi.resetAllMocks();
  getRuntime.mockResolvedValue({ pool: { query } });
  getExternalResourcesRuntime.mockResolvedValue({ observe });
});

afterEach(() => {
  vi.unstubAllEnvs();
  setGoogleSessionDependencies(null);
});

test.each(Object.entries(endpoints))('%s validates observation filters before accessing resources', async (_, get) => {
  for (const queryString of ['logRevisionName=', 'logRevisionName=rev%22', 'logRevisionName=rev%0A']) {
    const response = await get(request(queryString));
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Invalid revision name filter.' });
  }

  for (const pageSize of ['', '0', '51', '1.5', 'abc']) {
    const response = await get(request(`revisionsPageSize=${pageSize}`));
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  }
  expect(getRuntime).not.toHaveBeenCalled();
  expect(getExternalResourcesRuntime).not.toHaveBeenCalled();
});

const queryString = 'revisionsPageSize=50&revisionsPageToken=a%2B%2F%3D&logRevisionName=service-00001';

test('external observation forwards validated options to the organization-scoped service', async () => {
  observe.mockResolvedValue({ ownership: 'external' });
  const response = await endpoints.external(request(queryString));
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(getExternalResourcesRuntime).toHaveBeenCalledWith(expect.objectContaining({ organizationId: expect.any(String) }));
  expect(observe).toHaveBeenCalledWith(resourceId, expect.anything(), {
    revisionsPageSize: 50,
    revisionsPageToken: 'a+/=',
    logRevisionName: 'service-00001',
  });
});

test('managed observation forwards validated options and scopes its resource lookup', async () => {
  const fakeObserve = vi.spyOn(FakeExternalResourceDiscoveryAdapter.prototype, 'observeExternalResource');
  try {
    query.mockResolvedValue({
      rows: [{
        id: resourceId,
        resourceType: 'service',
        name: 'service',
        status: 'healthy',
        appliedSpec: {},
        consoleUrl: null,
        cloudTargetId,
        projectId: 'project-demo',
        displayName: 'Demo',
        region: 'europe-west1',
        targetStatus: 'connected',
        disconnectedAt: null,
      }],
    });
    const response = await endpoints.managed(request(queryString));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('mr.organization_id = $1'), [
      expect.any(String),
      environmentId,
      resourceId,
    ]);
    expect(fakeObserve).toHaveBeenCalledWith(expect.objectContaining({ id: cloudTargetId }), expect.objectContaining({ id: resourceId }), {
      revisionsPageSize: 50,
      revisionsPageToken: 'a+/=',
      logRevisionName: 'service-00001',
    });
    expect(await response.json()).toMatchObject({ ownership: 'managed', logFilterRevision: 'service-00001' });
  } finally {
    fakeObserve.mockRestore();
  }
});

test('both observe routes refuse a signed-out caller before validating query parameters', async () => {
  setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });

  for (const get of Object.values(endpoints)) {
    const response = await get(request('logRevisionName='));
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  }
});

test('external observation cancels before querying runtime when the request is already aborted', async () => {
  const response = await endpoints.external(request(queryString, AbortSignal.abort()));
  expect(response.status).toBe(499);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(getExternalResourcesRuntime).not.toHaveBeenCalled();
});
