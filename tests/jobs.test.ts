import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeJobsAdapter } from '../packages/gcp/src/fakes/gcp-jobs';
import { JobError } from '../packages/core/src';
import { applications, DEFAULT_ORGANIZATION_ID, jobs } from '../packages/db/src';
import { createHarness } from './harness';

const org = DEFAULT_ORGANIZATION_ID;
const operator = { organizationId: org, actor: 'jobs operator' };
let harness: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

async function fixture(suffix: string) {
  const projectId = `test-jobs-${suffix}`;
  const target = await harness.targets.register({ projectId, displayName: 'Jobs', defaultRegion: 'us-central1' });
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
    VALUES ($1, $2, 'job', 'cleanup', 'us-central1') RETURNING id`, [org, target.id]);
  return { target, id, key: `projects/${projectId}/locations/us-central1/jobs/cleanup` };
}

test('scopes detail to the organization and requires all same-region Protected confirmations for external writes', async () => {
  const { id, target } = await fixture('protection');
  const port = new FakeJobsAdapter();
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'Job aliases' });
  const protectedAliases = [];
  for (const name of ['critical-one', 'critical-two']) {
    protectedAliases.push(await apps.createEnvironment(app.id, { cloudTargetId: target.id, name, protectionTier: 'protected' }));
  }
  const ops = jobs(harness.pool, operator, port);
  const outsider = jobs(harness.pool, { ...operator, organizationId: randomUUID() }, port);
  const admin = jobs(harness.pool, { ...operator }, port);
  await expect(outsider.detail('external', id)).rejects.toMatchObject({ status: 404 });
  // Any signed-in account may run it, but only after typing every protected Environment name.
  await expect(ops.run('external', id, { externalWriteConfirmed: true })).rejects.toMatchObject({ code: 'protected_confirmation_required' });
  const confirmations = protectedAliases.map(alias => ({ environmentId: alias.id, confirmationText: alias.name }));
  await expect(admin.detail('external', id)).resolves.toMatchObject({
    protectedEnvironments: expect.arrayContaining(protectedAliases.map(({ id, name }) => ({ id, name }))),
    capability: { canRun: true, requiresExternalWriteConfirmation: true },
  });
  await expect(admin.run('external', id, {})).rejects.toMatchObject({ code: 'external_write_confirmation_required' });
  await expect(admin.run('external', id, {
    externalWriteConfirmed: true, protectedEnvironmentConfirmations: confirmations.slice(0, 1),
  })).rejects.toMatchObject({ code: 'protected_confirmation_required' });
  expect(port.calls).toHaveLength(0);
  await expect(admin.run('external', id, {
    externalWriteConfirmed: true, protectedEnvironmentConfirmations: confirmations,
  })).resolves.toMatchObject({ submission: { operationName: expect.any(String) } });
});

test('serializes submission, writes requested first, and audits only override keys and counts', async () => {
  const { id, target, key } = await fixture('audit');
  const port = new FakeJobsAdapter();
  port.configurations.set(key, {
    containers: [{ name: 'first', env: [] }, { name: 'second', env: [] }], conditions: [], secretVolumes: [],
  });
  const ops = jobs(harness.pool, operator, port);
  const audit = () => harness.pool.query('SELECT action, outcome, details FROM audit_log WHERE cloud_target_id=$1 AND action LIKE $2 ORDER BY id',
    [target.id, 'job_%']).then(result => result.rows);
  const input = {
    externalWriteConfirmed: true, containerName: 'second', args: ['secret-arg'],
    env: [{ name: 'EXTRA', value: 'secret-env' }], taskCount: 2, timeoutSeconds: 30,
  };
  await expect(ops.run('external', id, { externalWriteConfirmed: true, args: ['flag'] })).rejects.toMatchObject({ code: 'invalid_container' });
  const actual = port.runJob.bind(port);
  vi.spyOn(port, 'runJob').mockImplementationOnce(async (job, request) => {
    expect((await audit()).at(-1)).toMatchObject({ outcome: 'requested' });
    await expect(ops.run('external', id, input)).rejects.toMatchObject({ code: 'resource_busy' });
    return actual(job, request);
  });
  const result = await ops.run('external', id, input);
  const rows = await audit();
  expect(rows.map(row => row.outcome)).toEqual(['requested', 'rejected', 'requested', 'accepted']);
  expect(rows.at(-1)).toMatchObject({
    action: 'job_run_override', details: {
      correlationId: result.correlationId, envKeys: ['EXTRA'], argCount: 1, containerName: 'second',
      taskCount: 2, timeoutSeconds: 30, actor: operator.actor,
    },
  });
  expect(JSON.stringify({ rows, calls: port.calls })).not.toMatch(/secret-(arg|env)/);
  const { executions: [execution] } = await ops.executions('external', id, new URLSearchParams());
  await expect(ops.cancel('external', id, execution.name, { externalWriteConfirmed: true, expectedExecutionUid: 'stale' }))
    .rejects.toMatchObject({ code: 'execution_identity_changed' });
  await expect(ops.cancel('external', id, execution.name, { externalWriteConfirmed: true, expectedExecutionUid: execution.uid }))
    .resolves.toHaveProperty('submission');
  expect((await ops.executions('external', id, new URLSearchParams())).executions[0].status).toBe('cancelled');

  port.failures.set('runJob', new JobError('submission_unknown', 'Unknown.', 502));
  await expect(ops.run('external', id, input)).rejects.toMatchObject({ code: 'submission_unknown', correlationId: expect.any(String) });
  expect((await audit()).at(-1)).toMatchObject({ outcome: 'unknown', details: { errorCode: 'submission_unknown' } });
});

test('replays keyed Job runs and never resubmits after a lost response', async () => {
  const { id } = await fixture('idempotency');
  const port = new FakeJobsAdapter();
  const service = jobs(harness.pool, operator, port);
  const input = { externalWriteConfirmed: true, requestId: randomUUID(), taskCount: 2 };
  const run = vi.spyOn(port, 'runJob');
  let originalCorrelationId: string | undefined;
  run.mockImplementationOnce(async () => {
    const { rows: [record] } = await harness.pool.query(`SELECT status, correlation_id FROM job_run_requests
      WHERE organization_id = $1 AND resource_id = $2 AND request_id = $3`, [org, id, input.requestId]);
    expect(record.status).toBe('pending');
    originalCorrelationId = record.correlation_id;
    await expect(service.run('external', id, input)).rejects.toMatchObject({
      status: 503, code: 'submission_unknown', correlationId: originalCorrelationId,
    });
    throw new JobError('submission_unknown', 'Cloud Run response was lost.', 502);
  });

  const first = service.run('external', id, input);
  await expect(first).rejects.toMatchObject({ status: 503, code: 'submission_unknown' });
  await expect(first).rejects.toMatchObject({ correlationId: originalCorrelationId });
  await expect(harness.pool.query(`SELECT status, request_hash, response_json FROM job_run_requests
    WHERE organization_id = $1 AND resource_id = $2 AND request_id = $3`, [org, id, input.requestId]))
    .resolves.toMatchObject({
      rows: [{ status: 'submission_unknown', request_hash: expect.stringMatching(/^[0-9a-f]{64}$/), response_json: null }],
    });
  await expect(service.run('external', id, input)).rejects.toMatchObject({
    status: 503, code: 'submission_unknown', correlationId: originalCorrelationId,
  });
  await expect(service.run('external', id, { ...input, taskCount: 3 }))
    .rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  expect(run).toHaveBeenCalledOnce();

  const requestId = randomUUID();
  const accepted = await service.run('external', id, { ...input, requestId });
  await expect(service.run('external', id, { requestId: requestId.toUpperCase(), taskCount: 2, externalWriteConfirmed: true }))
    .resolves.toEqual(accepted);
  expect(run).toHaveBeenCalledTimes(2);

  const rejected = { ...input, requestId: randomUUID(), containerName: 'missing' };
  const error = { status: 400, code: 'invalid_container' };
  await expect(service.run('external', id, rejected)).rejects.toMatchObject(error);
  await expect(service.run('external', id, rejected)).rejects.toMatchObject(error);
  await expect(harness.pool.query('SELECT status FROM job_run_requests WHERE request_id = $1', [rejected.requestId]))
    .resolves.toMatchObject({ rows: [{ status: 'failed' }] });
  expect(run).toHaveBeenCalledTimes(2);
});

test('replays the saved Job receipt after the accepted audit write fails', async () => {
  const { id, target } = await fixture('accepted-audit');
  const port = new FakeJobsAdapter();
  const run = vi.spyOn(port, 'runJob');
  const service = jobs(harness.pool, operator, port);
  const input = { externalWriteConfirmed: true, requestId: randomUUID() };
  await harness.pool.query(`ALTER TABLE audit_log ADD CONSTRAINT test_reject_accepted_job_audit
    CHECK (cloud_target_id <> '${target.id}' OR action <> 'job_run_override' OR outcome <> 'accepted')`);
  try {
    await expect(service.run('external', id, input)).rejects.toMatchObject({ status: 503, code: 'submission_unknown' });
    const { rows: [receipt] } = await harness.pool.query('SELECT status, response_json FROM job_run_requests WHERE request_id = $1', [input.requestId]);
    expect(receipt).toMatchObject({ status: 'submitted', response_json: { submission: { operationName: expect.any(String) } } });
    await expect(service.run('external', id, input)).resolves.toEqual(receipt.response_json);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    await harness.pool.query('ALTER TABLE audit_log DROP CONSTRAINT test_reject_accepted_job_audit');
  }
});

test('blocks unprovisioned managed Jobs and disconnected targets', async () => {
  const { id, target } = await fixture('blocked');
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'Pending Job' });
  const env = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'test', protectionTier: 'standard' });
  const { rows: [{ id: managedId }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status, compute_driver)
    VALUES ($1, $2, 'job', 'waiting', '{}', 'pending', 'cloud_run') RETURNING id`, [org, env.id]);
  const port = new FakeJobsAdapter();
  const ops = jobs(harness.pool, operator, port);
  await expect(ops.run('managed', managedId, {})).rejects.toMatchObject({ code: 'not_provisioned' });
  await harness.targets.disconnect(target.id, { confirmProjectId: target.projectId });
  await expect(ops.observe('external', id)).rejects.toMatchObject({ code: 'target_disconnected' });
  expect(port.calls).toHaveLength(0);
});

test('blocks structural, teardown, and ownership reservations and supports managed schedule changes', async () => {
  const { target, key } = await fixture('admission');
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'Scheduled Job' });
  const env = await apps.createEnvironment(app.id, { cloudTargetId: target.id, name: 'test', protectionTier: 'standard' });
  const spec = { schedule: '0 0 * * *' };
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver)
    VALUES ($1, $2, 'job', 'cleanup', $3, $3, 'healthy', 'cloud_run') RETURNING id`, [org, env.id, spec]);
  const digest = createHash('sha256').update(`${org}/${env.id}`).digest('hex').slice(0, 20);
  const schedulerName = `projects/${target.projectId}/locations/us-central1/jobs/soldeck-${digest}-cleanup`;
  const port = new FakeJobsAdapter();
  port.schedules.set(key, [{ name: schedulerName, location: 'us-central1', state: 'ENABLED', consoleUrl: 'https://example.test' }]);
  const service = jobs(harness.pool, operator, port);
  const input = { schedulerName, action: 'pause' };
  await expect(service.detail('managed', id)).resolves.toMatchObject({ schedulerNameHint: schedulerName });

  const { rows: [change] } = await harness.pool.query(`
    INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
    VALUES ($1, $2, $3, 'plan_apply', 'planning') RETURNING id`, [org, env.id, id]);
  await expect(service.schedule('managed', id, input)).rejects.toMatchObject({ code: 'resource_busy' });
  await harness.pool.query("UPDATE structural_changes SET status='failed' WHERE organization_id=$1 AND id=$2", [org, change.id]);

  const { rows: [teardown] } = await harness.pool.query(`
    INSERT INTO environment_teardowns (organization_id, environment_id, status)
    VALUES ($1, $2, 'awaiting_confirmation') RETURNING id`, [org, env.id]);
  await expect(service.schedule('managed', id, input)).rejects.toMatchObject({ code: 'resource_busy' });
  await harness.pool.query("UPDATE environment_teardowns SET status='failed' WHERE organization_id=$1 AND id=$2", [org, teardown.id]);

  const { rows: [ownership] } = await harness.pool.query(`
    INSERT INTO resource_ownership_changes (organization_id, environment_id, cloud_target_id, actor, request_id,
      request_digest, action, status, project_id, region, native_name, managed_resource_id)
    VALUES ($1, $2, $3, 'test', 'request', 'digest', 'adopt', 'planning', $4, 'us-central1', 'another-resource', $5)
    RETURNING id`, [org, env.id, target.id, target.projectId, randomUUID()]);
  await expect(service.schedule('managed', id, input)).rejects.toMatchObject({ code: 'resource_busy' });
  expect(port.calls).toHaveLength(0);
  await harness.pool.query("UPDATE resource_ownership_changes SET status='failed' WHERE organization_id=$1 AND id=$2", [org, ownership.id]);
  await expect(service.schedule('managed', id, input)).resolves.toMatchObject({ schedule: { state: 'PAUSED' } });
  await expect(service.schedule('managed', id, { ...input, action: 'resume' })).resolves.toMatchObject({ schedule: { state: 'ENABLED' } });
});

