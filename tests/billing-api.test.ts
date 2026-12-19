import { afterEach, expect, test, vi } from 'vitest';
import { billingRoute } from '../apps/web/src/billing-api';
import { BillingError, type CloudTargetBilling } from '../packages/core/src/billing';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

const id = '11111111-1111-4111-8111-111111111111';
const organizationId = DEFAULT_ORGANIZATION_ID;
const context = { params: Promise.resolve({ id }) };
const empty = { status: 'unavailable', data: null, stale: false, observedAt: null } as const;
const value: CloudTargetBilling = { cloudTargetId: id, connection: empty, budgets: empty,
  attemptedAt: null, nextRefreshAt: null };

function setup() {
  const service = {
    get: vi.fn(async () => value),
    refresh: vi.fn(async () => value),
  };
  const factory = vi.fn(async () => service);
  return { service, factory, routes: billingRoute(factory) };
}

function request(method: string) {
  return new Request('http://localhost/billing', { method });
}

afterEach(() => vi.unstubAllEnvs());

test('routes pass the authenticated actor, return billing JSON and disable caching', async () => {
  const { routes, factory, service } = setup();
  const responses = await Promise.all([
    routes.detail(request('GET'), context),
    routes.refresh(request('POST'), context),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(value);
  }
  expect(service.get).toHaveBeenCalledWith(id);
  expect(service.refresh).toHaveBeenCalledWith(id);
  expect(factory).toHaveBeenCalledWith({ actor: 'you@example.com', googleEmail: 'you@example.com', organizationId });
});

test('returns a typed cooldown error and a Retry-After header', async () => {
  const { routes, service } = setup();
  service.refresh.mockRejectedValueOnce(new BillingError('refresh_rate_limited', 'Cooling down', 429, undefined, 77));
  const result = await routes.refresh(request('POST'), context);
  expect(result.status).toBe(429);
  expect(result.headers.get('Retry-After')).toBe('77');
  expect(await result.json()).toEqual({ error: 'Cooling down', code: 'refresh_rate_limited', retryAfterSeconds: 77 });
});
