import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { iamRoute } from '../apps/web/src/iam-api';
import { IamError, parseIamBindingRequest, parseIamMemberAccessRequest, type CloudTargetIam } from '../packages/core/src';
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

test('the operator capability-grants route is gone', () => {
  expect(existsSync(new URL('../apps/web/src/app/api/cloud-targets/[id]/iam/capability-grants/route.ts', import.meta.url))).toBe(false);
  expect(iamRoute()).not.toHaveProperty('grantCapabilityRoles');
});

test.each([
  'serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com',
  'serviceAccount:123456789012@cloudservices.gserviceaccount.com',
  'serviceAccount:123456789012@cloudbuild.gserviceaccount.com',
])('a revoke from Google-managed service agent %s parses (the service asks for confirmation instead)', agentMember => {
  const role = 'roles/cloudsql.serviceAgent';
  expect(parseIamBindingRequest({
    requestId: randomUUID(), action: 'revoke', member: agentMember, role, confirmation: { member: agentMember, role }, expectedEtag: 'abc',
  })).toMatchObject({ member: agentMember, action: 'revoke' });
});

test('logs unexpected errors to the server log without the request body', async () => {
  const { routes, get } = api();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    get.mockRejectedValueOnce(new Error('database exploded'));
    const response = await routes.detail(request('GET'), params);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'IAM request failed.', code: 'internal_error' });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ message: 'database exploded', stack: expect.stringContaining('database exploded') });
    expect(JSON.stringify(logged.mock.calls)).not.toContain('Bearer');
  } finally { logged.mockRestore(); }
});

test('member access requests are validated against the core preset definition', () => {
  const member = 'user:ana@example.com';
  const body = {
    requestId: randomUUID(), action: 'set_preset', member, preset: 'viewer', expectedEtag: 'abc',
    confirmation: { member, preset: 'viewer', grant: ['roles/viewer'], revoke: [] },
  };
  // Unknown presets, roles outside the preset in the confirmed grant, or a member without a type are refused.
  for (const bad of [
    { ...body, preset: 'owner', confirmation: { ...body.confirmation, preset: 'owner' } },
    { ...body, confirmation: { ...body.confirmation, grant: ['roles/owner'] } },
    { ...body, confirmation: { ...body.confirmation, grant: ['roles/editor', 'roles/viewer'] } },
    { ...body, confirmation: { ...body.confirmation, grant: ['roles/run.admin'] } },
    { ...body, member: 'ana@example.com', confirmation: { ...body.confirmation, member: 'ana@example.com' } },
    { ...body, action: 'remove' },
  ]) {
    expect(() => parseIamMemberAccessRequest(bad)).toThrow(expect.objectContaining({ status: 400 }));
  }
  // Removing a Google service agent's access parses; the service asks "Are you sure?" (google_service_agent).
  const agent = 'serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com';
  expect(parseIamMemberAccessRequest({ requestId: randomUUID(), action: 'remove', member: agent, expectedEtag: 'abc',
    confirmation: { member: agent, grant: [], revoke: ['roles/viewer'] } })).toMatchObject({ member: agent, action: 'remove' });
  expect(parseIamMemberAccessRequest(body)).toMatchObject({ action: 'set_preset', preset: 'viewer' });
});
