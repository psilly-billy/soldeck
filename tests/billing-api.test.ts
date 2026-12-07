import { afterEach, expect, test, vi } from 'vitest';
import { billingRoute } from '../apps/web/src/billing-api';
import { BillingError, type CloudTargetBilling } from '../packages/core/src/billing';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

const id = '11111111-1111-4111-8111-111111111111';
const organizationId = DEFAULT_ORGANIZATION_ID;
const context = { params: Promise.resolve({ id }) };
const config = { billingProjectId: 'billing-project', datasetId: 'export_data', tableName: 'invoice' };
const empty = { status: 'unavailable', data: null, stale: false, observedAt: null } as const;
const value: CloudTargetBilling = { cloudTargetId: id, config: null, connection: empty, budgets: empty, costs: empty,
  attemptedAt: null, nextRefreshAt: null };

function setup() {
  const service = {
    get: vi.fn(async () => value),
    saveConfig: vi.fn(async () => value),
    clearConfig: vi.fn(async () => value),
    refresh: vi.fn(async () => value),
  };
  const factory = vi.fn(async () => service);
  return { service, factory, routes: billingRoute(factory) };
}

function request(method: string, body?: string, mediaType = 'application/json') {
  const headers = new Headers();
  if (body !== undefined) headers.set('Content-Type', mediaType);
  return new Request('http://localhost/billing', { method, headers, body });
}

afterEach(() => vi.unstubAllEnvs());

test('routes pass the authenticated actor, return billing JSON and disable caching', async () => {
  const { routes, factory, service } = setup();
  const responses = await Promise.all([
    routes.detail(request('GET'), context),
    routes.saveConfig(request('PUT', JSON.stringify(config)), context),
    routes.clearConfig(request('DELETE'), context),
    routes.refresh(request('POST'), context),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(value);
  }
  expect(service.get).toHaveBeenCalledWith(id);
  expect(service.saveConfig).toHaveBeenCalledWith(id, config);
  expect(service.clearConfig).toHaveBeenCalledWith(id);
  expect(service.refresh).toHaveBeenCalledWith(id);
  expect(factory).toHaveBeenCalledWith({ actor: 'you@example.com', googleEmail: 'you@example.com', organizationId });
});

test('rejects invalid JSON requests before obtaining the runtime', async () => {
  const { routes, factory } = setup();
  expect((await routes.saveConfig(request('PUT', '{}', 'text/json'), context)).status).toBe(415);
  expect((await routes.saveConfig(request('PUT', '{'), context)).status).toBe(400);
  const unknown = await routes.saveConfig(request('PUT', JSON.stringify({ ...config, projectId: 'extra' })), context);
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ code: 'invalid_request' });
  expect(factory).not.toHaveBeenCalled();
});

test('returns a typed cooldown error and a Retry-After header', async () => {
  const { routes, service } = setup();
  service.refresh.mockRejectedValueOnce(new BillingError('refresh_rate_limited', 'Cooling down', 429, undefined, 77));
  const result = await routes.refresh(request('POST'), context);
  expect(result.status).toBe(429);
  expect(result.headers.get('Retry-After')).toBe('77');
  expect(await result.json()).toEqual({ error: 'Cooling down', code: 'refresh_rate_limited', retryAfterSeconds: 77 });
});
