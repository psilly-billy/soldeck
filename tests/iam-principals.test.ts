import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { GcpIamAdapter } from '../packages/gcp/src/gcp-iam';
import { FakeIamAdapter } from '../packages/gcp/src/fakes/gcp-iam';
import { ACCESS_PRESETS } from '../packages/core/src';
import { IamError } from '../packages/core/src/iam';
import { DEFAULT_ORGANIZATION_ID, iam } from '../packages/db/src';
import { createHarness } from './harness';

/*
 * The Access page changes every kind of member Google IAM takes (a domain, everyone,
 * workload identities, deleted accounts), not only people, groups and service accounts.
 * Giving access to a workload identity (or another identity from outside Google) asks first.
 */

const actor = { actor: 'Alice', organizationId: DEFAULT_ORGANIZATION_ID, googleEmail: 'alice@example.com' };
const projectId = 'iam-principal-project';
const gone = 'deleted:user:gone@example.com?uid=123456789';
const goneAccount = 'deleted:serviceAccount:old@iam-principal-project.iam.gserviceaccount.com?uid=42';
const subject = 'principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/subject/repo:acme/app';
const pool = 'principalSet://iam.googleapis.com/locations/global/workforcePools/staff/group/admins';
const policy = { etag: 'initial-etag', version: 3, bindings: [
  { role: 'roles/owner', members: ['user:owner@example.com', gone] },
  { role: 'roles/viewer', members: [goneAccount, 'user:zed@example.com'] },
] };

async function setup() {
  const harness = await createHarness();
  const target = await harness.targets.register({ projectId, displayName: 'Principal target', defaultRegion: 'us-central1' });
  await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
  const port = new FakeIamAdapter({ policy });
  const etag = async () => (await port.getProjectPolicy(projectId)).etag;
  const members = async (role: string) => (await port.getProjectPolicy(projectId)).bindings
    .filter(item => item.role === role && !item.condition).flatMap(item => item.members);
  const binding = async (action: 'grant' | 'revoke', member: string, role = 'roles/viewer') => ({
    action, member, role, expectedEtag: await etag(), requestId: randomUUID(), confirmation: { member, role },
  });
  const details = async (action: string, outcome: string) => (await harness.pool.query<{ details: Record<string, unknown> }>(
    'SELECT details FROM audit_log WHERE action = $1 AND outcome = $2 ORDER BY id', [action, outcome])).rows.map(row => row.details);
  return { ...harness, id: target.id, port, etag, members, binding, details };
}

/*
 * A workload identity, a workforce identity or a Kubernetes service account is an identity
 * from outside Google. Giving it access asks `external_identity`, in words that say who it is.
 */
const workloadPool = 'iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci';
const workforcePool = 'iam.googleapis.com/locations/global/workforcePools/staff';
const signsInOne = 'It signs in through an identity provider outside Google, not with a Google account.';
const signInMany = 'They sign in through an identity provider outside Google, not with Google accounts.';
const wholePool = 'That is the whole pool: anyone its identity providers outside Google accept.';
/** Member, then the exact warning for giving it roles/viewer. */
const externalIdentities: Array<[string, string]> = [
  [subject, `The identity "repo:acme/app" from the workload identity pool "ci" gets roles/viewer in this project. ${signsInOne}`],
  [`principal://${workforcePool}/subject/ana@corp.example`,
    `The identity "ana@corp.example" from the workforce identity pool "staff" gets roles/viewer in this project. ${signsInOne}`],
  [`principalSet://${workloadPool}/group/deployers`,
    `Every identity in the group "deployers" of the workload identity pool "ci" gets roles/viewer in this project. ${signInMany}`],
  [pool, `Every identity in the group "admins" of the workforce identity pool "staff" gets roles/viewer in this project. ${signInMany}`],
  [`principalSet://${workloadPool}/attribute.repository/acme/app`,
    `Every identity whose attribute repository is "acme/app" in the workload identity pool "ci" gets roles/viewer in this project. ${signInMany}`],
  [`principalSet://${workloadPool}/*`,
    `Every identity that can sign in through the workload identity pool "ci" gets roles/viewer in this project. ${wholePool}`],
  [`principalSet://${workforcePool}/*`,
    `Every identity that can sign in through the workforce identity pool "staff" gets roles/viewer in this project. ${wholePool}`],
  ['serviceAccount:iam-principal-project.svc.id.goog[default/api]',
    'The Kubernetes service account "default/api" in any GKE cluster of the project iam-principal-project gets roles/viewer in this project. It is a Kubernetes identity, not a Google service account.'],
];

test('giving a role to a workload identity, a workforce identity or a GKE workload asks external_identity, then does it and records the answer', async () => {
  const harness = await setup();
  const { id, port, etag, members, binding, details } = harness;
  const service = iam(harness.pool, actor, port);
  try {
    for (const [member, message] of externalIdentities) {
      const before = await port.getProjectPolicy(projectId);
      const grant = await binding('grant', member);
      const refused = await service.mutateBinding(id, grant).catch((error: unknown) => error);
      expect(refused).toMatchObject({ status: 409, code: 'confirmation_required', warnings: [{ code: 'external_identity', message }] });
      // Nothing is written before the answer: same policy, same etag.
      expect(await port.getProjectPolicy(projectId)).toEqual(before);
      // Another warning's answer is not this one's.
      await expect(service.mutateBinding(id, { ...grant, confirmOverrides: ['public_access'] })).rejects.toMatchObject({
        code: 'confirmation_required', warnings: [{ code: 'external_identity', message }],
      });
      expect(await etag()).toBe(before.etag);

      await expect(service.mutateBinding(id, { ...grant, confirmOverrides: ['external_identity'] }))
        .resolves.toMatchObject({ status: 'succeeded' });
      expect(await members('roles/viewer')).toContain(member);
    }
    // Only the confirmed requests were recorded, each with the answer.
    const requested = await details('iam_binding_grant', 'requested');
    expect(requested).toHaveLength(externalIdentities.length);
    requested.forEach((entry, index) => expect(entry).toMatchObject({
      member: externalIdentities[index]![0],
      confirmedWarnings: [{ code: 'external_identity', message: externalIdentities[index]![1] }],
    }));
    expect((await details('iam_binding_grant', 'succeeded')).every(entry =>
      (entry.confirmedWarnings as Array<{ code: string }>).map(warning => warning.code).join() === 'external_identity')).toBe(true);

    // Taking the access away is the safe direction: no question.
    for (const [member] of externalIdentities) {
      await expect(service.mutateBinding(id, await binding('revoke', member))).resolves.toMatchObject({ status: 'succeeded' });
      expect(await members('roles/viewer')).not.toContain(member);
    }
    for (const entry of await details('iam_binding_revoke', 'requested')) expect(entry).not.toHaveProperty('confirmedWarnings');
  } finally { await harness.close(); }
}, 60_000);

test('a basic role for an identity from outside Google asks both warnings in one answer', async () => {
  const harness = await setup();
  const { id, port, members, binding, details } = harness;
  const service = iam(harness.pool, actor, port);
  try {
    for (const member of [subject, `principalSet://${workloadPool}/*`, `principalSet://${workforcePool}/group/admins`]) {
      const before = await port.getProjectPolicy(projectId);
      const owner = await binding('grant', member, 'roles/owner');
      await expect(service.mutateBinding(id, owner)).rejects.toMatchObject({
        status: 409, code: 'confirmation_required',
        warnings: [
          { code: 'basic_role', message: expect.stringMatching(/^Owner can do everything in this project/) },
          { code: 'external_identity', message: expect.stringContaining(' gets roles/owner in this project. ') },
        ],
      });
      // One of the two answers is not enough.
      await expect(service.mutateBinding(id, { ...owner, confirmOverrides: ['basic_role'] })).rejects.toMatchObject({
        code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'external_identity' })],
      });
      await expect(service.mutateBinding(id, { ...owner, confirmOverrides: ['external_identity'] })).rejects.toMatchObject({
        code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'basic_role' })],
      });
      expect(await port.getProjectPolicy(projectId)).toEqual(before);

      await expect(service.mutateBinding(id, { ...owner, confirmOverrides: ['basic_role', 'external_identity'] }))
        .resolves.toMatchObject({ status: 'succeeded' });
      expect(await members('roles/owner')).toContain(member);
    }
    const requested = await details('iam_binding_grant', 'requested');
    expect(requested).toHaveLength(3);
    for (const entry of requested) {
      expect(entry).toMatchObject({ confirmedWarnings: [{ code: 'basic_role' }, { code: 'external_identity' }] });
    }

    // Removing Owner from it asks about the basic role only, never about the identity.
    await expect(service.mutateBinding(id, await binding('revoke', subject, 'roles/owner'))).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'basic_role' })],
    });
  } finally { await harness.close(); }
}, 60_000);

test('adding an identity from outside Google as a member asks external_identity; changing it down or removing it does not', async () => {
  const harness = await setup();
  const { id, port, etag, members, details } = harness;
  const service = iam(harness.pool, actor, port);
  const roles = (preset: 'viewer' | 'developer') => [...ACCESS_PRESETS[preset].roles].sort();
  const extra = roles('developer').filter(role => role !== 'roles/viewer');
  const change = async (member: string, preset: 'viewer' | 'developer', grant: string[], revoke: string[] = []) => ({
    requestId: randomUUID(), action: 'set_preset', member, preset, expectedEtag: await etag(),
    confirmation: { member, preset, grant, revoke },
  });
  const cases: Array<[string, RegExp]> = [
    [subject, /^The identity "repo:acme\/app" from the workload identity pool "ci" gets ACCESS in this project\. It signs in /],
    [pool, /^Every identity in the group "admins" of the workforce identity pool "staff" gets ACCESS in this project\. They sign in /],
    [`principalSet://${workloadPool}/*`, /^Every identity that can sign in through the workload identity pool "ci" gets ACCESS in this project\. That is the whole pool/],
    [`principalSet://${workforcePool}/*`, /^Every identity that can sign in through the workforce identity pool "staff" gets ACCESS in this project\. That is the whole pool/],
    ['serviceAccount:iam-principal-project.svc.id.goog[default/api]', /^The Kubernetes service account "default\/api" in any GKE cluster of the project iam-principal-project gets ACCESS in this project\./],
  ];
  const says = (pattern: RegExp, access: string) => new RegExp(pattern.source.replace('ACCESS', access.replace('/', '\\/')));
  try {
    for (const [member, pattern] of cases) {
      const before = await port.getProjectPolicy(projectId);
      const add = await change(member, 'viewer', roles('viewer'));
      await expect(service.mutateMemberAccess(id, add)).rejects.toMatchObject({
        status: 409, code: 'confirmation_required',
        warnings: [{ code: 'external_identity', message: expect.stringMatching(says(pattern, 'roles/viewer')) }],
      });
      expect(await port.getProjectPolicy(projectId)).toEqual(before);
      await expect(service.mutateMemberAccess(id, { ...add, confirmOverrides: ['external_identity'] }))
        .resolves.toMatchObject({ status: 'succeeded', grantedRoles: roles('viewer') });
      expect(await members('roles/viewer')).toContain(member);

      // More access asks again, naming how many roles.
      const up = await change(member, 'developer', extra);
      await expect(service.mutateMemberAccess(id, up)).rejects.toMatchObject({
        code: 'confirmation_required',
        warnings: [{ code: 'external_identity', message: expect.stringMatching(says(pattern, `${extra.length} roles`)) }],
      });
      await expect(service.mutateMemberAccess(id, { ...up, confirmOverrides: ['external_identity'] }))
        .resolves.toMatchObject({ status: 'succeeded', grantedRoles: extra });

      // Less access, and no access: nothing is given, so nothing is asked.
      await expect(service.mutateMemberAccess(id, await change(member, 'viewer', [], extra)))
        .resolves.toMatchObject({ status: 'succeeded', revokedRoles: extra });
      const removal = { requestId: randomUUID(), action: 'remove', member, expectedEtag: await etag(),
        confirmation: { member, grant: [], revoke: roles('viewer') } };
      await expect(service.mutateMemberAccess(id, removal)).resolves.toMatchObject({ status: 'succeeded', revokedRoles: roles('viewer') });
      expect(await members('roles/viewer')).not.toContain(member);
    }
    const requested = await details('iam_member_access', 'requested');
    expect(requested).toHaveLength(cases.length * 4);
    for (const entry of requested) {
      const asked = (entry.grant as string[]).length > 0;
      if (asked) expect(entry).toMatchObject({ confirmedWarnings: [{ code: 'external_identity' }] });
      else expect(entry).not.toHaveProperty('confirmedWarnings');
    }
  } finally { await harness.close(); }
}, 90_000);

test('a Google account, a group and a service account are not asked external_identity', async () => {
  const harness = await setup();
  const { id, port, members, binding } = harness;
  const service = iam(harness.pool, actor, port);
  try {
    for (const member of ['user:ana@example.com', 'group:team@example.com', 'serviceAccount:app@iam-principal-project.iam.gserviceaccount.com']) {
      await expect(service.mutateBinding(id, await binding('grant', member))).resolves.toMatchObject({ status: 'succeeded' });
      expect(await members('roles/viewer')).toContain(member);
    }
  } finally { await harness.close(); }
}, 30_000);

test('giving a role to everyone or to a whole domain asks public_access, then does it and records the answer', async () => {
  const harness = await setup();
  const { id, port, members, binding, details } = harness;
  const service = iam(harness.pool, actor, port);
  try {
    const cases: Array<[string, RegExp]> = [
      ['allUsers', /^Anyone on the internet, without signing in, gets roles\/viewer in this project\.$/],
      ['allAuthenticatedUsers', /^Anyone with a Google account, inside or outside your organization, gets roles\/viewer in this project\.$/],
      ['domain:example.com', /^Every account at example\.com gets roles\/viewer in this project\.$/],
    ];
    for (const [member, message] of cases) {
      const grant = await binding('grant', member);
      await expect(service.mutateBinding(id, grant)).rejects.toMatchObject({
        status: 409, code: 'confirmation_required',
        warnings: [{ code: 'public_access', message: expect.stringMatching(message) }],
      });
      // Nothing is written or recorded before the answer.
      expect(await members('roles/viewer')).not.toContain(member);
      await expect(service.mutateBinding(id, { ...grant, confirmOverrides: ['public_access'] }))
        .resolves.toMatchObject({ status: 'succeeded' });
      expect(await members('roles/viewer')).toContain(member);
    }
    const requested = await details('iam_binding_grant', 'requested');
    expect(requested).toHaveLength(3);
    for (const entry of requested) expect(entry).toMatchObject({ confirmedWarnings: [{ code: 'public_access' }] });

    // Taking public access away is the safe direction: no question.
    for (const [member] of cases) {
      await expect(service.mutateBinding(id, await binding('revoke', member))).resolves.toMatchObject({ status: 'succeeded' });
      expect(await members('roles/viewer')).not.toContain(member);
    }

    // Owner for everyone: both warnings in one confirmation.
    const owner = await binding('grant', 'allUsers', 'roles/owner');
    await expect(service.mutateBinding(id, owner)).rejects.toMatchObject({
      code: 'confirmation_required',
      warnings: [expect.objectContaining({ code: 'basic_role' }), expect.objectContaining({ code: 'public_access' })],
    });
    await expect(service.mutateBinding(id, { ...owner, confirmOverrides: ['basic_role'] })).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'public_access' })],
    });
  } finally { await harness.close(); }
}, 30_000);

test('shows Google\'s own reason when Google does not accept the member', async () => {
  const harness = await setup();
  const { id, port, binding } = harness;
  const service = iam(harness.pool, actor, port);
  try {
    // What the real adapter makes of Google's 400 for an organisation policy on member domains.
    const adapter = new GcpIamAdapter({ getAccessToken: async () => 'token' }, async () => Response.json({ error: {
      code: 400, status: 'FAILED_PRECONDITION',
      message: 'One or more users named in the policy do not belong to a permitted customer, perhaps due to an organization policy.',
    } }, { status: 400 }));
    const refused = await adapter.setProjectPolicy(projectId, policy).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(IamError);
    expect(refused).toMatchObject({ code: 'provider_rejected', status: 400,
      message: expect.stringMatching(/^An organization policy does not allow this\. Google said: One or more users named in the policy/) });

    // A role Google does not give to everyone: Google's words, not a bare "rejected".
    const publicOwner = new GcpIamAdapter({ getAccessToken: async () => 'token' }, async () => Response.json({ error: {
      code: 400, status: 'INVALID_ARGUMENT', message: 'Policy members with type allUsers cannot be granted roles/owner',
    } }, { status: 400 }));
    await expect(publicOwner.setProjectPolicy(projectId, policy)).rejects.toMatchObject({
      code: 'provider_rejected',
      message: 'Google Cloud did not accept this change. Google said: Policy members with type allUsers cannot be granted roles/owner.',
    });

    // The service passes it on as is, and nothing changed.
    port.failures.setProjectPolicy = refused as Error;
    await expect(service.mutateBinding(id, { ...await binding('grant', 'domain:other.example'), confirmOverrides: ['public_access'] }))
      .rejects.toMatchObject({ code: 'provider_rejected', status: 400, message: expect.stringContaining('organization policy') });
  } finally { await harness.close(); }
}, 30_000);

test('removes a deleted account, with one role or with Remove member, and never gives it access', async () => {
  const harness = await setup();
  const { id, port, etag, members, binding } = harness;
  const service = iam(harness.pool, actor, port);
  try {
    await expect(service.mutateBinding(id, await binding('grant', gone))).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    await expect(service.mutateBinding(id, await binding('revoke', goneAccount))).resolves.toMatchObject({ status: 'succeeded' });
    expect(await members('roles/viewer')).toEqual(['user:zed@example.com']);

    // Remove member: the Owner role of a deleted account is a basic role, so it asks once.
    const removal = { requestId: randomUUID(), action: 'remove', member: gone, expectedEtag: await etag(),
      confirmation: { member: gone, grant: [], revoke: ['roles/owner'] } };
    await expect(service.mutateMemberAccess(id, removal)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'basic_role' })],
    });
    await expect(service.mutateMemberAccess(id, { ...removal, confirmOverrides: ['basic_role'] }))
      .resolves.toMatchObject({ status: 'succeeded', revokedRoles: ['roles/owner'] });
    expect(await members('roles/owner')).toEqual(['user:owner@example.com']);
  } finally { await harness.close(); }
}, 30_000);

test('adds, changes and removes everyone and a domain as members', async () => {
  const harness = await setup();
  const { id, port, etag, members, details } = harness;
  const service = iam(harness.pool, actor, port);
  const viewer = [...ACCESS_PRESETS.viewer.roles];
  const preset = async (member: string) => ({ requestId: randomUUID(), action: 'set_preset', member, preset: 'viewer', expectedEtag: await etag(),
    confirmation: { member, preset: 'viewer', grant: viewer, revoke: [] } });
  const removal = async (member: string) => ({ requestId: randomUUID(), action: 'remove', member, expectedEtag: await etag(),
    confirmation: { member, grant: [], revoke: viewer } });
  try {
    for (const member of ['allUsers', 'domain:example.com']) {
      const add = await preset(member);
      await expect(service.mutateMemberAccess(id, add)).rejects.toMatchObject({
        status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'public_access' })],
      });
      await expect(service.mutateMemberAccess(id, { ...add, confirmOverrides: ['public_access'] }))
        .resolves.toMatchObject({ status: 'succeeded', grantedRoles: viewer });
      expect(await members('roles/viewer')).toContain(member);
      await expect(service.mutateMemberAccess(id, await removal(member))).resolves.toMatchObject({ status: 'succeeded', revokedRoles: viewer });
      expect(await members('roles/viewer')).not.toContain(member);
    }
    expect((await details('iam_member_access', 'requested')).filter(entry => entry.memberAction === 'set_preset'))
      .toEqual([expect.objectContaining({ confirmedWarnings: [expect.objectContaining({ code: 'public_access' })] }),
        expect.objectContaining({ confirmedWarnings: [expect.objectContaining({ code: 'public_access' })] })]);
  } finally { await harness.close(); }
}, 30_000);
