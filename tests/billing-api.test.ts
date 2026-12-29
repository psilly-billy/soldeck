import { afterEach, expect, test, vi } from 'vitest';
import { billingRoute } from '../apps/web/src/billing-api';
import { BillingError, type CloudTargetBilling } from '../packages/core/src/billing';
import { budgetPermissionError } from '../packages/core/src/budget-alerts';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

const id = '11111111-1111-4111-8111-111111111111';
const organizationId = DEFAULT_ORGANIZATION_ID;
const context = { params: Promise.resolve({ id }) };
const empty = { status: 'unavailable', data: null, stale: false, observedAt: null } as const;
const value: CloudTargetBilling = { cloudTargetId: id, connection: empty, budgets: empty,
  attemptedAt: null, nextRefreshAt: null, budgetAccess: null };

function setup() {
  const service = {
    get: vi.fn(async () => value),
    refresh: vi.fn(async () => value),
    createBudget: vi.fn(async (_id: string, _input: unknown) => ({ budget: null, billing: value })),
    updateBudget: vi.fn(async (_id: string, _input: unknown) => ({ budget: null, billing: value })),
    deleteBudget: vi.fn(async (_id: string, _input: unknown) => ({ budget: null, billing: value })),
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

function budgetRequest(method: string, body: unknown, contentType = 'application/json') {
  return new Request('http://localhost/billing/budgets', {
    method, headers: { 'Content-Type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('budget changes pass the body to the store and answer 201 for a create, 200 for an edit and a delete', async () => {
  const { routes, service } = setup();
  const alert = { amount: 100, thresholds: [{ percent: 50 }] };
  const created = await routes.createBudget(budgetRequest('POST', alert), context);
  expect(created.status).toBe(201);
  expect(created.headers.get('Cache-Control')).toBe('no-store');
  expect(await created.json()).toEqual({ budget: null, billing: value });
  expect(service.createBudget).toHaveBeenCalledWith(id, alert);
  const edit = { name: 'billingAccounts/AA-BB/budgets/b1', etag: 'e1', ...alert };
  expect((await routes.updateBudget(budgetRequest('PATCH', edit), context)).status).toBe(200);
  expect(service.updateBudget).toHaveBeenCalledWith(id, edit);
  expect((await routes.deleteBudget(budgetRequest('DELETE', { name: edit.name }), context)).status).toBe(200);
  expect(service.deleteBudget).toHaveBeenCalledWith(id, { name: edit.name });
});

test('budget changes take only JSON, and never reach the store otherwise', async () => {
  const { routes, service } = setup();
  const notJson = await routes.createBudget(budgetRequest('POST', 'amount=1', 'application/x-www-form-urlencoded'), context);
  expect(notJson.status).toBe(415);
  expect(await notJson.json()).toEqual({ error: 'Send an application/json request body.', code: 'invalid_request' });
  const broken = await routes.updateBudget(budgetRequest('PATCH', '{"name":'), context);
  expect(broken.status).toBe(400);
  expect(await broken.json()).toEqual({ error: 'Invalid JSON body.', code: 'invalid_request' });
  expect(service.createBudget).not.toHaveBeenCalled();
  expect(service.updateBudget).not.toHaveBeenCalled();
});

test('a refused budget change answers the billing error shape, with the role to ask for', async () => {
  const { routes, service } = setup();
  service.createBudget.mockRejectedValueOnce(budgetPermissionError());
  const refused = await routes.createBudget(budgetRequest('POST', { amount: 1, thresholds: [{ percent: 100 }] }), context);
  expect(refused.status).toBe(403);
  const body = await refused.json();
  expect(body).toMatchObject({ code: 'permission_denied', guidance: { roles: ['roles/billing.costsManager'] } });
  expect(body.guidance.message).toContain('Billing Account Costs Manager');
  service.updateBudget.mockRejectedValueOnce(new BillingError('conflict', 'This budget changed in Google Cloud. Refresh and try again.', 409));
  const conflict = await routes.updateBudget(budgetRequest('PATCH', { name: 'x' }), context);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: 'This budget changed in Google Cloud. Refresh and try again.', code: 'conflict' });
});
