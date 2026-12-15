import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { FakeIamAdapter } from '../packages/gcp/src/fakes/gcp-iam';
import { ACCESS_ESCALATION_ROLES, ACCESS_PRESETS, accessEscalationNote } from '../packages/core/src';
import { OVERRIDE_CODES } from '../packages/core/src/overrides';
import { DEFAULT_ORGANIZATION_ID, iam } from '../packages/db/src';
import { iamRoute } from '../apps/web/src/iam-api';
import { createHarness } from './harness';

const actor = { actor: 'Alice', organizationId: DEFAULT_ORGANIZATION_ID, googleEmail: 'alice@example.com' };
const projectId = 'iam-escalation-project';
const policy = { etag: 'initial-etag', version: 3, bindings: [{ role: 'roles/owner', members: ['user:owner@example.com'] }] };

async function setup() {
  const harness = await createHarness();
  const target = await harness.targets.register({ projectId, displayName: 'Escalation target', defaultRegion: 'us-central1' });
  await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
  const port = new FakeIamAdapter({ policy });
  return { ...harness, id: target.id, port };
}

function binding(member: string, role: string, expectedEtag: string, action: 'grant' | 'revoke' = 'grant') {
  return { requestId: randomUUID(), action, member, role, expectedEtag, confirmation: { member, role } };
}

test('the escalation list covers the roles Google documents as raising access, each with a plain reason', () => {
  expect(OVERRIDE_CODES).toContain('privilege_escalation');
  for (const role of [
    'roles/resourcemanager.projectIamAdmin', 'roles/iam.securityAdmin', 'roles/iam.serviceAccountTokenCreator',
    'roles/iam.serviceAccountKeyAdmin', 'roles/iam.roleAdmin', 'roles/iam.serviceAccountAdmin', 'roles/iam.serviceAccountUser',
    // Roles that run code with the access of a service account or service agent, without Service Account User.
    'roles/cloudbuild.builds.editor', 'roles/deploymentmanager.editor', 'roles/composer.environmentAndStorageObjectAdmin',
  ]) {
    expect(ACCESS_ESCALATION_ROLES[role]?.reason, role).toMatch(/\.$/);
    expect(accessEscalationNote(role)).toContain(role);
  }
  expect(accessEscalationNote('roles/resourcemanager.projectIamAdmin')).toContain('including Owner');
  // Basic roles keep their own warning; ordinary roles and inherited object keys are not escalation roles.
  expect(accessEscalationNote('roles/owner')).toBeNull();
  expect(accessEscalationNote('roles/viewer')).toBeNull();
  expect(accessEscalationNote('constructor')).toBeNull();
  // A role that needs Service Account User as well is not listed: that role is.
  expect(accessEscalationNote('roles/run.developer')).toBeNull();
});

test('docs/access.md lists every escalation role', async () => {
  const { readFile } = await import('node:fs/promises');
  const doc = await readFile(new URL('../docs/access.md', import.meta.url), 'utf8');
  for (const role of Object.keys(ACCESS_ESCALATION_ROLES)) expect(doc, role).toContain('(`' + role + '`)');
});

test('granting a role that leads to Owner asks first, like Owner; nothing is written before the answer', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  const etag = async () => (await port.getProjectPolicy(projectId)).etag!;
  try {
    for (const role of Object.keys(ACCESS_ESCALATION_ROLES)) {
      const request = binding('user:bob@example.com', role, await etag());
      await expect(service.mutateBinding(id, request), role).rejects.toMatchObject({
        status: 409, code: 'confirmation_required',
        warnings: [{ code: 'privilege_escalation', message: accessEscalationNote(role) }],
      });
      expect((await port.getProjectPolicy(projectId)).bindings.some(item => item.role === role)).toBe(false);
      await expect(service.mutateBinding(id, { ...request, confirmOverrides: ['privilege_escalation'] }))
        .resolves.toMatchObject({ status: 'succeeded' });
    }
    expect((await pool.query("SELECT 1 FROM iam_mutation_requests WHERE status = 'succeeded'")).rowCount)
      .toBe(Object.keys(ACCESS_ESCALATION_ROLES).length);
    // A grant to a service account is asked too: the member kind does not matter.
    const toAccount = binding('serviceAccount:worker@iam-escalation-project.iam.gserviceaccount.com', 'roles/iam.securityAdmin', await etag());
    await expect(service.mutateBinding(id, toAccount)).rejects.toMatchObject({ code: 'confirmation_required' });
    // Taking such a role away, or granting an ordinary role, is not asked.
    await expect(service.mutateBinding(id, binding('user:bob@example.com', 'roles/iam.securityAdmin', await etag(), 'revoke')))
      .resolves.toMatchObject({ status: 'succeeded' });
    await expect(service.mutateBinding(id, binding('user:bob@example.com', 'roles/run.admin', await etag())))
      .resolves.toMatchObject({ status: 'succeeded' });
    const [requested] = (await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log WHERE action = 'iam_binding_grant' AND outcome = 'requested' ORDER BY occurred_at LIMIT 1`)).rows;
    expect(requested?.details).toMatchObject({ confirmedWarnings: [{ code: 'privilege_escalation' }] });
  } finally { await harness.close(); }
}, 60_000);

test('a people-first preset that includes such a role asks first, with a sentence per role in one warning', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  const member = 'user:ana@example.com';
  const grant = [...ACCESS_PRESETS.admin.roles].sort();
  const request = { requestId: randomUUID(), action: 'set_preset', member, preset: 'admin', expectedEtag: policy.etag,
    confirmation: { member, preset: 'admin', grant, revoke: [] } };
  try {
    const escalating = grant.filter(role => accessEscalationNote(role));
    expect(escalating.length).toBeGreaterThan(0);
    await expect(service.mutateMemberAccess(id, request)).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [{ code: 'privilege_escalation', message: escalating.map(role => accessEscalationNote(role)).join(' ') }],
    });
    expect(port.calls.some(call => call.method === 'setProjectPolicy')).toBe(false);
    await expect(service.mutateMemberAccess(id, { ...request, confirmOverrides: ['privilege_escalation'] }))
      .resolves.toMatchObject({ status: 'succeeded' });
    // The Developer and Viewer presets raise nothing and are not asked.
    const developer = [...ACCESS_PRESETS.developer.roles].sort();
    expect(developer.some(role => accessEscalationNote(role))).toBe(false);
  } finally { await harness.close(); }
}, 30_000);

test('the API answers 409 with the warning and its sentence, and accepts the confirmed request', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const routes = iamRoute(async () => iam(pool, actor, port));
  const params = { params: Promise.resolve({ id }) };
  const send = (body: unknown) => routes.mutateBinding(new Request('http://127.0.0.1:3000', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), params);
  try {
    const body = binding('group:team@example.com', 'roles/iam.serviceAccountTokenCreator', policy.etag);
    const asked = await send(body);
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [{ code: 'privilege_escalation', message: expect.stringContaining('act as any service account') }],
    });
    expect((await send({ ...body, confirmOverrides: ['privilege_escalation'] })).status).toBe(200);
  } finally { await harness.close(); }
}, 30_000);
