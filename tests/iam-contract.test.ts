import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  iamMemberKind, isPublicIamMember,
  parseIamBindingRequest, parseIamMemberAccessRequest, parseIamServiceAccountCreateRequest, parseIamServiceAccountStateRequest,
} from '../packages/core/src';

test('validates binding identities, conditions, confirmation and request IDs', () => {
  const valid = { action: 'grant', member: 'user:alice@example.com', role: 'roles/viewer',
    confirmation: { member: 'user:alice@example.com', role: 'roles/viewer' }, expectedEtag: 'abc=', requestId: randomUUID() };
  expect(parseIamBindingRequest(valid)).toMatchObject(valid);
  for (const member of ['allusers', 'everyone', 'deleted:user:alice@example.com', 'user: alice@example.com',
    'user:alice@example.com\n', 'user:alice@example..com', 'domain:example', 'domain:ana@example.com', 'projectOwner:my-project',
    'principal://example.com/pools/x', 'principal://iam.googleapis.com/', 'serviceAccount:my-project.svc.id.goog[default]']) {
    expect(() => parseIamBindingRequest({ ...valid, member, confirmation: { ...valid.confirmation, member } })).toThrow();
  }
  for (const override of [{ requestId: 'invalid' }, { expectedEtag: '' }, { condition: {} },
    { confirmation: { ...valid.confirmation, role: 'roles/editor' } }]) {
    expect(() => parseIamBindingRequest({ ...valid, ...override })).toThrow();
  }
});

test('takes every kind of member Google IAM takes, checked for syntax only', () => {
  const requestId = randomUUID();
  const kinds: Array<[string, string]> = [
    ['user:alice@example.com', 'user'], ['group:team@example.com', 'group'],
    ['serviceAccount:worker@my-project.iam.gserviceaccount.com', 'serviceAccount'],
    ['serviceAccount:my-project.svc.id.goog[default/api]', 'serviceAccount'],
    ['domain:example.com', 'domain'], ['allUsers', 'public'], ['allAuthenticatedUsers', 'public'],
    ['principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/subject/repo:acme/app', 'federated'],
    ['principalSet://iam.googleapis.com/locations/global/workforcePools/staff/*', 'federated'],
  ];
  for (const [member, kind] of kinds) {
    expect(iamMemberKind(member), member).toBe(kind);
    for (const action of ['grant', 'revoke']) {
      expect(parseIamBindingRequest({ action, member, role: 'roles/viewer', confirmation: { member, role: 'roles/viewer' },
        expectedEtag: 'abc=', requestId })).toMatchObject({ action, member });
    }
  }
  // Google's own service agents parse like any service account; the service asks "Are you sure?" (google_service_agent).
  for (const agent of ['serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com',
    'serviceAccount:123456789012@cloudservices.gserviceaccount.com', 'serviceAccount:123456789012@cloudbuild.gserviceaccount.com']) {
    const role = 'roles/cloudsql.serviceAgent';
    expect(parseIamBindingRequest({ requestId, action: 'revoke', member: agent, role, confirmation: { member: agent, role },
      expectedEtag: 'abc' })).toMatchObject({ member: agent, action: 'revoke' });
  }
  expect(isPublicIamMember('allUsers')).toBe(true);
  expect(isPublicIamMember('domain:example.com')).toBe(false);

  // A deleted account (the tombstone Google leaves in a policy) can be removed, never given access.
  const gone = 'deleted:serviceAccount:old@my-project.iam.gserviceaccount.com?uid=123456789012345678901';
  expect(iamMemberKind(gone)).toBe('deleted');
  const revoke = { action: 'revoke', member: gone, role: 'roles/viewer', confirmation: { member: gone, role: 'roles/viewer' },
    expectedEtag: 'abc=', requestId };
  expect(parseIamBindingRequest(revoke)).toMatchObject({ action: 'revoke', member: gone });
  expect(() => parseIamBindingRequest({ ...revoke, action: 'grant' })).toThrow();
});

test('parses service account creation and verifies state confirmation against the URL', () => {
  const requestId = randomUUID();
  expect(parseIamServiceAccountCreateRequest({ requestId, accountId: 'worker-id', displayName: ' Worker ',
    confirmation: { accountId: 'worker-id' } })).toMatchObject({ displayName: 'Worker' });
  expect(() => parseIamServiceAccountCreateRequest({ requestId, accountId: 'bad-', displayName: 'Worker',
    confirmation: { accountId: 'bad-' } })).toThrow();
  const state = { requestId, action: 'disable', expectedUniqueId: '12345', confirmation: { email: 'worker@example.com' } };
  expect(parseIamServiceAccountStateRequest(state, 'worker@example.com')).toMatchObject(state);
  expect(() => parseIamServiceAccountStateRequest(state, 'other@example.com')).toThrow();
});

test('basic roles parse (the service asks for confirmation instead of refusing)', () => {
  for (const role of ['roles/owner', 'roles/editor']) {
    const member = 'user:bob@example.com';
    expect(parseIamBindingRequest({ action: 'grant', member, role, confirmation: { member, role }, expectedEtag: 'abc=',
      requestId: randomUUID() })).toMatchObject({ role });
  }
  // A member access change still only grants what its preset holds: presets carry no basic role.
  const member = 'user:bob@example.com';
  expect(() => parseIamMemberAccessRequest({ requestId: randomUUID(), action: 'set_preset', member, preset: 'viewer', expectedEtag: 'abc',
    confirmation: { member, preset: 'viewer', grant: ['roles/owner'], revoke: [] } })).toThrow();
});

test('a refused body repeats at most a few field names, each short and printable', () => {
  const valid = { action: 'grant', member: 'user:alice@example.com', role: 'roles/viewer',
    confirmation: { member: 'user:alice@example.com', role: 'roles/viewer' }, expectedEtag: 'abc=', requestId: randomUUID() };
  const extra = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`${'x'.repeat(200)}${index}\u0007`, 1]));
  let details: { problems?: string[] } | undefined;
  try {
    parseIamBindingRequest({ ...valid, ...extra });
  } catch (error) {
    details = (error as { details?: { problems?: string[] } }).details;
  }
  const [problem] = details?.problems ?? [];
  expect(problem).toMatch(/^Not allowed: .* and 20 more\.$/);
  expect(problem!.length).toBeLessThan(800);
  expect(problem).not.toContain('\u0007');
});

test('granting to a deleted account says why it is refused', () => {
  const member = 'deleted:user:alice@example.com?uid=123456789';
  const body = { action: 'grant', member, role: 'roles/viewer', confirmation: { member, role: 'roles/viewer' },
    expectedEtag: 'abc=', requestId: randomUUID() };
  expect(() => parseIamBindingRequest(body)).toThrow(/deleted account.*can only be removed/);
  expect(parseIamBindingRequest({ ...body, action: 'revoke' })).toMatchObject({ action: 'revoke', member });
});
