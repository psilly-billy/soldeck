/**
 * One queued job per Application deletion: a run that has to come back later puts its own job back
 * instead of queueing a new one, and a worker that starts again adds a job only to a run that has
 * none. Without this, every check and every restart added one more job for each running deletion.
 */
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeCloudAuditAdapter } from '../packages/core/src/fakes/audit-teardown';
import { FakeGoogleResourceDeletionAdapter } from '../packages/core/src/fakes/external-resources';
import { applications } from '../packages/db/src/applications';
import { APPLICATION_DELETION_QUEUE, applicationDeletions, ensureApplicationDeletionQueue, runApplicationDeletionWorker } from '../packages/db/src/application-deletion';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const ORG = DEFAULT_ORGANIZATION_ID;
let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });


/**
 * A running deletion whose stored plan the worker cannot read, so every step fails inside Soldeck
 * and ends with "look again later" (the same answer a step gives while a teardown is still running).
 */
async function runningDeletion() {
  const app = await applications(harness.pool, ORG).createApplication({ name: `Queue ${Math.random().toString(36).slice(2, 8)}` });
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO application_deletions (organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
    VALUES ($1, $2, $3, 'running', 'dana@example.com', 'x', '{"environments": 5}') RETURNING id`, [ORG, app.id, app.name]);
  return row!.id;
}

async function jobsOf(deletionId: string) {
  return (await harness.pool.query<{ id: string; state: string }>(
    `SELECT id, state FROM pgboss.job WHERE name = $1 AND data->>'deletionId' = $2 ORDER BY created_on`,
    [APPLICATION_DELETION_QUEUE, deletionId])).rows;
}

const live = (jobs: { state: string }[]) => jobs.filter(job => ['created', 'retry', 'active'].includes(job.state));

const startWorker = () => runApplicationDeletionWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(),
  new FakeGoogleResourceDeletionAdapter(), { pollSeconds: 0.1, maxUnexpectedFailures: 1_000 });
/** A worker that stops and starts again: one handler at a time, as in Soldeck. */
async function restartWorker() {
  await harness.boss.offWork(APPLICATION_DELETION_QUEUE);
  await startWorker();
}

test('a running deletion keeps one job across its checks and across worker restarts', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const deletionId = await runningDeletion();
    const steps = () => errors.mock.calls.filter(call => String(call[0]).includes(deletionId)).length;

    // A worker that starts finds the run without a job and gives it exactly one.
    await startWorker();
    const [first] = await jobsOf(deletionId);
    expect(first).toBeTruthy();

    // Several checks go by, one second apart: still that same single job.
    await expect.poll(steps, { timeout: WAIT_TIME_MS, interval: 50 }).toBeGreaterThanOrEqual(3);
    expect((await jobsOf(deletionId)).map(job => job.id)).toEqual([first!.id]);

    // The worker starts again twice: no second job.
    await restartWorker();
    await restartWorker();
    const before = steps();
    await expect.poll(steps, { timeout: WAIT_TIME_MS, interval: 50 }).toBeGreaterThanOrEqual(before + 2);
    expect((await jobsOf(deletionId)).map(job => job.id)).toEqual([first!.id]);
    await harness.boss.offWork(APPLICATION_DELETION_QUEUE);

    // A run whose job is gone (a queue cleared, a database restored) gets exactly one at the next start.
    await harness.pool.query(`DELETE FROM pgboss.job WHERE name = $1`, [APPLICATION_DELETION_QUEUE]);
    await startWorker();
    await restartWorker();
    expect(live(await jobsOf(deletionId))).toHaveLength(1);
    await harness.boss.offWork(APPLICATION_DELETION_QUEUE);
    await harness.pool.query(`UPDATE application_deletions SET status = 'cancelled' WHERE id = $1`, [deletionId]);
  } finally {
    errors.mockRestore();
  }
});

test('a run held by a step that died comes back once the hold runs out, and extra jobs from before end', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const deletionId = await runningDeletion();
    const steps = () => errors.mock.calls.filter(call => String(call[0]).includes(deletionId)).length;
    // A worker stopped in the middle of a step: its hold on the run lasts a few more seconds (long
    // enough that a slow start of the worker below still begins inside it).
    await harness.pool.query(`UPDATE application_deletions SET worker_lease_token = gen_random_uuid(),
      worker_lease_expires_at = clock_timestamp() + interval '30 seconds' WHERE id = $1`, [deletionId]);
    // Three jobs for the same run, as an older version left them after restarts.
    for (let index = 0; index < 3; index++) {
      await harness.boss.send(APPLICATION_DELETION_QUEUE, { organizationId: ORG, deletionId });
    }
    await startWorker();
    // Wait until the worker has checked all three jobs while the hold is active: the two extras
    // end and the remaining job is put back with a later start_after, without running any step.
    await expect.poll(async () => {
      const { rows } = await harness.pool.query<{ start_after: Date; created_on: Date }>(
        `SELECT start_after, created_on FROM pgboss.job
         WHERE name = $1 AND data->>'deletionId' = $2 AND state IN ('created', 'retry', 'active')`,
        [APPLICATION_DELETION_QUEUE, deletionId],
      );
      return rows.length === 1 && rows[0]!.start_after.getTime() > rows[0]!.created_on.getTime();
    }, { timeout: WAIT_TIME_MS, interval: 50 }).toBe(true);
    expect(steps()).toBe(0);
    expect(live(await jobsOf(deletionId)).length).toBeGreaterThanOrEqual(1);
    // Let the hold run out now, then verify the run is looked at again and one job is left.
    await harness.pool.query(
      `UPDATE application_deletions SET worker_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [deletionId],
    );
    await expect.poll(steps, { timeout: WAIT_TIME_MS, interval: 50 }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => live(await jobsOf(deletionId)).length, { timeout: WAIT_TIME_MS, interval: 50 }).toBe(1);
    const before = steps();
    await expect.poll(steps, { timeout: WAIT_TIME_MS, interval: 50 }).toBeGreaterThanOrEqual(before + 2);
    expect(live(await jobsOf(deletionId))).toHaveLength(1);
    await harness.boss.offWork(APPLICATION_DELETION_QUEUE);
    await harness.pool.query(`UPDATE application_deletions SET status = 'cancelled' WHERE id = $1`, [deletionId]);
  } finally {
    errors.mockRestore();
  }
});

test('Retry right as the last step of a run ends still leaves the run one job', async () => {
  const app = await applications(harness.pool, ORG).createApplication({ name: `Retry ${Math.random().toString(36).slice(2, 8)}` });
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO application_deletions (organization_id, application_id, application_name, status, requested_by, scope_digest, plan, error_message)
    VALUES ($1, $2, $3, 'incomplete', 'dana@example.com', 'x', '{"environments": []}', 'Stopped.') RETURNING id`, [ORG, app.id, app.name]);
  const deletionId = row!.id;
  // The step that saved the run as incomplete is still finishing: its job is running for a moment more.
  const ending = await harness.boss.send(APPLICATION_DELETION_QUEUE, { organizationId: ORG, deletionId });
  await harness.pool.query(`UPDATE pgboss.job SET state = 'active', started_on = now() WHERE id = $1`, [ending]);

  await applicationDeletions(harness.pool, harness.boss, ORG).retry(app.id);
  // That job ends without coming back (the run was settled when its step looked).
  await harness.pool.query(`UPDATE pgboss.job SET state = 'completed', completed_on = now() WHERE id = $1`, [ending]);

  expect((await jobsOf(deletionId)).filter(job => ['created', 'retry'].includes(job.state))).toHaveLength(1);
  await harness.pool.query(`UPDATE application_deletions SET status = 'cancelled' WHERE id = $1`, [deletionId]);
  await harness.pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'deletionId' = $2`, [APPLICATION_DELETION_QUEUE, deletionId]);
});

test('Retry still sees the run\'s waiting job when more than 1,000 older jobs of the run are stored', async () => {
  // pg-boss's findJobs answers at most 1,000 jobs, oldest first, and keeps finished jobs until its retention
  // removes them: the waiting job is the newest, so a single call would not see it and queue a second one.
  const app = await applications(harness.pool, ORG).createApplication({ name: `Many ${Math.random().toString(36).slice(2, 8)}` });
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO application_deletions (organization_id, application_id, application_name, status, requested_by, scope_digest, plan, error_message)
    VALUES ($1, $2, $3, 'incomplete', 'dana@example.com', 'x', '{"environments": []}', 'Stopped.') RETURNING id`, [ORG, app.id, app.name]);
  const deletionId = row!.id;
  await ensureApplicationDeletionQueue(harness.boss);
  await harness.boss.insert(APPLICATION_DELETION_QUEUE, Array.from({ length: 1_001 }, () => ({ data: { organizationId: ORG, deletionId } })));
  await harness.pool.query(`UPDATE pgboss.job SET state = 'completed', completed_on = now(), created_on = now() - interval '1 hour'
    WHERE name = $1 AND data->>'deletionId' = $2`, [APPLICATION_DELETION_QUEUE, deletionId]);
  const waiting = await harness.boss.send(APPLICATION_DELETION_QUEUE, { organizationId: ORG, deletionId });

  await applicationDeletions(harness.pool, harness.boss, ORG).retry(app.id);

  expect((await jobsOf(deletionId)).filter(job => ['created', 'retry'].includes(job.state)).map(job => job.id)).toEqual([waiting]);
  await harness.pool.query(`UPDATE application_deletions SET status = 'cancelled' WHERE id = $1`, [deletionId]);
  await harness.pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'deletionId' = $2`, [APPLICATION_DELETION_QUEUE, deletionId]);
});
