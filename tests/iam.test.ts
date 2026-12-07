import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { FakeIamAdapter } from '../apps/worker/src/gcp-iam';
import { applications, DEFAULT_ORGANIZATION_ID, iam, IAM_SNAPSHOT_TTL_MS } from '../packages/db/src';
import { createHarness } from './harness';

const actor = { actor: 'Alice', organizationId: DEFAULT_ORGANIZATION_ID, googleEmail: 'alice@example.com' };
const projectId = 'iam-test-project';
const conditional = { role: 'roles/viewer', members: ['user:alice@example.com'], condition: { title: 'Temporary', expression: 'false' } };
const auditConfigs = [{ service: 'allServices', auditLogConfigs: [{ logType: 'ADMIN_READ' }] }];
const policy = { etag: 'initial-etag', version: 3, auditConfigs,
  bindings: [conditional, { role: 'roles/owner', members: ['user:owner@example.com'] },
    { role: 'roles/editor', members: ['serviceAccount:operator@example.com'] }] };
const legacyOperator = `soldeck-operator@${projectId}.iam.gserviceaccount.com`;

async function setup() {
  const harness = await createHarness();
  const target = await harness.targets.register({ projectId, displayName: 'IAM target', defaultRegion: 'us-central1' });
  await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
  const port = new FakeIamAdapter({ policy });
  return { ...harness, id: target.id, port };
}

function binding(overrides: { member?: string; role?: string; action?: 'grant' | 'revoke'; expectedEtag?: string } = {}) {
  const { member = 'group:team@example.com', role = 'roles/viewer' } = overrides;
  return { action: 'grant', expectedEtag: policy.etag, requestId: randomUUID(), ...overrides, member, role,
    confirmation: { member, role } };
}

async function auditDetails(pool: import('pg').Pool, action: string, outcome: string) {
  return (await pool.query<{ details: Record<string, unknown> }>(
    'SELECT details FROM audit_log WHERE action = $1 AND outcome = $2 ORDER BY occurred_at', [action, outcome])).rows.map(row => row.details);
}

test('reads IAM for the signed-in account on its first visit, then caches it with a check cooldown', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  let now = Date.now();
  const pending: Promise<void>[] = [];
  const service = iam(pool, actor, port, { now: () => new Date(now), onBackgroundCheck: p => { pending.push(p); } });
  try {
    expect(await service.get(id)).toMatchObject({ onboardingRequired: false, checking: true });
    await Promise.all(pending);
    const checked = await service.get(id);
    expect(checked).toMatchObject({ checking: false, policy: { status: 'available', data: policy } });
    expect(checked.viewer.directBindings).toEqual([conditional]);
    expect(checked.warnings).toEqual([expect.objectContaining({ code: 'broad_service_account_role' })]);
    // The response no longer carries the operator capability check.
    expect(checked).not.toHaveProperty('capabilities');
    expect(checked).not.toHaveProperty('executionPrincipal');
    expect((await pool.query('SELECT execution_principal FROM target_capability_checks')).rows)
      .toEqual([{ execution_principal: 'user:alice@example.com' }]);
    await expect(service.check(id)).rejects.toMatchObject({ code: 'check_rate_limited', details: { retryAfterSeconds: 300 } });
    now += 300_000;
    port.failures.getProjectPolicy = 'timeout';
    const stale = await service.check(id);
    expect(stale.policy).toMatchObject({ data: policy, stale: true, status: 'unavailable' });
    expect(stale.apis.status).toBe('available');
  } finally { await harness.close(); }
}, 30_000);

test('expires sections independently and clears staleness on a successful refresh', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  let now = Date.now();
  const service = iam(pool, actor, port, { now: () => new Date(now) });
  try {
    await service.check(id);
    now += IAM_SNAPSHOT_TTL_MS - 1;
    expect((await service.get(id)).policy.stale).toBe(false);
    now++;
    await pool.query(`
      UPDATE target_capability_checks SET
        apis = apis - 'observedAt',
        service_accounts = jsonb_set(service_accounts, '{observedAt}', '"invalid"')
      WHERE cloud_target_id = $1`, [id]);
    expect(await service.get(id)).toMatchObject({
      policy: { stale: true, data: policy, status: 'available' },
      apis: { stale: true },
      serviceAccounts: { stale: true, observedAt: 'invalid' },
    });
    expect(await service.check(id)).toMatchObject({ policy: { stale: false }, apis: { stale: false }, serviceAccounts: { stale: false } });
    await pool.query('UPDATE target_capability_checks SET invalidated_at = now() WHERE cloud_target_id = $1', [id]);
    expect((await service.get(id)).policy.stale).toBe(true);
  } finally { await harness.close(); }
}, 30_000);

test('leases refreshes and enforces the deadline even when a provider call ignores cancellation', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  try {
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(port, 'getProjectPolicy').mockImplementation(() => {
      entered();
      return new Promise(() => {});
    });
    const service = iam(pool, actor, port, { checkDeadlineMs: 200 });
    const pending = service.check(id);
    await started;
    await expect(service.check(id)).rejects.toMatchObject({ code: 'check_in_progress' });
    expect((await pending).policy.status).toBe('unavailable');
  } finally { await harness.close(); }
}, 30_000);

test('journals before a provider write, preserves conditional policy, and replays the receipt', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  try {
    await service.check(id);
    const request = binding();
    const write = port.setProjectPolicy.bind(port);
    const spy = vi.spyOn(port, 'setProjectPolicy').mockImplementation(async (...args) => {
      expect((await pool.query('SELECT status FROM iam_mutation_requests WHERE request_id = $1', [request.requestId])).rows)
        .toEqual([{ status: 'requested' }]);
      expect((await pool.query("SELECT action FROM audit_log WHERE action = 'iam_binding_grant' AND outcome = 'requested'")).rowCount).toBe(1);
      return write(...args);
    });
    const result = await service.mutateBinding(id, request);
    expect(result).toMatchObject({ status: 'succeeded', policy: { auditConfigs, version: 3,
      bindings: expect.arrayContaining([conditional, { role: 'roles/viewer', members: [request.member] }]) } });
    expect((await service.get(id)).policy).toMatchObject({ stale: false, status: 'available', data: result.policy });
    await expect(service.mutateBinding(id, request)).resolves.toEqual(result);
    expect(spy).toHaveBeenCalledTimes(1);
    await expect(service.mutateBinding(id, { ...request, action: 'revoke' })).rejects.toMatchObject({ code: 'request_conflict' });
    await expect(service.mutateBinding(id, { ...request, requestId: randomUUID(), expectedEtag: result.policy!.etag }))
      .resolves.toMatchObject({ status: 'no_change' });
    // The audit records the Google account that made the change.
    expect((await auditDetails(pool, 'iam_binding_grant', 'requested'))[0]).toMatchObject({ account: 'user:alice@example.com' });
  } finally { await harness.close(); }
}, 30_000);

test('stores the written policy so the list and the next change use it without another check', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  try {
    await service.check(id);
    const granted = await service.mutateBinding(id, binding());
    const afterGrant = await service.get(id);
    expect(afterGrant.policy).toMatchObject({ status: 'available', stale: false, data: granted.policy });
    expect(afterGrant.policy.data!.etag).not.toBe(policy.etag);
    expect(afterGrant.policy.data!.bindings).toEqual(expect.arrayContaining([{ role: 'roles/viewer', members: ['group:team@example.com'] }]));
    // Sections that were not re-read stay marked stale.
    expect(afterGrant).toMatchObject({ apis: { stale: true }, serviceAccounts: { stale: true } });
    // The next change uses the stored policy and etag without another check.
    const revoked = await service.mutateBinding(id, binding({ action: 'revoke', expectedEtag: afterGrant.policy.data!.etag }));
    expect(revoked.status).toBe('succeeded');
    const afterRevoke = await service.get(id);
    expect(afterRevoke.policy).toMatchObject({ stale: false, data: revoked.policy });
    expect(afterRevoke.policy.data!.bindings.some(item => item.members.includes('group:team@example.com'))).toBe(false);
    // An earlier etag is still rejected.
    await expect(service.mutateBinding(id, binding({ expectedEtag: afterGrant.policy.data!.etag })))
      .rejects.toMatchObject({ code: 'etag_conflict' });
    const accountId = 'cache-patch';
    const created = await service.createServiceAccount(id,
      { accountId, displayName: 'Cache patch', confirmation: { accountId }, requestId: randomUUID() });
    expect((await service.get(id)).serviceAccounts.data).toContainEqual(expect.objectContaining({ email: created.serviceAccount!.email }));
  } finally { await harness.close(); }
}, 30_000);

test('has no Soldeck role check: any signed-in actor can change IAM; Google decides', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  try {
    // `role` is deprecated and ignored: a former "viewer" changes IAM like anyone else.
    await expect(iam(pool, { ...actor }, port).mutateBinding(id, binding()))
      .resolves.toMatchObject({ status: 'succeeded' });
  } finally { await harness.close(); }
}, 30_000);

test('basic roles, the last Owner and the own account are warnings: 409 first, done when confirmed', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  const etag = async () => (await port.getProjectPolicy(projectId)).etag;
  try {
    // Removing the only Owner: basic role + own_access (last owner). Nothing is recorded or written before confirming.
    const lastOwner = binding({ action: 'revoke', role: 'roles/owner', member: 'user:owner@example.com' });
    await expect(service.mutateBinding(id, lastOwner)).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [
        expect.objectContaining({ code: 'basic_role', message: expect.stringContaining('Owner can do everything in this project') }),
        expect.objectContaining({ code: 'own_access', message: expect.stringContaining('only Owner') }),
      ],
    });
    expect((await pool.query('SELECT 1 FROM iam_mutation_requests')).rowCount).toBe(0);
    expect(port.calls.some(call => call.method === 'setProjectPolicy')).toBe(false);
    // Accepting only one of the two is not enough.
    await expect(service.mutateBinding(id, { ...lastOwner, confirmOverrides: ['basic_role'] }))
      .rejects.toMatchObject({ code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'own_access' })] });
    // Same request id, now confirmed: proceeds and records the accepted warnings.
    await expect(service.mutateBinding(id, { ...lastOwner, confirmOverrides: ['basic_role', 'own_access'] }))
      .resolves.toMatchObject({ status: 'succeeded' });
    expect((await port.getProjectPolicy(projectId)).bindings.some(item => item.role === 'roles/owner')).toBe(false);
    const [requested] = await auditDetails(pool, 'iam_binding_revoke', 'requested');
    expect(requested).toMatchObject({ confirmedWarnings: [{ code: 'basic_role' }, { code: 'own_access' }] });
    expect(requested).not.toHaveProperty('confirmOverrides');

    // Granting Editor (a basic role) is possible after the warning.
    const editor = binding({ role: 'roles/editor', member: 'user:bob@example.com', expectedEtag: await etag() });
    await expect(service.mutateBinding(id, editor)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'basic_role' })],
    });
    await expect(service.mutateBinding(id, { ...editor, confirmOverrides: ['basic_role'] })).resolves.toMatchObject({ status: 'succeeded' });

    // Removing a role from your own account.
    const own = binding({ action: 'revoke', member: 'user:alice@example.com', expectedEtag: await etag() });
    await expect(service.mutateBinding(id, own)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'own_access' })],
    });
    await expect(service.mutateBinding(id, { ...own, confirmOverrides: ['own_access'] })).resolves.toMatchObject({ status: 'no_change' });

    // A Google-managed service agent.
    const agent = binding({ action: 'revoke', member: 'serviceAccount:service-123@gcp-sa-cloudbuild.iam.gserviceaccount.com',
      expectedEtag: await etag() });
    await expect(service.mutateBinding(id, agent)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'google_service_agent' })],
    });
    await expect(service.mutateBinding(id, { ...agent, confirmOverrides: ['google_service_agent'] }))
      .resolves.toMatchObject({ status: 'no_change' });
  } finally { await harness.close(); }
}, 30_000);

test('Soldeck service accounts and Protected Environments are warnings, confirmed once per request', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  const etag = async () => (await port.getProjectPolicy(projectId)).etag;
  try {
    // The account older Soldeck versions used: a system_resource warning saying it is no longer used.
    const operator = binding({ action: 'revoke', member: `serviceAccount:${legacyOperator}` });
    await expect(service.mutateBinding(id, operator)).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [expect.objectContaining({ code: 'system_resource', message: expect.stringContaining('no longer uses it') })],
    });
    await expect(service.mutateBinding(id, { ...operator, confirmOverrides: ['system_resource'] }))
      .resolves.toMatchObject({ status: 'no_change' });
    const disable = { action: 'disable', confirmation: { email: legacyOperator }, requestId: randomUUID(), expectedUniqueId: '12345' };
    await expect(service.setServiceAccountState(id, legacyOperator, disable)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'system_resource' })],
    });

    const apps = applications(pool, actor);
    const app = await apps.createApplication({ name: 'IAM project' });
    const environment = await apps.createEnvironment(app.id, { name: 'Production', cloudTargetId: id, protectionTier: 'protected' });
    await expect(service.mutateBinding(id, binding())).rejects.toMatchObject({
      code: 'confirmation_required',
      warnings: [expect.objectContaining({ code: 'protected_environment', message: expect.stringContaining('Production') })],
    });
    // The older typed confirmation still counts as accepting it.
    const confirmation = { environmentId: environment.id, confirmationText: 'Production' };
    await expect(service.mutateBinding(id, { ...binding(), protectedEnvironmentConfirmations: [confirmation] }))
      .resolves.toMatchObject({ status: 'succeeded' });
    await expect(service.mutateBinding(id, { ...binding({ member: 'group:ops@example.com', expectedEtag: await etag() }),
      confirmOverrides: ['protected_environment'] })).resolves.toMatchObject({ status: 'succeeded' });

    // A Protected Environment of another organization in the same project: typing names is not enough, the warning is.
    const otherOrg = randomUUID();
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'Other')", [otherOrg]);
    const alias = await harness.forOrganization(otherOrg).register({ projectId, displayName: 'Other alias', defaultRegion: 'us-central1' });
    const otherApps = applications(pool, { ...actor, organizationId: otherOrg });
    const otherApp = await otherApps.createApplication({ name: 'Other project' });
    const otherEnv = await otherApps.createEnvironment(otherApp.id, {
      name: 'Private alias', cloudTargetId: alias.id, protectionTier: 'protected',
    });
    const both = { ...binding({ member: 'group:audit@example.com', expectedEtag: await etag() }), protectedEnvironmentConfirmations: [
      confirmation, { environmentId: otherEnv.id, confirmationText: 'Private alias' },
    ] };
    await expect(service.mutateBinding(id, both)).rejects.toMatchObject({
      code: 'confirmation_required',
      warnings: [expect.objectContaining({ code: 'protected_environment', message: expect.stringContaining('1 in another organization') })],
    });
    await expect(service.mutateBinding(id, { ...both, confirmOverrides: ['protected_environment'] }))
      .resolves.toMatchObject({ status: 'succeeded' });
  } finally { await harness.close(); }
}, 30_000);

test('creates and disables under identity guard, then journals ambiguous writes without replay', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  try {
    const accountId = 'worker-service';
    const created = await service.createServiceAccount(id,
      { accountId, displayName: 'Worker', confirmation: { accountId }, requestId: randomUUID() });
    const { email, uniqueId } = created.serviceAccount!;
    const request = { requestId: randomUUID(), action: 'disable', expectedUniqueId: uniqueId, confirmation: { email } };
    await expect(service.setServiceAccountState(id, email, { ...request, expectedUniqueId: 'wrong', requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'identity_changed' });
    await expect(service.setServiceAccountState(id, email, request)).resolves
      .toMatchObject({ status: 'succeeded', serviceAccount: { email, disabled: true } });

    const ambiguous = binding();
    port.failures.setProjectPolicy = 'timeout';
    let correlationId: string | undefined;
    try {
      await service.mutateBinding(id, ambiguous);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: 'mutation_outcome_unknown', status: 502 });
      correlationId = (error as { details: { correlationId: string } }).details.correlationId;
    }
    await expect(service.mutateBinding(id, ambiguous)).rejects.toMatchObject({
      code: 'mutation_outcome_unknown', status: 409, details: { correlationId },
    });
    expect(port.calls.filter(call => call.method === 'setProjectPolicy')).toHaveLength(1);
  } finally { await harness.close(); }
}, 30_000);

test('passes a Google refusal through as gcp_permission_denied', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const { IamError } = await import('../packages/core/src/iam');
  try {
    port.failures.setProjectPolicy = new IamError('gcp_permission_denied',
      "Your Google account can't do this in iam-test-project: it lacks resourcemanager.projects.setIamPolicy.", 403);
    await expect(iam(pool, actor, port).mutateBinding(id, binding())).rejects.toMatchObject({
      code: 'gcp_permission_denied', status: 403, message: expect.stringContaining('resourcemanager.projects.setIamPolicy'),
    });
  } finally { await harness.close(); }
}, 30_000);

test('rejects IAM checks on a disconnected project with target_disconnected', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const service = iam(pool, actor, port);
  try {
    await pool.query('UPDATE cloud_targets SET disconnected_at = now() WHERE id = $1', [id]);
    await expect(service.check(id)).rejects.toMatchObject({
      code: 'target_disconnected',
      status: 409,
      message: 'Project is disconnected. Reconnect it before checking access.',
    });
    expect(port.calls).toHaveLength(0);
  } finally { await harness.close(); }
}, 30_000);

test('the first-visit check runs once under concurrency, and again when the snapshot is another account\'s', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  let now = Date.now();
  const pending: Promise<void>[] = [];
  const service = iam(pool, actor, port, { now: () => new Date(now), onBackgroundCheck: p => { pending.push(p); } });
  try {
    const [first, second] = await Promise.all([service.get(id), service.get(id)]);
    // The fake port can finish before the second read, so only the one that claimed is sure to say "checking".
    expect(first.checking || second.checking).toBe(true);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const settled = await service.get(id);
    expect(settled).toMatchObject({ checking: false, onboardingRequired: false, policy: { status: 'available' } });
    const callsAfterSettle = port.calls.length;
    expect(callsAfterSettle).toBeGreaterThan(0);
    // Already read: later visits never re-trigger.
    now += 600_000;
    await service.get(id);
    expect(port.calls).toHaveLength(callsAfterSettle);

    // A snapshot the operator account wrote before round 17 is not this account's: read again, never shown.
    await pool.query(`UPDATE target_capability_checks SET execution_principal = $1, next_check_at = NULL`,
      [`serviceAccount:${legacyOperator}`]);
    const again = await service.get(id);
    expect(again).toMatchObject({ checking: true, policy: { data: null } });
    expect(pending).toHaveLength(2);
    await Promise.all(pending);
    expect((await service.get(id)).policy.status).toBe('available');
  } finally { await harness.close(); }
}, 30_000);

test('never auto-checks disconnected or unhealthy projects and does not retry a failed check within the cooldown', async () => {
  const harness = await setup();
  const { id, pool, port } = harness;
  const now = Date.now();
  const pending: Promise<void>[] = [];
  const service = iam(pool, actor, port, { now: () => new Date(now), onBackgroundCheck: p => { pending.push(p); } });
  try {
    await pool.query('UPDATE cloud_targets SET disconnected_at = now() WHERE id = $1', [id]);
    expect(await service.get(id)).toMatchObject({ checking: false, onboardingRequired: true });
    await pool.query("UPDATE cloud_targets SET disconnected_at = NULL, status = 'failed' WHERE id = $1", [id]);
    expect(await service.get(id)).toMatchObject({ checking: false, onboardingRequired: true });
    expect(port.calls).toHaveLength(0);

    await pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [id]);
    port.failures.getProjectPolicy = 'timeout';
    port.failures.readApiStates = 'timeout';
    port.failures.listServiceAccounts = 'timeout';
    expect((await service.get(id)).checking).toBe(true);
    await Promise.all(pending);
    const afterFailure = await service.get(id);
    expect(afterFailure.checking).toBe(false);
    expect(afterFailure.policy.status).toBe('unavailable');
    expect(afterFailure.policy.error).toBeTruthy();
    const callsAfterFail = port.calls.length;
    await service.get(id);
    expect(port.calls).toHaveLength(callsAfterFail);
    expect(pending).toHaveLength(1);
  } finally { await harness.close(); }
}, 30_000);
