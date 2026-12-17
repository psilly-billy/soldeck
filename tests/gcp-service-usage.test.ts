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

test('Google wants its terms accepted before an API is turned on: terms_not_accepted with Google\'s link, refused at once or in the operation', async () => {
  const real = (await import('./fixtures/google-terms-not-accepted.json')).default;
  const terms = {
    code: 'terms_not_accepted', status: 400,
    message: "Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.",
    details: { projectId, serviceName, termsUrl: 'https://console.developers.google.com/terms/cloud' },
  };
  const refused = setup();
  refused.fetcher.mockResolvedValueOnce(Response.json(real, { status: 400 }));
  await expect(refused.adapter.enableService(projectId, serviceName)).rejects.toMatchObject(terms);
  const operation = setup();
  operation.fetcher.mockResolvedValueOnce(Response.json({ name: operationName, done: true, error: { ...real.error, code: 9 } }));
  await expect(operation.adapter.enableService(projectId, serviceName)).rejects.toMatchObject(terms);
});

// The billing payloads below are ASSUMED (no real account's answer captured yet): the sentence Google
// is likely to send, with and without an ErrorInfo. Both must read as billing_required.
test('an API that needs billing in a project without it: billing_required, not a provider error', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ error: {
    code: 400, status: 'FAILED_PRECONDITION', message: `Billing must be enabled for activation of service(s) '${serviceName}' to proceed.`,
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_PROJECT_BILLING_NOT_FOUND', domain: 'serviceusage.googleapis.com',
      metadata: { services: serviceName, consumer: `projects/${projectId}` } }],
  } }, { status: 400 }));
  const failure = adapter.enableService(projectId, serviceName);
  await expect(failure).rejects.toMatchObject({ code: 'billing_required', status: 400, details: { projectId, serviceName } });
  await expect(failure).rejects.toThrow(/^Billing is turned off for example-project, or it has no billing account\./);
});

test('Google\'s real billing refusal (captured from a new account) is billing_required', async () => {
  const { adapter, fetcher } = setup();
  const real = (await import('./fixtures/google-billing-required.json')).default;
  fetcher.mockResolvedValueOnce(Response.json(real, { status: 400 }));
  await expect(adapter.enableService(projectId, 'run.googleapis.com')).rejects.toMatchObject({ code: 'billing_required', status: 400 });
});

test('the billing sentence alone, with no ErrorInfo at all, is billing_required too', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ error: {
    code: 400, status: 'FAILED_PRECONDITION',
    message: `Billing account for project '123456789' is not found. Billing must be enabled for activation of service(s) '${serviceName}' to proceed.`,
  } }, { status: 400 }));
  await expect(adapter.enableService(projectId, serviceName)).rejects.toMatchObject({ code: 'billing_required', status: 400 });
});

test('terms other than Google Cloud\'s keep their id (tosId) and their page', async () => {
  const { adapter, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ error: {
    code: 400, status: 'FAILED_PRECONDITION',
    message: `The terms of service 'maps' for service(s) '${serviceName}' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/maps).`,
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_TOS_NOT_ACCEPTED', domain: 'serviceusage.googleapis.com',
      metadata: { tos_id: 'maps', services: serviceName } }],
  } }, { status: 400 }));
  await expect(adapter.enableService(projectId, serviceName)).rejects.toMatchObject({
    code: 'terms_not_accepted', details: { tosId: 'maps', termsUrl: 'https://console.developers.google.com/terms/maps' },
  });
});
