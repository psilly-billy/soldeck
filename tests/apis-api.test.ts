import { afterEach, expect, test, vi } from 'vitest';
import { apisRoute } from '../apps/web/src/apis-api';
import { ProjectApiError, SOLDECK_REQUIRED_APIS, type ApiMutationResult, type ProjectApis } from '../packages/core/src/apis';
import { OverrideRequiredError } from '../packages/core/src/overrides';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

const id = '11111111-1111-4111-8111-111111111111';
const organizationId = DEFAULT_ORGANIZATION_ID;
const context = { params: Promise.resolve({ id }) };
const serviceName = 'translate.googleapis.com';
const value: ProjectApis = { cloudTargetId: id, projectId: 'target-project',
  services: [], complete: true, protectedEnvironments: [], locks: {} };

function setup() {
  const mutation: ApiMutationResult = { status: 'succeeded', serviceName, correlationId: 'audit' };
  const service = {
    list: vi.fn(async () => value),
    enable: vi.fn(async (): Promise<ApiMutationResult> => mutation),
    disable: vi.fn(async (): Promise<ApiMutationResult> => mutation),
  };
  const factory = vi.fn(async () => service);
  return { service, factory, routes: apisRoute(factory) };
}

function request(method: 'GET' | 'POST', body?: string | ReadableStream<Uint8Array>) {
  const headers = { 'Content-Type': 'application/json' };
  const init = { method, headers, body, duplex: 'half' };
  return new Request('http://localhost/apis', init);
}

afterEach(() => vi.unstubAllEnvs());

test('reads return no-store JSON and act as the signed-in Google account', async () => {
  const { routes, factory } = setup();
  const response = await routes.list(request('GET'), context);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual(value);
  expect(factory).toHaveBeenCalledWith({ actor: 'you@example.com', googleEmail: 'you@example.com', organizationId });
});

test.each([['succeeded', 200], ['pending', 202], ['unknown', 503]] as const)('maps %s to HTTP %i', async (status, http) => {
  const { routes, service } = setup();
  service.enable.mockResolvedValueOnce({ status, serviceName, correlationId: 'audit' });
  const result = await routes.enable(request('POST', JSON.stringify({ serviceName })), context);
  expect(result.status).toBe(http);
  expect(await result.json()).toMatchObject({ status, serviceName, correlationId: 'audit' });
  expect(service.enable).toHaveBeenCalledWith(id, { serviceName });
});

test('rejects invalid input and a chunked body over 64 KiB before loading the runtime', async () => {
  const { routes, factory } = setup();
  expect((await routes.enable(request('POST', '{}'), context)).status).toBe(400);
  expect((await routes.disable(request('POST', JSON.stringify({ serviceName })), context)).status).toBe(400);
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32 * 1024));
      controller.enqueue(new Uint8Array(32 * 1024 + 1));
    },
    cancel,
  });
  const response = await routes.enable(request('POST', stream), context);
  expect(response.status).toBe(413);
  expect(cancel).toHaveBeenCalled();
  expect(factory).not.toHaveBeenCalled();
});

test('returns typed upstream errors and guidance', async () => {
  const { routes, service } = setup();
  service.disable.mockRejectedValueOnce(new ProjectApiError('failed_precondition', 409, 'Has dependencies', {
    dependentServices: ['compute.googleapis.com'],
  }));
  const response = await routes.disable(request('POST', JSON.stringify({ serviceName, serviceNameConfirmation: serviceName })), context);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: 'Has dependencies', code: 'failed_precondition', details: { dependentServices: ['compute.googleapis.com'] },
  });
});

test.each(Object.keys(SOLDECK_REQUIRED_APIS))('forwards a disable of Soldeck-required API %s with confirmOverrides to the service', async requiredApi => {
  // No API is locked: the service asks first (api_in_use) and proceeds once confirmed.
  const { routes, service } = setup();
  const body = { serviceName: requiredApi, serviceNameConfirmation: requiredApi };
  const warnings = [{ code: 'api_in_use' as const, message: `${SOLDECK_REQUIRED_APIS[requiredApi]} Turning off ${requiredApi} can stop it working.` }];
  service.disable.mockRejectedValueOnce(new OverrideRequiredError(warnings));
  const asked = await routes.disable(request('POST', JSON.stringify(body)), context);
  expect(asked.status).toBe(409);
  expect(await asked.json()).toMatchObject({ code: 'confirmation_required', warnings });
  const confirmed = { ...body, confirmOverrides: ['api_in_use'] };
  expect((await routes.disable(request('POST', JSON.stringify(confirmed)), context)).status).toBe(200);
  expect(service.disable).toHaveBeenLastCalledWith(id, confirmed);
});

test('refuses a request to disable dependent APIs too', async () => {
  const { routes, factory } = setup();
  // The dependent-services flag is not part of the request: Google would turn off APIs other things use along with this one.
  const withDependents = await routes.disable(request('POST', JSON.stringify({
    serviceName, serviceNameConfirmation: serviceName, disableDependentServices: true,
  })), context);
  expect(withDependents.status).toBe(400);
  expect(await withDependents.json()).toMatchObject({ code: 'invalid_request' });
  expect(factory).not.toHaveBeenCalled();
});
