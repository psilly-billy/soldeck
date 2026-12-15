import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { iamRoute } from '../apps/web/src/iam-api';
import { IamError, type CloudTargetIam } from '../packages/core/src';
import { OverrideRequiredError } from '../packages/core/src/overrides';

const id = randomUUID();
const params = { params: Promise.resolve({ id }) };
const email = 'worker@example.com';
const accountParams = { params: Promise.resolve({ id, email }) };
const receipt = { status: 'succeeded' as const, correlationId: randomUUID() };

afterEach(() => vi.unstubAllEnvs());

function api() {
  const get = vi.fn(async () => ({ cloudTargetId: id }) as CloudTargetIam);
  const check = vi.fn(async () => ({ cloudTargetId: id }) as CloudTargetIam);
  const mutateBinding = vi.fn(async () => receipt);
  const mutateMemberAccess = vi.fn(async () => receipt);
  const createServiceAccount = vi.fn(async () => receipt);
  const setServiceAccountState = vi.fn(async () => receipt);
  return { routes: iamRoute(async () => ({ get, check, mutateBinding, mutateMemberAccess, createServiceAccount,
    setServiceAccountState })),
  get, check, mutateBinding, mutateMemberAccess, createServiceAccount, setServiceAccountState };
}

function request(method: 'GET' | 'POST' = 'POST', body?: unknown) {
  return new Request('http://127.0.0.1:3000', { method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('reads, checks and forwards Retry-After for any signed-in account', async () => {
  const { routes, check } = api();
  expect((await routes.detail(request('GET'), params)).status).toBe(200);
  check.mockRejectedValueOnce(new IamError('check_rate_limited', 'Wait.', 429, { retryAfterSeconds: 42 }));
  const limited = await routes.check(request(), params);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('42');
  expect(limited.headers.get('cache-control')).toBe('no-store');
  expect(await limited.json()).toMatchObject({ code: 'check_rate_limited', retryAfterSeconds: 42 });

  check.mockRejectedValueOnce(new IamError('target_disconnected', 'Project is disconnected. Reconnect it before checking access.', 409));
  const disconnected = await routes.check(request(), params);
  expect(disconnected.status).toBe(409);
  expect(await disconnected.json()).toEqual({
    code: 'target_disconnected',
    error: 'Project is disconnected. Reconnect it before checking access.',
  });
});

test('forwards the raw JSON body (with confirmOverrides) to the service, which validates it', async () => {
  const { routes, mutateBinding, createServiceAccount, setServiceAccountState } = api();
  const requestId = randomUUID();
  const member = 'group:team@example.com';
  const role = 'roles/owner';
  const binding = { requestId, action: 'grant', member, role, confirmation: { member, role }, expectedEtag: 'abc',
    confirmOverrides: ['basic_role'] };
  const creation = { requestId, accountId: 'worker-id', displayName: ' Worker ', confirmation: { accountId: 'worker-id' } };
  const state = { requestId, action: 'disable', expectedUniqueId: '12345', confirmation: { email } };

  expect((await routes.mutateBinding(request('POST', binding), params)).status).toBe(200);
  expect(mutateBinding).toHaveBeenCalledWith(id, binding);
  expect((await routes.createServiceAccount(request('POST', creation), params)).status).toBe(201);
  expect(createServiceAccount).toHaveBeenCalledWith(id, creation);
  expect((await routes.setServiceAccountState(request('POST', state), accountParams)).status).toBe(200);
  expect(setServiceAccountState).toHaveBeenCalledWith(id, email, state);

  const plain = new Request('http://127.0.0.1:3000', { method: 'POST',
    headers: { 'content-type': 'text/plain' }, body: JSON.stringify(binding) });
  const unsupported = await routes.mutateBinding(plain, params);
  expect(unsupported.status).toBe(415);
  expect(await unsupported.json()).toMatchObject({ code: 'unsupported_media_type' });

  setServiceAccountState.mockRejectedValueOnce(new IamError('invalid_request', 'Confirm the exact service account email.'));
  expect((await routes.setServiceAccountState(request('POST', state), accountParams)).status).toBe(400);
});

test('answers an unconfirmed warning with 409 confirmation_required and the warnings', async () => {
  const { routes, mutateBinding, mutateMemberAccess } = api();
  const warnings = [{ code: 'google_service_agent' as const, message: 'This account is managed by Google for a Google Cloud service.' }];
  mutateBinding.mockRejectedValueOnce(new OverrideRequiredError(warnings));
  const response = await routes.mutateBinding(request('POST', { requestId: randomUUID() }), params);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'confirmation_required', warnings });
  mutateMemberAccess.mockRejectedValueOnce(new IamError('gcp_permission_denied', 'Your Google account cannot change IAM here.', 403));
  const denied = await routes.mutateMemberAccess(request('POST', { requestId: randomUUID() }), params);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: 'gcp_permission_denied', error: 'Your Google account cannot change IAM here.' });
});

test('logs unexpected errors to the server log without the request body', async () => {
  const { routes, get } = api();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    get.mockRejectedValueOnce(new Error('database exploded'));
    const response = await routes.detail(request('GET'), params);
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toMatchObject({ error: 'IAM request failed.', code: 'internal_error', requestId: expect.any(String) });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[0]).toContain(body.requestId);
    expect(logged.mock.calls[0]?.[0]).toContain('database exploded');
    expect(JSON.stringify(logged.mock.calls)).not.toContain('Bearer');
  } finally { logged.mockRestore(); }
});

test('a refused body names every missing field, what a wrong field must be, and the whole expected body', async () => {
  const { parseIamBindingRequest } = await import('../packages/core/src/iam');
  const { routes, mutateBinding } = api();
  (mutateBinding as unknown as { mockImplementation: (run: (id: string, body: unknown) => Promise<unknown>) => void })
    .mockImplementation(async (_id, body) => { parseIamBindingRequest(body); return receipt; });

  // An empty body: all required fields at once, not one per try.
  const empty = await routes.mutateBinding(request('POST', {}), params);
  expect(empty.status).toBe(400);
  const emptyBody = await empty.json() as { code: string; error: string; problems: string[]; expected: Record<string, string> };
  expect(emptyBody.code).toBe('invalid_request');
  expect(emptyBody.problems).toEqual(['Missing: requestId, action, member, role, expectedEtag, confirmation.']);
  expect(Object.keys(emptyBody.expected)).toEqual(
    ['requestId', 'protectedEnvironmentConfirmations', 'action', 'member', 'role', 'expectedEtag', 'confirmation']);
  expect(emptyBody.expected.requestId).toMatch(/UUID/);
  expect(emptyBody.expected.confirmation).toMatch(/member, role/);

  // An unknown field and a missing one together.
  const extra = await (await routes.mutateBinding(request('POST', { object: 'x', action: 'grant' }), params)).json() as { problems: string[] };
  expect(extra.problems).toEqual(['Missing: requestId, member, role, expectedEtag, confirmation.', 'Not allowed: object.']);

  // A wrong value: which field, and what it must be.
  const member = 'user:a@example.com';
  const wrong = await (await routes.mutateBinding(request('POST', {
    requestId: 'not-a-uuid', action: 'grant', member, role: 'roles/viewer', expectedEtag: 'abc', confirmation: { member, role: 'roles/viewer' },
  }), params)).json() as { error: string };
  expect(wrong.error).toBe('Invalid IAM request: requestId must be a new UUID for this request; send the same one again to retry it.');
});
