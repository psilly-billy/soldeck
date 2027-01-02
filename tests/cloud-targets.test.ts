import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { parseCloudTarget } from '../packages/core/src/index';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { listProjectAccess } from '../packages/db/src/account-access';
import { applications, DEFAULT_ORGANIZATION_ID, migrate } from '../packages/db/src/index';
import { changeCloudTarget, listCloudTargets, reconnectCloudTarget, registerCloudTarget } from '../apps/web/src/cloud-target-api';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const valid = { projectId: 'example-dev', displayName: 'Development', defaultRegion: 'europe-west1' };
const url = 'http://localhost/api/cloud-targets';

test('rejects Service Account JSON key material at the domain boundary', () => {
  expect(parseCloudTarget(valid)).toEqual(valid);
  expect(() => parseCloudTarget({ ...valid, private_key: 'sample' })).toThrow();
  expect(() => parseCloudTarget({ ...valid, displayName: '{"type":"service_account"}' })).toThrow();
  expect(() => parseCloudTarget({ ...valid, projectId: 'example-dev; whoami' })).toThrow();
});

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

function json(input: unknown) {
  return new Request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
}
const get = async () => harness.targets;
/** Google shows every project to the account under test. */
const shown = { readProject: async () => ({ state: 'ACTIVE' as const, deleteTime: null }) };

test('seeds one default Organization idempotently', async () => {
  await migrate(harness.pool);
  const { rows } = await harness.pool.query('SELECT id, name FROM organizations WHERE id = $1', [DEFAULT_ORGANIZATION_ID]);
  expect(rows).toEqual([{ id: DEFAULT_ORGANIZATION_ID, name: 'Default Organization' }]);
});

test('rejects Service Account key objects, inline material, and multipart uploads at the API boundary', async () => {
  const body = new FormData();
  body.set('key', new Blob(['{"type":"service_account"}']), 'key.json');
  const upload = new Request(url, { method: 'POST', body });
  const jsonKey = { type: 'service_account', private_key: '-----BEGIN PRIVATE KEY-----' };
  for (const input of [jsonKey, { ...valid, credentials: jsonKey }, { ...valid, displayName: JSON.stringify(jsonKey) }]) {
    expect((await registerCloudTarget(json(input), get, shown)).status).toBe(400);
  }
  const refused = await registerCloudTarget(upload, get, shown);
  expect(refused.status).toBe(415);
  // The answer names the mistake (the body is not JSON), not something else.
  expect(await refused.json()).toEqual({ error: 'Send an application/json request body.' });
  expect(await harness.targets.list()).toEqual([]);
  expect(await harness.targets.auditLog()).toEqual([]);
});

test('registers, verifies via pg-boss, and disconnects within the owning Organization', async () => {
  const organizationId = randomUUID();
  await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [organizationId, 'Other Organization']);
  const other = harness.forOrganization(organizationId);

  const response = await registerCloudTarget(json(valid), get, shown);
  expect(response.status).toBe(201);
  const target = await response.json();
  // Its read-only check is queued with it, so it never stays "Not checked yet".
  expect(target).toMatchObject({ ...valid, organizationId: DEFAULT_ORGANIZATION_ID, status: 'verifying' });
  // Connecting changes nothing in Google Cloud and needs no setup: no command, no operator account.
  expect(Object.keys(target).sort()).toEqual(['defaultRegion', 'diagnostics', 'displayName', 'id', 'organizationId', 'projectId', 'status']);
  expect(harness.fake.verifications).toEqual([]);
  expect((await registerCloudTarget(json(valid), get, shown)).status).toBe(409);
  expect((await registerCloudTarget(json({ ...valid, organizationId }), get, shown)).status).toBe(400);
  expect(await (await listCloudTargets(get)).json()).toEqual([target]);
  expect(await other.list()).toEqual([]);
  expect(await other.auditLog()).toEqual([]);
  const sameProject = await other.register(valid);
  expect(sameProject.organizationId).toBe(organizationId);
  await expect(other.verify(target.id)).rejects.toThrow('Project not found');
  await expect(other.disconnect(target.id)).rejects.toThrow('Project not found');
  await expect(harness.targets.verify(sameProject.id)).rejects.toThrow('Project not found');

  const diagnostics = ['Enable run.googleapis.com.', 'Your Google account cannot list Cloud Run services here.'];
  harness.fake.setVerification(target, { status: 'failed', diagnostics });
  const verify = () => changeCloudTarget(target.id, 'verify', new Request(url, { method: 'POST' }), get);
  // The check takes no options: any body is refused (the old {"autoSetup": true} included).
  for (const body of [{ private_key: 'sample' }, { autoSetup: true }, {}]) {
    expect((await changeCloudTarget(target.id, 'verify', json(body), get)).status).toBe(400);
  }
  // A check is already queued: asking again changes nothing.
  expect((await verify()).status).toBe(202);
  expect((await verify()).status).toBe(202);
  expect((await harness.targets.list())[0].status).toBe('verifying');
  expect(harness.fake.verifications).toEqual([]);
  await harness.startWorker();
  await expect.poll(async () => (await harness.targets.list())[0], { timeout: WAIT_TIME_MS })
    .toMatchObject({ status: 'failed', diagnostics });

  harness.fake.setVerification(target, { status: 'healthy', diagnostics: [] });
  expect((await verify()).status).toBe(202);
  await expect.poll(async () => (await harness.targets.list())[0], { timeout: WAIT_TIME_MS })
    .toMatchObject({ status: 'healthy', diagnostics: [] });

  // The other Organization's project was checked once too, when it was added.
  const ofTarget = () => harness.fake.verifications.filter(key => key !== `${organizationId}/${sameProject.id}`);
  expect(harness.fake.verifications.filter(key => key === `${organizationId}/${sameProject.id}`)).toEqual([`${organizationId}/${sameProject.id}`]);
  const cloudCalls = ofTarget();
  expect(cloudCalls).toEqual(Array(2).fill(DEFAULT_ORGANIZATION_ID + '/' + target.id));
  expect((await changeCloudTarget(target.id, 'disconnect', new Request(url, { method: 'DELETE' }), get)).status).toBe(204);
  expect(await harness.targets.list()).toEqual([]);
  expect((await other.list()).map(entry => entry.id)).toEqual([sameProject.id]);
  expect(ofTarget()).toEqual(cloudCalls);

  const audit = await harness.targets.auditLog();
  expect(audit.map(entry => [entry.action, entry.outcome])).toEqual([
    // Adding the project queues its check and creates its default environment (in its grouping).
    ['registered', 'succeeded'], ['verification_requested', 'queued'],
    ['application_created', 'succeeded'], ['environment_created', 'succeeded'],
    ['verified', 'failed'], ['verification_requested', 'queued'], ['verified', 'healthy'],
    // A healthy check queues a sync and says so, so Activity never reads it as a scheduled one.
    ['discovery_requested', 'queued'], ['disconnected', 'succeeded'],
  ]);
  expect(audit[7].details).toMatchObject({ source: 'connection_check', startedBy: { kind: 'system' } });
  expect(audit.filter(entry => entry.action !== 'application_created')
    .every(entry => entry.cloudTargetId === target.id && entry.actor && entry.occurredAt)).toBe(true);
  expect(audit[4].details.diagnostics).toEqual(diagnostics);
  // The other Organization's entries are its own project's (its grouping's entry names no project).
  expect([...new Set((await other.auditLog()).map(entry => entry.cloudTargetId))].sort()).toEqual([null, sameProject.id].sort());

  for (const statement of ['UPDATE audit_log SET outcome = $2 WHERE organization_id = $1',
    'DELETE FROM audit_log WHERE organization_id = $1']) {
    const args = statement.startsWith('UPDATE') ? [DEFAULT_ORGANIZATION_ID, 'tampered'] : [DEFAULT_ORGANIZATION_ID];
    await expect(harness.pool.query(statement, args)).rejects.toThrow('Audit Log is append-only');
  }
  await expect(harness.pool.query('TRUNCATE audit_log')).rejects.toThrow('Audit Log is append-only');
  expect(await harness.targets.auditLog()).toEqual(audit);
  expect((await registerCloudTarget(json(valid), get, shown)).status).toBe(201);
});

test('the connection check stores what the account can do and records only its outcome', async () => {
  const fresh = await createHarness();
  try {
    const getFresh = async () => fresh.targets;
    const target = await fresh.targets.register({ ...valid, projectId: 'access-check-dev' });
    const access = summarizeProjectAccess('access-check-dev', ALL_CHECKED_PERMISSIONS.filter(permission => !permission.startsWith('cloudsql.')), 'you@example.com');
    fresh.fake.setVerification(target, { status: 'healthy', diagnostics: ['Databases: view only.'], access });
    expect((await changeCloudTarget(target.id, 'verify', new Request(url, { method: 'POST' }), getFresh)).status).toBe(202);
    await fresh.startWorker();
    await expect.poll(async () => (await fresh.targets.list())[0], { timeout: WAIT_TIME_MS })
      .toMatchObject({ status: 'healthy', diagnostics: ['Databases: view only.'] });

    // The answer is kept for the page (account_project_access), under the signed-in account.
    // The worker stores it after the project's status, so it may land a moment later.
    await expect.poll(async () => (await listProjectAccess(fresh.pool, 'you@example.com')).find(entry => entry.projectId === 'access-check-dev'),
      { timeout: WAIT_TIME_MS }).toMatchObject({ level: access.level, granted: access.granted });

    const audit = (await fresh.targets.auditLog()).filter(entry => entry.cloudTargetId === target.id);
    expect(audit.find(entry => entry.action === 'verification_requested')!.details).toEqual({ verificationId: expect.any(String) });
    const verified = audit.find(entry => entry.action === 'verified')!;
    expect(verified.details).toEqual({
      verificationId: expect.any(String), status: 'healthy', diagnostics: ['Databases: view only.'], accessLevel: access.level,
    });
    // The only cloud call was the read-only check.
    expect(fresh.fake.verifications).toEqual([`${DEFAULT_ORGANIZATION_ID}/${target.id}`]);
  } finally {
    await fresh.close();
  }
});

test('a project is usable even when the account can only look there', async () => {
  const fresh = await createHarness();
  try {
    const target = await fresh.targets.register({ ...valid, projectId: 'read-only-dev' });
    const access = summarizeProjectAccess('read-only-dev', ['resourcemanager.projects.get', 'run.services.list'], 'you@example.com');
    expect(access.level).toBe('read_only');
    fresh.fake.setVerification(target, { status: 'healthy', diagnostics: [], access });
    await fresh.targets.verify(target.id);
    await fresh.startWorker();
    await expect.poll(async () => (await fresh.targets.list())[0]?.status, { timeout: WAIT_TIME_MS }).toBe('healthy');
  } finally {
    await fresh.close();
  }
});

// The worker's connection check itself is covered in tests/gcp-verification.test.ts.

test('reconciles stuck verification after exhausted pg-boss retries and handles disconnect during queued verification', async () => {
  const freshHarness = await createHarness();
  try {
    // 1. Exhausted retries reconciliation + retry
    const t1 = await freshHarness.targets.register({
      projectId: 'retry-test-01',
      displayName: 'Retry Target',
      defaultRegion: 'europe-west1',
    });
    await freshHarness.targets.verify(t1.id);
    const { rows: [{ verification_id: jobId }] } = await freshHarness.pool.query<{ verification_id: string }>(
      'SELECT verification_id FROM cloud_targets WHERE id = $1',
      [t1.id],
    );
    // Exhaust all pg-boss attempts so the job enters terminal 'failed' state
    for (let attempt = 0; attempt < 5; attempt++) {
      const jobs = await freshHarness.boss.fetch('verify-cloud-target');
      if (!jobs.length) break;
      await freshHarness.boss.fail('verify-cloud-target', jobs[0].id, { error: 'simulated exhausted retries' });
      const state = (await freshHarness.boss.getJobById('verify-cloud-target', jobId))?.state;
      if (state === 'failed') break;
    }

    const listed = await freshHarness.targets.list();
    expect(listed.find(t => t.id === t1.id)).toMatchObject({
      status: 'failed',
      diagnostics: ['Verification job failed after retries. Try verifying again.'],
    });

    // Retry now succeeds cleanly
    freshHarness.fake.setVerification(t1, { status: 'healthy', diagnostics: [] });
    await freshHarness.targets.verify(t1.id);
    await freshHarness.startWorker();
    await expect.poll(async () => (await freshHarness.targets.list()).find(t => t.id === t1.id), { timeout: WAIT_TIME_MS })
      .toMatchObject({ status: 'healthy', diagnostics: [] });

    // 2. Disconnect during queued verification does not produce a stale verified audit entry
    await freshHarness.boss.offWork('verify-cloud-target');
    const t2 = await freshHarness.targets.register({
      projectId: 'inflight-disc-02',
      displayName: 'Inflight Target',
      defaultRegion: 'europe-west1',
    });
    await freshHarness.targets.verify(t2.id);
    const { rows: [{ verification_id: t2JobId }] } = await freshHarness.pool.query<{ verification_id: string }>(
      'SELECT verification_id FROM cloud_targets WHERE id = $1', [t2.id]);
    await freshHarness.targets.disconnect(t2.id);
    await freshHarness.startWorker();

    // Wait until the worker has dealt with the queued check (or it is gone), instead of a fixed pause.
    await expect.poll(async () => {
      const state = (await freshHarness.boss.getJobById('verify-cloud-target', t2JobId))?.state;
      return !state || ['completed', 'failed', 'cancelled'].includes(state);
    }, { timeout: WAIT_TIME_MS, interval: 50 }).toBe(true);
    const t2Audit = (await freshHarness.targets.auditLog()).filter(e => e.cloudTargetId === t2.id);
    expect(t2Audit.map(e => [e.action, e.outcome])).toEqual([
      ['registered', 'succeeded'],
      ['verification_requested', 'queued'],
      ['environment_created', 'succeeded'],
      ['disconnected', 'succeeded'],
    ]);
  } finally {
    await freshHarness.close();
  }
});

test('reconnects a disconnected project in place with environments intact, and handles conflicts', async () => {
  const freshHarness = await createHarness();
  try {
    const getFresh = async () => freshHarness.targets;
    const apps = applications(freshHarness.pool, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: 'admin',
      
    });

    const original = await freshHarness.targets.register({
      projectId: 'reconnect-proj-01',
      displayName: 'Reconnect Project',
      defaultRegion: 'europe-west1',
    });
    const env = await apps.createProjectEnvironment(original.id, { name: 'staging', protectionTier: 'standard' });

    // Reconnecting an already connected project is rejected with 409.
    const alreadyConnectedRes = await reconnectCloudTarget(
      original.id,
      new Request(`${url}/${original.id}/reconnect`, { method: 'POST' }),
      getFresh,
    );
    expect(alreadyConnectedRes.status).toBe(409);
    expect(await alreadyConnectedRes.json()).toEqual({ error: 'This project is already connected.' });

    // Non-empty body is rejected with 400; invalid UUID returns 404.
    expect((await reconnectCloudTarget(original.id, json({ extra: true }), getFresh)).status).toBe(400);
    expect((await reconnectCloudTarget('not-a-uuid', new Request(`${url}/not-a-uuid/reconnect`, { method: 'POST' }), getFresh)).status).toBe(404);

    // Disconnect and simulate a project missing its discovery schedule row (pre-migration 34).
    await freshHarness.targets.disconnect(original.id);
    await freshHarness.pool.query(
      'DELETE FROM target_discovery_schedules WHERE organization_id = $1 AND cloud_target_id = $2',
      [DEFAULT_ORGANIZATION_ID, original.id],
    );
    expect((await apps.listDisconnectedProjectEnvironments()).map(p => p.id)).toEqual([original.id]);

    // Another organization cannot reconnect this project (404).
    const otherOrgId = randomUUID();
    await freshHarness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrgId, 'Other Org']);
    const otherTargets = freshHarness.forOrganization(otherOrgId);
    const otherOrgRes = await reconnectCloudTarget(
      original.id,
      new Request(`${url}/${original.id}/reconnect`, { method: 'POST' }),
      async () => otherTargets,
    );
    expect(otherOrgRes.status).toBe(404);

    // Reconnect restores the exact same target id, keeps environments intact, ensures schedule row (disabled), and queues verification.
    freshHarness.fake.setVerification(original, { status: 'healthy', diagnostics: [] });
    const reconnectRes = await reconnectCloudTarget(
      original.id,
      new Request(`${url}/${original.id}/reconnect`, { method: 'POST' }),
      getFresh,
    );
    expect(reconnectRes.status).toBe(200);
    const reconnected = await reconnectRes.json();
    expect(reconnected).toMatchObject({
      id: original.id,
      projectId: 'reconnect-proj-01',
      status: 'verifying',
    });

    // No longer in disconnected projects; environments remain attached to the same id.
    expect(await apps.listDisconnectedProjectEnvironments()).toEqual([]);
    const restoredEnvs = await apps.listProjectEnvironments(original.id);
    // Its default environment (created when it was added) and the one added later.
    expect(restoredEnvs.map(item => item.name).sort()).toEqual(['default', 'staging']);
    expect(restoredEnvs.find(item => item.name === 'staging')!.id).toBe(env.id);
    expect(restoredEnvs.every(item => item.cloudTargetId === original.id)).toBe(true);

    // Discovery schedule row was restored in disabled state.
    const { rows: [schedule] } = await freshHarness.pool.query<{ enabled: boolean }>(
      'SELECT enabled FROM target_discovery_schedules WHERE organization_id = $1 AND cloud_target_id = $2',
      [DEFAULT_ORGANIZATION_ID, original.id],
    );
    expect(schedule).toEqual({ enabled: false });

    // Worker picks up the queued verification and transitions the reconnected target to healthy.
    await freshHarness.startWorker();
    await expect.poll(async () => (await freshHarness.targets.list()).find(t => t.id === original.id), { timeout: WAIT_TIME_MS })
      .toMatchObject({ id: original.id, status: 'healthy', diagnostics: [] });

    const audit = (await freshHarness.targets.auditLog()).filter(e => e.cloudTargetId === original.id);
    expect(audit.map(e => [e.action, e.outcome])).toEqual([
      ['registered', 'succeeded'],
      ['verification_requested', 'queued'],
      ['environment_created', 'succeeded'],
      ['environment_created', 'succeeded'],
      ['disconnected', 'succeeded'],
      ['reconnected', 'succeeded'],
      ['verification_requested', 'queued'],
      ['verified', 'healthy'],
      ['discovery_requested', 'queued'],
    ]);
    expect(audit[5].details).toEqual({ projectId: 'reconnect-proj-01' });

    // Reconnect conflict when another active record already exists for the same GCP project_id.
    await freshHarness.targets.disconnect(original.id);
    const duplicate = await freshHarness.targets.register({
      projectId: 'reconnect-proj-01',
      displayName: 'Duplicate Active Record',
      defaultRegion: 'europe-west1',
    });
    expect(duplicate.id).not.toBe(original.id);

    const conflictRes = await reconnectCloudTarget(
      original.id,
      new Request(`${url}/${original.id}/reconnect`, { method: 'POST' }),
      getFresh,
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({
      error: 'This GCP project is already connected as a separate project record. Disconnect that one first.',
    });
  } finally {
    await freshHarness.close();
  }
});

test('scheduled sync resumes after a project is reconnected', async () => {
  const freshHarness = await createHarness();
  try {
    const getFresh = async () => freshHarness.targets;
    const target = await freshHarness.targets.register({
      projectId: 'reconnect-sched-01',
      displayName: 'Scheduled Project',
      defaultRegion: 'europe-west1',
    });
    const keys = [DEFAULT_ORGANIZATION_ID, target.id];
    await freshHarness.pool.query(
      `UPDATE target_discovery_schedules SET enabled = true, interval_minutes = 60,
         next_run_at = now() + interval '2 days' WHERE organization_id = $1 AND cloud_target_id = $2`,
      keys,
    );

    await freshHarness.targets.disconnect(target.id);
    const res = await reconnectCloudTarget(
      target.id,
      new Request(`${url}/${target.id}/reconnect`, { method: 'POST' }),
      getFresh,
    );
    expect(res.status).toBe(200);

    const { rows: [schedule] } = await freshHarness.pool.query<{ enabled: boolean; interval_minutes: number; due: boolean }>(
      `SELECT enabled, interval_minutes, next_run_at <= clock_timestamp() AS due
       FROM target_discovery_schedules WHERE organization_id = $1 AND cloud_target_id = $2`,
      keys,
    );
    expect(schedule).toEqual({ enabled: true, interval_minutes: 60, due: true });

    // A disabled schedule stays disabled.
    await freshHarness.pool.query(
      `UPDATE target_discovery_schedules SET enabled = false, next_run_at = NULL
       WHERE organization_id = $1 AND cloud_target_id = $2`,
      keys,
    );
    await freshHarness.pool.query(
      `UPDATE cloud_targets SET status = 'healthy', verification_id = NULL WHERE organization_id = $1 AND id = $2`,
      keys,
    );
    await freshHarness.targets.disconnect(target.id);
    expect((await reconnectCloudTarget(
      target.id,
      new Request(`${url}/${target.id}/reconnect`, { method: 'POST' }),
      getFresh,
    )).status).toBe(200);
    const { rows: [disabled] } = await freshHarness.pool.query<{ enabled: boolean; next_run_at: Date | null }>(
      'SELECT enabled, next_run_at FROM target_discovery_schedules WHERE organization_id = $1 AND cloud_target_id = $2',
      keys,
    );
    expect(disabled).toEqual({ enabled: false, next_run_at: null });
  } finally {
    await freshHarness.close();
  }
});
