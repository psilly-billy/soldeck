import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { expect, test, vi } from 'vitest';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { FakeIamAdapter } from '../packages/gcp/src/fakes/gcp-iam';
import { FakeServiceUsageAdapter } from '../packages/gcp/src/fakes/gcp-service-usage';
import {
  ACCESS_PRESETS, WAITING_FOR_CHANGE_CODE, WAITING_FOR_CHANGE_RETRY_SECONDS, WaitingForChangeError,
  isWaitingForChangeError, parseWaitingForChangeBody, waitingForChangeSentence,
} from '../packages/core/src';
import {
  applications, billing, cloudTargets, DEFAULT_ORGANIZATION_ID, findRunningChange, iam, projectApis,
  queuedBehindChanges, requestTransaction, waitBrieflyForLocks,
} from '../packages/db/src';
import { authErrorResponse, waitingForChangeResponse } from '../apps/web/src/auth';
import { runningChangeHref, runningChangeLabel, waitingForChangeBody } from '../apps/web/src/lib/waiting-for-change';
import { createHarness } from './harness';

const actor = { actor: 'Alice', organizationId: DEFAULT_ORGANIZATION_ID, googleEmail: 'alice@example.com' };
const projectId = 'waiting-project';
const ana = 'user:ana@example.com';
const policy = { etag: 'initial-etag', version: 3, bindings: [{ role: 'roles/owner', members: ['user:owner@example.com'] }] };

/** A connected project with one environment, a database record and a structural change that is applying. */
async function setup() {
  const harness = await createHarness();
  try {
    harness.pool.options.max = 6;
    const target = await harness.targets.register({ projectId, displayName: 'Shop', defaultRegion: 'us-central1' });
    await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
    const environment = await applications(harness.pool, actor).createProjectEnvironment(target.id, { name: 'staging' });
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, status) VALUES ($1, $2, 'database', 'orders-db', '{}', 'pending')
      RETURNING id`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    const { rows: [change] } = await harness.pool.query<{ id: string }>(`INSERT INTO structural_changes
      (organization_id, environment_id, resource_id, action, status) VALUES ($1, $2, $3, 'plan_apply', 'applying') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, environment.id, resource.id]);
    let holder: PoolClient | null = null;
    return {
      ...harness, targetId: target.id, environmentId: environment.id, changeId: change.id,
      /** Holds the rows the way a running change does (`FOR SHARE OF e, ct`), until `release`. */
      async hold() {
        holder = await harness.pool.connect();
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM environments e
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
          WHERE e.organization_id = $1 AND e.id = $2 FOR SHARE OF e, ct`, [DEFAULT_ORGANIZATION_ID, environment.id]);
      },
      async release() {
        const client = holder;
        holder = null;
        if (!client) return;
        await client.query('ROLLBACK');
        client.release();
      },
      async finishChange() {
        await harness.pool.query("UPDATE structural_changes SET status = 'succeeded', completed_at = clock_timestamp() WHERE id = $1", [change.id]);
      },
    };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

function addMember(requestId = randomUUID()) {
  const grant = [...ACCESS_PRESETS.viewer.roles].sort();
  return { requestId, action: 'set_preset', member: ana, preset: 'viewer', expectedEtag: policy.etag,
    confirmation: { member: ana, preset: 'viewer', grant, revoke: [] } };
}

/** Runs `request` while the project is held; it must answer `waiting_for_change` quickly, naming the change. */
async function expectWaiting(context: Awaited<ReturnType<typeof setup>>, request: () => Promise<unknown>) {
  const started = Date.now();
  const error = await request().then(() => null, failure => failure as unknown);
  expect(Date.now() - started).toBeLessThan(8_000);
  expect(isWaitingForChangeError(error)).toBe(true);
  const waiting = error as WaitingForChangeError;
  expect(waiting).toMatchObject({ code: WAITING_FOR_CHANGE_CODE, status: 409, retryAfterSeconds: WAITING_FOR_CHANGE_RETRY_SECONDS });
  expect(waiting.project).toMatchObject({ cloudTargetId: context.targetId, projectId, displayName: 'Shop' });
  expect(waiting.running).toMatchObject({
    kind: 'change', id: context.changeId, cloudTargetId: context.targetId, environmentId: context.environmentId,
    environmentName: 'staging', action: 'add', resourceType: 'database', resourceName: 'orders-db',
  });
  return waiting;
}

test('an access change waits behind a running change: answered at once, nothing changed, done on the retry', async () => {
  const context = await setup();
  const { pool, targetId } = context;
  const port = new FakeIamAdapter({ policy });
  const service = iam(pool, actor, port);
  try {
    await context.hold();
    const request = addMember();
    const waiting = await expectWaiting(context, () => service.mutateMemberAccess(targetId, request));
    expect(waitingForChangeBody(waiting)).toMatchObject({
      error: 'Waiting for the change that adds the database orders-db to finish in Shop.',
      code: 'waiting_for_change', retryAfterSeconds: 3, projectName: 'Shop',
      waitingFor: { kind: 'change', id: context.changeId, label: 'the change that adds the database orders-db', projectName: 'Shop' },
    });

    // Nothing was written: no request record, no Activity entry, no call to Google that changes anything.
    expect((await pool.query('SELECT 1 FROM iam_mutation_requests')).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM audit_log WHERE action LIKE 'iam_%'")).rowCount).toBe(0);
    expect(port.calls.filter(call => call.method === 'setProjectPolicy')).toHaveLength(0);

    // Still waiting on a second try, then the change finishes and the same request (same id) goes through.
    await expectWaiting(context, () => service.mutateMemberAccess(targetId, request));
    await context.release();
    await context.finishChange();
    await expect(service.mutateMemberAccess(targetId, request)).resolves.toMatchObject({ status: 'succeeded' });
    expect(port.calls.filter(call => call.method === 'setProjectPolicy')).toHaveLength(1);
    expect((await pool.query("SELECT outcome FROM audit_log WHERE action = 'iam_member_access' ORDER BY id")).rows.map(row => row.outcome))
      .toEqual(['requested', 'succeeded']);
  } finally {
    await context.release();
    await context.close();
  }
}, 60_000);

test('a warning is still asked after the wait, never skipped', async () => {
  const context = await setup();
  const { pool, targetId } = context;
  const port = new FakeIamAdapter({ policy });
  const service = iam(pool, actor, port);
  // Removing the only Owner raises warnings (`basic_role`, `own_access`).
  const removeOwner = { requestId: randomUUID(), action: 'remove', member: 'user:owner@example.com', expectedEtag: policy.etag,
    confirmation: { member: 'user:owner@example.com', grant: [], revoke: ['roles/owner'] } };
  try {
    await context.hold();
    await expectWaiting(context, () => service.mutateMemberAccess(targetId, removeOwner));
    await context.release();
    await expect(service.mutateMemberAccess(targetId, removeOwner)).rejects.toMatchObject({ code: 'confirmation_required', status: 409 });
    expect(port.calls.filter(call => call.method === 'setProjectPolicy')).toHaveLength(0);
  } finally {
    await context.release();
    await context.close();
  }
}, 60_000);

test('every project-level change answers waiting_for_change behind a running change and works afterwards', async () => {
  const context = await setup();
  const { pool, boss, targetId, environmentId } = context;
  const iamService = iam(pool, actor, new FakeIamAdapter({ policy }));
  const usage = new FakeServiceUsageAdapter();
  const enable = vi.spyOn(usage, 'enableService');
  const apis = projectApis(pool, actor, usage);
  const billingPort = new FakeBillingAdapter({ scenario: 'multi_currency' });
  const costs = billing(pool, actor, billingPort);
  const targets = cloudTargets(pool, boss, actor);
  const apps = applications(pool, actor);
  const config = { billingProjectId: 'billing-project', datasetId: 'cost_export', tableName: 'invoice_data' };
  const before = async () => (await pool.query(`SELECT
    (SELECT count(*)::int FROM audit_log) AS audits,
    (SELECT display_name FROM cloud_targets WHERE id = $1) AS name,
    (SELECT disconnected_at IS NULL FROM cloud_targets WHERE id = $1) AS connected,
    (SELECT name FROM environments WHERE id = $2) AS environment,
    (SELECT count(*)::int FROM billing_export_configs) AS configs`, [targetId, environmentId])).rows[0];
  const requests: Record<string, () => Promise<unknown>> = {
    'add a service account': () => iamService.createServiceAccount(targetId, { requestId: randomUUID(), accountId: 'worker-bot', displayName: 'Worker', confirmation: { accountId: 'worker-bot' } }),
    'check access again': () => iamService.check(targetId),
    'turn an API on': () => apis.enable(targetId, { serviceName: 'translate.googleapis.com' }),
    'save billing settings': () => costs.saveConfig(targetId, config),
    'refresh billing': () => costs.refresh(targetId),
    'rename the project': () => targets.rename(targetId, 'Shop 2'),
    'check the connection': () => targets.verify(targetId),
    'disconnect the project': () => targets.disconnect(targetId),
    'rename the environment': () => apps.renameEnvironment(environmentId, { name: 'staging-2' }),
    'change environment protection': () => apps.setProtectionTier(environmentId, 'protected'),
  };
  try {
    const initial = await before();
    await context.hold();
    for (const [name, request] of Object.entries(requests)) {
      await expectWaiting(context, request).catch(error => { throw new Error(`${name}: ${(error as Error).message}`); });
    }
    // Reading the pages never waits and never fails while the change runs.
    await expect(iamService.get(targetId)).resolves.toMatchObject({ cloudTargetId: targetId });
    await expect(costs.get(targetId)).resolves.toMatchObject({ cloudTargetId: targetId });
    // Nothing was changed by any of them.
    expect(await before()).toEqual(initial);
    expect(enable).not.toHaveBeenCalled();

    await context.release();
    await context.finishChange();
    await expect(apis.enable(targetId, { serviceName: 'translate.googleapis.com' })).resolves.toMatchObject({ status: 'succeeded' });
    await expect(costs.saveConfig(targetId, config)).resolves.toMatchObject({ cloudTargetId: targetId });
    await expect(targets.rename(targetId, 'Shop 2')).resolves.toMatchObject({ displayName: 'Shop 2' });
    await expect(apps.renameEnvironment(environmentId, { name: 'staging-2' })).resolves.toMatchObject({ name: 'staging-2' });
    await expect(iamService.check(targetId)).resolves.toMatchObject({ cloudTargetId: targetId });
  } finally {
    await context.release();
    await context.close();
  }
}, 120_000);

test('the lock wait limit is local to its transaction and never leaks to the pooled connection', async () => {
  const context = await setup();
  const { pool, targetId } = context;
  try {
    pool.options.max = 1;
    await requestTransaction(pool, { cloudTargetId: targetId, hiddenCloudTargetIds: null }, async client => {
      expect((await client.query('SHOW lock_timeout')).rows[0].lock_timeout).toBe('1500ms');
    });
    // The same connection, after COMMIT and after a ROLLBACK.
    expect((await pool.query('SHOW lock_timeout')).rows[0].lock_timeout).toBe('0');
    await requestTransaction(pool, { cloudTargetId: targetId, hiddenCloudTargetIds: null }, async client => {
      await waitBrieflyForLocks(client, 250);
      throw new Error('stop');
    }).catch(() => undefined);
    expect((await pool.query('SHOW lock_timeout')).rows[0].lock_timeout).toBe('0');
  } finally {
    await context.close();
  }
}, 60_000);

test('a busy row without a running change says "another change"; other errors pass through', async () => {
  const context = await setup();
  const { pool, targetId } = context;
  try {
    await context.finishChange();
    await context.hold();
    const error = await requestTransaction(pool, { organizationId: DEFAULT_ORGANIZATION_ID, cloudTargetId: targetId, hiddenCloudTargetIds: null }, client =>
      client.query('SELECT 1 FROM cloud_targets WHERE id = $1 FOR UPDATE', [targetId])).then(() => null, failure => failure as WaitingForChangeError);
    expect(isWaitingForChangeError(error)).toBe(true);
    expect(error!.running).toBeNull();
    expect(error!.project).toMatchObject({ displayName: 'Shop' });
    expect(waitingForChangeBody(error!)).toEqual({
      error: 'Waiting for another change to finish in Shop.', code: 'waiting_for_change',
      retryAfterSeconds: 3, projectName: 'Shop', waitingFor: null,
    });
    await expect(queuedBehindChanges(pool, { cloudTargetId: targetId, hiddenCloudTargetIds: null }, async () => { throw new Error('other'); })).rejects.toThrow('other');
    // Unknown or malformed ids never fail the lookup.
    await expect(findRunningChange(pool, { cloudTargetId: 'not-a-uuid', hiddenCloudTargetIds: null })).resolves.toEqual({ project: null, running: null });
    await expect(findRunningChange(pool, { cloudTargetId: randomUUID(), hiddenCloudTargetIds: null })).resolves.toEqual({ project: null, running: null });
  } finally {
    await context.release();
    await context.close();
  }
}, 60_000);

test('finds what is running in the project: kinds, labels and links', async () => {
  const context = await setup();
  const { pool, targetId, environmentId, changeId } = context;
  try {
    const byProject = await findRunningChange(pool, { projectId, hiddenCloudTargetIds: null });
    expect(byProject.running).toMatchObject({ kind: 'change', id: changeId });
    expect(runningChangeHref(byProject.running!)).toBe(`/projects/${targetId}/environments/${environmentId}?tab=activity`);

    // The change's newest Activity entry is opened when there is one.
    const { rows: [entry] } = await pool.query<{ id: string }>(`INSERT INTO audit_log (organization_id, environment_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, 'Alice', 'structural_change_confirmed', 'applying', $4) RETURNING id::text`,
    [DEFAULT_ORGANIZATION_ID, environmentId, targetId, { changeId }]);
    const withEntry = (await findRunningChange(pool, { environmentId, hiddenCloudTargetIds: null })).running!;
    expect(withEntry.auditEntryId).toBe(entry.id);
    expect(runningChangeHref(withEntry)).toBe(`/projects/${targetId}/environments/${environmentId}?tab=activity&inspect=activity:${entry.id}`);

    // A change that only waits for the user's confirmation holds nothing and is not named.
    await pool.query("UPDATE structural_changes SET status = 'awaiting_confirmation' WHERE id = $1", [changeId]);
    expect((await findRunningChange(pool, { cloudTargetId: targetId, hiddenCloudTargetIds: null })).running).toBeNull();

    // An operation that is running.
    const operationId = randomUUID();
    await pool.query(`INSERT INTO operations (organization_id, id, operation_type, ownership, resource_id, resource_name, cloud_target_id,
        environment_id, status, parameters)
      SELECT $1, $2, 'db_backup', 'managed', mr.id, mr.name, $3, mr.environment_id, 'running', '{}'
      FROM managed_resources mr WHERE mr.environment_id = $4`, [DEFAULT_ORGANIZATION_ID, operationId, targetId, environmentId]);
    const operation = (await findRunningChange(pool, { cloudTargetId: targetId, hiddenCloudTargetIds: null })).running!;
    expect(operation).toMatchObject({ kind: 'operation', id: operationId, operationType: 'db_backup', resourceName: 'orders-db' });
    expect(runningChangeLabel(operation)).toBe('"Back up Database" on orders-db');
    expect(runningChangeHref(operation)).toBe(`/projects/${targetId}/environments/${environmentId}?tab=activity&inspect=operation:${operationId}`);
  } finally {
    await context.close();
  }
}, 60_000);

test('labels, sentence and API answer', async () => {
  const base = { id: randomUUID(), cloudTargetId: randomUUID(), environmentId: null, environmentName: null,
    action: null, resourceType: null, resourceName: null, operationType: null, auditEntryId: null };
  expect(runningChangeLabel({ ...base, kind: 'change', action: 'remove', resourceType: 'bucket', resourceName: 'uploads' }))
    .toBe('the change that removes the bucket uploads');
  expect(runningChangeLabel({ ...base, kind: 'change', action: 'change', resourceType: 'service', resourceName: 'web' }))
    .toBe('the change that updates the service web');
  expect(runningChangeLabel({ ...base, kind: 'deployment', resourceName: 'web' })).toBe('a deploy of web');
  expect(runningChangeLabel({ ...base, kind: 'teardown', environmentName: 'staging' })).toBe('the teardown of staging');
  expect(runningChangeLabel({ ...base, kind: 'application_deletion', resourceName: 'shop' })).toBe('the deletion of the application shop');
  expect(runningChangeLabel({ ...base, kind: 'ownership', action: 'adopt', resourceName: 'api' })).toBe('the change that adds api from Google Cloud');
  expect(runningChangeLabel({ ...base, kind: 'access_change' })).toBe('an access change');
  expect(runningChangeHref({ ...base, kind: 'access_change' })).toBe(`/projects/${base.cloudTargetId}?tab=access`);
  expect(runningChangeHref({ ...base, kind: 'application_deletion', resourceName: 'shop' })).toBe('/activity');
  expect(waitingForChangeSentence('a deploy of web', 'Shop')).toBe('Waiting for a deploy of web to finish in Shop.');
  expect(waitingForChangeSentence(null, '')).toBe('Waiting for another change to finish in this project.');

  const project = { cloudTargetId: base.cloudTargetId, projectId, displayName: 'Shop' };
  const error = new WaitingForChangeError(project, { ...base, kind: 'deployment', resourceName: 'web', environmentId: randomUUID() });
  const response = authErrorResponse(error)!;
  expect(response.status).toBe(409);
  expect(response.headers.get('Retry-After')).toBe('3');
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  const body = await response.json();
  expect(body).toMatchObject({
    error: 'Waiting for a deploy of web to finish in Shop.', code: 'waiting_for_change', retryAfterSeconds: 3, projectName: 'Shop',
    waitingFor: { kind: 'deployment', id: base.id, label: 'a deploy of web', projectName: 'Shop' },
  });
  expect(body.waitingFor.href).toMatch(/^\/projects\/.+\/environments\/.+\?tab=deployments&inspect=deployment/);
  expect(parseWaitingForChangeBody(body)).toMatchObject({ retryAfterSeconds: 3, waitingFor: { label: 'a deploy of web' } });

  // A bare PostgreSQL lock timeout from a request path is answered the same way, without naming the change.
  const bare = waitingForChangeResponse(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }))!;
  expect(bare.status).toBe(409);
  expect(await bare.json()).toMatchObject({ code: 'waiting_for_change', waitingFor: null, error: 'Waiting for another change to finish in this project.' });
  expect(waitingForChangeResponse(new Error('other'))).toBeNull();
  // A link that leaves Soldeck is never followed.
  expect(parseWaitingForChangeBody({ code: 'waiting_for_change', waitingFor: { kind: 'change', id: 'x', label: 'x', href: 'https://example.com' } })!.waitingFor).toBeNull();
  expect(parseWaitingForChangeBody({ code: 'confirmation_required' })).toBeNull();
});
