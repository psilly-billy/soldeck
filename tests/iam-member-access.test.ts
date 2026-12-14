import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { FakeIamAdapter } from '../packages/gcp/src/fakes/gcp-iam';
import { ACCESS_PRESETS } from '../packages/core/src';
import { applications, DEFAULT_ORGANIZATION_ID, iam } from '../packages/db/src';
import { createHarness } from './harness';

const actor = { actor: 'Alice', organizationId: DEFAULT_ORGANIZATION_ID, googleEmail: 'alice@example.com' };
const projectId = 'iam-member-project';
const ana = 'user:ana@example.com';
const conditional = { role: 'roles/run.admin', members: [ana], condition: { title: 'Temporary', expression: 'false' } };
const policy = { etag: 'initial-etag', version: 3,
  bindings: [conditional, { role: 'roles/owner', members: ['user:owner@example.com'] },
    { role: 'roles/bigquery.user', members: [ana] }] };

async function setup() {
  const harness = await createHarness();
  const target = await harness.targets.register({ projectId, displayName: 'Member target', defaultRegion: 'us-central1' });
  await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
  const port = new FakeIamAdapter({ policy });
  return { ...harness, id: target.id, port };
}

function preset(member: string, id: keyof typeof ACCESS_PRESETS, grant: string[], revoke: string[], expectedEtag: string) {
  return { requestId: randomUUID(), action: 'set_preset', member, preset: id, expectedEtag,
    confirmation: { member, preset: id, grant: [...grant].sort(), revoke: [...revoke].sort() } };
}
function removal(member: string, revoke: string[], expectedEtag: string) {
  return { requestId: randomUUID(), action: 'remove', member, expectedEtag, confirmation: { member, grant: [], revoke: [...revoke].sort() } };
}

test('adds, changes and removes a member in one etag-checked write each, auditing every role', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  try {
    // Ana already has a role outside the presets and a conditional binding: both are kept.
    const developer = ACCESS_PRESETS.developer.roles;
    const added = await service.mutateMemberAccess(id, preset(ana, 'developer', [...developer], [], policy.etag));
    expect(added).toMatchObject({ status: 'succeeded', grantedRoles: [...developer].sort(), revokedRoles: [] });
    expect(port.calls.filter(call => call.method === 'setProjectPolicy')).toHaveLength(1);
    expect(added.policy!.bindings).toContainEqual(conditional);
    expect(added.policy!.bindings).toContainEqual({ role: 'roles/bigquery.user', members: [ana] });

    const audits = async () => (await pool.query<{ action: string; outcome: string; role: string | null }>(
      "SELECT action, outcome, details->>'role' AS role FROM audit_log WHERE cloud_target_id = $1 ORDER BY id", [id])).rows;
    const afterAdd = await audits();
    expect(afterAdd.filter(row => row.action === 'iam_member_access').map(row => row.outcome)).toEqual(['requested', 'succeeded']);
    expect(afterAdd.filter(row => row.action === 'iam_binding_grant').map(row => row.role).sort()).toEqual([...developer].sort());

    // Developer → Viewer revokes only the developer extras.
    const extras = developer.filter(role => role !== 'roles/viewer');
    const changed = await service.mutateMemberAccess(id, preset(ana, 'viewer', [], extras, added.policy!.etag));
    expect(changed).toMatchObject({ status: 'succeeded', grantedRoles: [], revokedRoles: [...extras].sort() });
    expect(changed.policy!.bindings).toContainEqual({ role: 'roles/bigquery.user', members: [ana] });
    expect((await audits()).filter(row => row.action === 'iam_binding_revoke').map(row => row.role).sort()).toEqual([...extras].sort());

    // Same preset again: nothing written.
    const writes = port.calls.filter(call => call.method === 'setProjectPolicy').length;
    await expect(service.mutateMemberAccess(id, preset(ana, 'viewer', [], [], changed.policy!.etag)))
      .resolves.toMatchObject({ status: 'no_change' });
    expect(port.calls.filter(call => call.method === 'setProjectPolicy')).toHaveLength(writes);

    // Remove revokes all unconditional roles; the conditional binding stays.
    const removed = await service.mutateMemberAccess(id, removal(ana, ['roles/bigquery.user', 'roles/viewer'], changed.policy!.etag));
    expect(removed.revokedRoles).toEqual(['roles/bigquery.user', 'roles/viewer']);
    expect(removed.policy!.bindings.filter(binding => binding.members.includes(ana))).toEqual([conditional]);
  } finally { await harness.close(); }
}, 30_000);

test('keeps the hard guards (etag, confirmed diff, disconnected) and asks before Soldeck-specific risks', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  const bob = 'user:bob@example.com';
  const etag = async () => (await port.getProjectPolicy(projectId)).etag;
  try {
    // No Soldeck role check: the former "operator" role changes access like anyone else.
    await expect(iam(pool, { ...actor }, port)
      .mutateMemberAccess(id, preset(bob, 'viewer', ['roles/viewer'], [], policy.etag))).resolves.toMatchObject({ status: 'succeeded' });
    await expect(service.mutateMemberAccess(id, preset(bob, 'viewer', [], [], 'stale-etag')))
      .rejects.toMatchObject({ code: 'etag_conflict', status: 409 });
    // A confirmation that does not match the server's diff is refused.
    await expect(service.mutateMemberAccess(id, preset(ana, 'viewer', ['roles/viewer'], ['roles/bigquery.user'], await etag())))
      .rejects.toMatchObject({ code: 'confirmation_mismatch', status: 409 });
    // An unknown preset is invalid input.
    await expect(service.mutateMemberAccess(id, { ...preset(bob, 'viewer', ['roles/viewer'], [], await etag()), preset: 'owner',
      confirmation: { member: bob, preset: 'owner', grant: ['roles/owner'], revoke: [] } })).rejects.toMatchObject({ status: 400 });

    // Removing the only Owner: basic_role and own_access, asked together, then done.
    const owner = 'user:owner@example.com';
    const removeOwner = removal(owner, ['roles/owner'], await etag());
    await expect(service.mutateMemberAccess(id, removeOwner)).rejects.toMatchObject({
      code: 'confirmation_required', status: 409,
      warnings: [expect.objectContaining({ code: 'basic_role' }), expect.objectContaining({ code: 'own_access' })],
    });
    await expect(service.mutateMemberAccess(id, { ...removeOwner, confirmOverrides: ['basic_role', 'own_access'] }))
      .resolves.toMatchObject({ status: 'succeeded', revokedRoles: ['roles/owner'] });

    // The service account older Soldeck versions used: a system_resource warning.
    const legacy = `serviceAccount:soldeck-operator@${projectId}.iam.gserviceaccount.com`;
    const removeLegacy = removal(legacy, [], await etag());
    await expect(service.mutateMemberAccess(id, removeLegacy)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'system_resource' })],
    });
    await expect(service.mutateMemberAccess(id, { ...removeLegacy, confirmOverrides: ['system_resource'] }))
      .resolves.toMatchObject({ status: 'no_change' });
    // A Google service agent: google_service_agent.
    const agent = 'serviceAccount:service-123456789012@gcp-sa-run.iam.gserviceaccount.com';
    const removeAgent = removal(agent, [], await etag());
    await expect(service.mutateMemberAccess(id, removeAgent)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'google_service_agent' })],
    });
    await expect(service.mutateMemberAccess(id, { ...removeAgent, confirmOverrides: ['google_service_agent'] }))
      .resolves.toMatchObject({ status: 'no_change' });

    const apps = applications(pool, actor);
    const app = await apps.createApplication({ name: 'Member project' });
    const environment = await apps.createEnvironment(app.id, { name: 'Production', cloudTargetId: id, protectionTier: 'protected' });
    const carol = 'user:carol@example.com';
    await expect(service.mutateMemberAccess(id, preset(carol, 'viewer', ['roles/viewer'], [], await etag())))
      .rejects.toMatchObject({ code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'protected_environment' })] });
    await expect(service.mutateMemberAccess(id, { ...preset(carol, 'viewer', ['roles/viewer'], [], await etag()),
      confirmOverrides: ['protected_environment'] })).resolves.toMatchObject({ status: 'succeeded', grantedRoles: ['roles/viewer'] });

    await pool.query('UPDATE cloud_targets SET disconnected_at = now() WHERE id = $1', [id]);
    await expect(service.mutateMemberAccess(id, { ...removal(bob, ['roles/viewer'], 'any'),
      protectedEnvironmentConfirmations: [{ environmentId: environment.id, confirmationText: 'Production' }] }))
      .rejects.toMatchObject({ code: 'target_disconnected' });
  } finally { await harness.close(); }
}, 30_000);
