import { afterEach, expect, test, vi } from 'vitest';
import { GcpServiceUsageAdapter } from '../packages/gcp/src/gcp-service-usage';

const projectId = 'example-project';
const serviceName = 'run.googleapis.com';
const operationName = 'operations/test-1';
const operationsUrl = 'https://serviceusage.googleapis.com/v1/operations/test-1';
const page = { services: [{ name: `projects/123/services/${serviceName}`, state: 'ENABLED', config: { title: 'Cloud Run' } }] };
const services = [{ serviceName, title: 'Cloud Run', state: 'ENABLED' }];

function setup() {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ projectNumber: '123' }));
  const adapter = new GcpServiceUsageAdapter({ getAccessToken: vi.fn(async () => 'token') }, fetcher);
  return { fetcher, adapter };
}

afterEach(() => vi.restoreAllMocks());

test('lists enabled services with fixed origins and reports complete when the last page has no token', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ ...page, nextPageToken: 'next / page' }));
  fetcher.mockResolvedValueOnce(Response.json({}));
  await expect(adapter.listEnabledServices(projectId)).resolves.toEqual({ services, complete: true });
  expect(fetcher.mock.calls[0][0]).toBe('https://cloudresourcemanager.googleapis.com/v1/projects/example-project');
  const url = new URL(String(fetcher.mock.calls[2][0]));
  expect(url.pathname).toBe('/v1/projects/123/services');
  expect(url.searchParams.get('filter')).toBe('state:ENABLED');
  expect(url.searchParams.get('pageSize')).toBe('200');
  expect(url.searchParams.get('pageToken')).toBe('next / page');
  expect(fetcher.mock.calls.every(([, options]) => options?.redirect === 'error')).toBe(true);
});

test.each([true, false])('does not claim completeness when pagination stops early (repeated token %s)', async repeated => {
  const { adapter, fetcher } = setup();
  for (let index = 0; index < 10; index++) {
    fetcher.mockResolvedValueOnce(Response.json({ ...page, nextPageToken: repeated ? 'repeat' : String(index) }));
  }
  await expect(adapter.listEnabledServices(projectId)).resolves.toEqual({ services, complete: false });
  expect(fetcher).toHaveBeenCalledTimes(repeated ? 3 : 11);
});

test('returns pages collected before the 15 second deadline', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ ...page, nextPageToken: 'more' }));
  fetcher.mockImplementationOnce(async () => { deadline.abort(); throw deadline.signal.reason; });
  await expect(adapter.listEnabledServices(projectId)).resolves.toEqual({ services, complete: false });
  expect(timeout).toHaveBeenCalledWith(15_000);
});

test('distinguishes a disabled Service Usage API from permission denial', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ error: {
    details: [{ reason: 'SERVICE_DISABLED', metadata: { service: 'serviceusage.googleapis.com' } }],
  } }, { status: 403 }));
  await expect(adapter.listEnabledServices(projectId)).rejects.toMatchObject({ code: 'service_usage_disabled', status: 409 });
  fetcher.mockResolvedValueOnce(Response.json({ projectNumber: '123' }));
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(adapter.listEnabledServices(projectId)).rejects.toMatchObject({ code: 'permission_denied', status: 403,
    details: { requiredPermission: 'serviceusage.services.list', recommendedRole: 'roles/serviceusage.serviceUsageViewer' },
  });
});

test('polls a valid operation to completion and treats malformed operation names as unknown', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ name: operationName }));
  fetcher.mockResolvedValueOnce(Response.json({ name: operationName, done: true }));
  await expect(adapter.enableService(projectId, serviceName)).resolves.toEqual({ status: 'succeeded' });
  expect(fetcher.mock.calls[1][1]).toMatchObject({ method: 'POST', body: '{}' });
  expect(fetcher.mock.calls[2][0]).toBe(operationsUrl);
  fetcher.mockResolvedValueOnce(Response.json({ projectNumber: '123' }));
  fetcher.mockResolvedValueOnce(Response.json({ name: 'operations/..' }));
  await expect(adapter.enableService(projectId, serviceName)).resolves.toEqual({ status: 'unknown' });
  expect(fetcher).toHaveBeenCalledTimes(5);
});

test('reports pending for a known unfinished operation and unknown for a lost dispatch response', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  const { adapter, fetcher } = setup();
  fetcher.mockImplementationOnce(async () => {
    deadline.abort();
    return Response.json({ name: operationName });
  });
  await expect(adapter.enableService(projectId, serviceName)).resolves.toEqual({ status: 'pending', operationName });
  expect(timeout).toHaveBeenCalledWith(25_000);
  fetcher.mockResolvedValueOnce(Response.json({ projectNumber: '123' }));
  fetcher.mockRejectedValueOnce(new TypeError('connection lost'));
  await expect(adapter.enableService(projectId, serviceName)).resolves.toEqual({ status: 'unknown' });
});

test('maps terminal precondition errors and never disables dependents', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ name: operationName, done: true, error: {
    code: 9, details: [{ violations: [{ subject: 'services/compute.googleapis.com' }] }],
  } }));
  await expect(adapter.disableService(projectId, serviceName)).rejects.toMatchObject({
    code: 'failed_precondition', status: 409, details: { dependentServices: ['compute.googleapis.com'] },
  });
  expect(fetcher.mock.calls[1][1]).toMatchObject({ method: 'POST', body: '{"disableDependentServices":false}' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('maps mutation permission denial with the specific permission and role', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(adapter.enableService(projectId, serviceName)).rejects.toMatchObject({
    code: 'permission_denied', status: 403, details: {
      requiredPermission: 'serviceusage.services.enable', recommendedRole: 'roles/serviceusage.serviceUsageAdmin',
      gcloudCommand: 'gcloud services enable run.googleapis.com --project=example-project',
    },
  });
});
