/**
 * A teardown or a project cost scan whose queued job was lost (a database restored from a backup, a
 * queue cleared, a job that ran out of tries) gets exactly one job when the worker starts and from
 * the check every minute, and never a second one beside a job it already has. Without this it stayed
 * "Planning", "Destroying" or "Running" until someone noticed.
 *
 * A running teardown stops only for reasons of its own: its lease, its time limit (with a plain
 * reason) or the worker stopping (it then carries on at the next start). A job heartbeat that looked
 * stale for a moment, as after the computer slept, does not stop it.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  type EnvironmentDestroyContext,
} from '../packages/core/src/audit-teardown';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { applications } from '../packages/db/src/applications';
import {
  AUDIT_TEARDOWN_RECOVERY_QUEUE, CLOUD_TARGET_AUDIT_QUEUE, cloudAuditsAndTeardown, costScanGaveUpReason,
  ENVIRONMENT_TEARDOWN_QUEUE, LOST_WORK_RECOVERY_LIMIT, queueLostAuditTeardownWork, runAuditTeardownWorker,
  teardownGaveUpReason, teardownTimeLimitReason, type AuditTeardownWorkerOptions,
} from '../packages/db/src/audit-teardown';
import { createDatabase, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const ORG = DEFAULT_ORGANIZATION_ID;
let harness: Awaited<ReturnType<typeof createHarness>>;
let cloudTargetId: string;

beforeAll(async () => {
  harness = await createHarness();
  const target = await harness.targets.register({
    projectId: 'soldeck-teardown-queue', displayName: 'Teardown queue', defaultRegion: 'us-central1',
  });
  cloudTargetId = target.id;
});
afterAll(async () => { await harness?.close(); });

/** Holds every destroy preview until `release()`: the job stays running meanwhile. */
class HeldDestroyAdapter extends FakeEnvironmentDestroyAdapter {
  private open!: () => void;
  private gate = new Promise<void>(resolve => { this.open = resolve; });
  planned = 0;
  override async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>) {
    this.planned += 1;
    await this.gate;
    return super.planEnvironmentDestroy(context);
  }
  release() { this.open(); }
}

/** A destroy preview that runs until `release()`, or until it is stopped through its signal, as an OpenTofu command does. */
class LongPlan extends FakeEnvironmentDestroyAdapter {
  private open!: () => void;
  private gate = new Promise<void>(resolve => { this.open = resolve; });
  started = 0;
  stoppedWith: string | null = null;
  override async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>) {
    this.started += 1;
    await new Promise<void>((resolve, reject) => {
      void this.gate.then(resolve);
      context.signal?.addEventListener('abort', () => {
        const reason = context.signal?.reason as unknown;
        this.stoppedWith = reason instanceof Error ? reason.message : String(reason);
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      }, { once: true });
    });
    return super.planEnvironmentDestroy(context);
  }
  release() { this.open(); }
}

async function stopWorkers() {
  for (const queue of [ENVIRONMENT_TEARDOWN_QUEUE, CLOUD_TARGET_AUDIT_QUEUE, AUDIT_TEARDOWN_RECOVERY_QUEUE]) {
    await harness.boss.offWork(queue);
  }
}

async function environment() {
  const app = applications(harness.pool, ORG);
  const application = await app.createApplication({ name: `Queue ${randomUUID().slice(0, 6)}` });
  return app.createEnvironment(application.id, { reviewChanges: false, name: 'dev', protectionTier: 'standard', cloudTargetId }, new Set(['review_changes_off']));
}

/** A teardown row as a restored database has it: in progress, with no job in the queue. */
async function teardownWithoutJob(status: string) {
  const env = await environment();
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO environment_teardowns
    (organization_id, environment_id, status, confirmation_token)
    VALUES ($1, $2, $3, CASE WHEN $3 = 'awaiting_confirmation' THEN gen_random_uuid() END) RETURNING id`, [ORG, env.id, status]);
  return row!.id;
}

async function jobsOf(queue: string, key: 'teardownId' | 'auditId', id: string) {
  return (await harness.pool.query<{ id: string; state: string }>(
    `SELECT id, state FROM pgboss.job WHERE name = $1 AND data->>$2 = $3 ORDER BY created_on`, [queue, key, id])).rows;
}

const teardownStatus = async (id: string) => (await harness.pool.query<{ status: string }>(
  'SELECT status FROM environment_teardowns WHERE id = $1', [id])).rows[0]!.status;
const auditStatus = async (id: string) => (await harness.pool.query<{ status: string }>(
  'SELECT status FROM cloud_audits WHERE id = $1', [id])).rows[0]!.status;

test('a teardown that lost its job gets one at worker start, and a second start adds none', async () => {
  const destroy = new HeldDestroyAdapter();
  const planning = await teardownWithoutJob('planning');
  const waiting = await teardownWithoutJob('awaiting_confirmation');
  const start = () => runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy);
  try {
    await start();
    expect(await jobsOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', planning)).toHaveLength(1);
    // The job is picked up and is now running (held in the destroy preview).
    await expect.poll(() => destroy.planned, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(1);

    // The worker starts again while that job runs: no second job.
    await start();
    expect(await jobsOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', planning)).toHaveLength(1);
    // A teardown that waits for the user's approval waits for the user, not for a job.
    expect(await jobsOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', waiting)).toHaveLength(0);

    destroy.release();
    await expect.poll(() => teardownStatus(planning), { timeout: WAIT_TIME_MS, interval: 100 }).toBe('destroyed');
    expect(destroy.planned).toBe(1);
  } finally {
    destroy.release();
    await stopWorkers();
  }
});

test('a cost scan that lost its job, queued or stopped mid-run, gets one at worker start', async () => {
  const insertAudit = async (status: 'queued' | 'running') => (await harness.pool.query<{ id: string }>(`INSERT INTO cloud_audits
    (organization_id, cloud_target_id, status, worker_lease_token, worker_lease_expires_at)
    VALUES ($1, $2, $3, CASE WHEN $3 = 'running' THEN gen_random_uuid() END,
      CASE WHEN $3 = 'running' THEN clock_timestamp() - interval '1 minute' END) RETURNING id`,
  [ORG, cloudTargetId, status])).rows[0]!.id;
  const queued = await insertAudit('queued');
  const stopped = await insertAudit('running');
  const start = () => runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), new FakeEnvironmentDestroyAdapter());
  try {
    await start();
    await start();
    await expect.poll(() => auditStatus(queued), { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    await expect.poll(() => auditStatus(stopped), { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    expect(await jobsOf(CLOUD_TARGET_AUDIT_QUEUE, 'auditId', queued)).toHaveLength(1);
    expect(await jobsOf(CLOUD_TARGET_AUDIT_QUEUE, 'auditId', stopped)).toHaveLength(1);
  } finally {
    await stopWorkers();
  }
});

const liveJobs = async (id: string) => (await harness.pool.query<{ state: string }>(
  `SELECT state::text FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2 AND state IN ('created', 'retry', 'active')`,
  [ENVIRONMENT_TEARDOWN_QUEUE, id])).rows;
const teardownRow = async (id: string) => (await harness.pool.query<{ status: string; leaseHeld: boolean; reason: string | null }>(
  `SELECT status, coalesce(worker_lease_expires_at > clock_timestamp(), false) AS "leaseHeld", recovery_reason AS reason
   FROM environment_teardowns WHERE id = $1`, [id])).rows[0]!;

test('a teardown job failed by a stale heartbeat while its run is alive does not stop the run', async () => {
  // pg-boss refreshes the heartbeat every second here (60 s in Soldeck), so the lost claim is noticed at once.
  type Work = (name: string, ...rest: unknown[]) => Promise<string>;
  const boss = harness.boss as unknown as { work: Work };
  const work = boss.work;
  let jobSignal: AbortSignal | undefined;
  let jobId: string | undefined;
  boss.work = (name, ...rest) => {
    if (name !== ENVIRONMENT_TEARDOWN_QUEUE || typeof rest[1] !== 'function') return work.call(harness.boss, name, ...rest);
    const handler = rest[1] as (jobs: { id: string; signal: AbortSignal }[]) => Promise<unknown>;
    return work.call(harness.boss, name, { ...(rest[0] as object), heartbeatRefreshSeconds: 1 },
      async (jobs: { id: string; signal: AbortSignal }[]) => {
        jobSignal = jobs[0]!.signal;
        jobId = jobs[0]!.id;
        return handler(jobs);
      });
  };
  const destroy = new LongPlan();
  const teardown = await teardownWithoutJob('planning');
  try {
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy);
    await expect.poll(() => destroy.started, { timeout: WAIT_TIME_MS, interval: 25 }).toBe(1);
    // What pg-boss's supervisor does to a job whose heartbeat is older than its limit (the computer
    // slept for three minutes): it fails the job while the worker is still at work.
    await harness.boss.fail(ENVIRONMENT_TEARDOWN_QUEUE, jobId!);
    // The worker's next refresh finds the claim gone and aborts pg-boss's job signal.
    await expect.poll(() => jobSignal?.aborted, { timeout: WAIT_TIME_MS, interval: 25 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 250));
    // The teardown's own lease is still held, so its command goes on.
    expect(destroy.stoppedWith).toBeNull();
    expect(await teardownRow(teardown)).toMatchObject({ status: 'planning', leaseHeld: true, reason: null });

    destroy.release();
    await expect.poll(async () => (await teardownRow(teardown)).status, { timeout: WAIT_TIME_MS, interval: 25 }).toBe('destroyed');
    expect(destroy.started).toBe(1);
  } finally {
    boss.work = work;
    destroy.release();
    await stopWorkers();
  }
});

test('a teardown still running at its time limit is stopped and says why in plain words', async () => {
  const destroy = new LongPlan();
  const teardown = await teardownWithoutJob('planning');
  const options: AuditTeardownWorkerOptions = { teardownTimeLimitMs: 250 };
  try {
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy, options);
    await expect.poll(async () => (await teardownRow(teardown)).status, { timeout: WAIT_TIME_MS, interval: 25 }).toBe('recovery_required');
    const reason = teardownTimeLimitReason(250);
    expect(reason).toMatch(/^Soldeck stopped this teardown because it was still running after 1 minute\./);
    expect(destroy.stoppedWith).toBe(reason);
    expect(await teardownRow(teardown)).toEqual({ status: 'recovery_required', leaseHeld: false, reason });
    const { rows: [entry] } = await harness.pool.query<{ details: { errorMessage: string; phase: string } }>(
      `SELECT details FROM audit_log WHERE action = 'environment_teardown_recovery_required'
       AND details->>'teardownId' = $1`, [teardown]);
    expect(entry?.details).toMatchObject({ errorMessage: reason, phase: 'planning' });
  } finally {
    destroy.release();
    await stopWorkers();
  }
});

test('a teardown running when the worker stops keeps its status and one job, and is not left for the user', async () => {
  const destroy = new LongPlan();
  const teardown = await teardownWithoutJob('planning');
  const stopping = new AbortController();
  try {
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy, { stopping: stopping.signal });
    await expect.poll(() => destroy.started, { timeout: WAIT_TIME_MS, interval: 25 }).toBe(1);
    stopping.abort();
    await expect.poll(async () => (await teardownRow(teardown)).leaseHeld, { timeout: WAIT_TIME_MS, interval: 25 }).toBe(false);
    expect(destroy.stoppedWith).not.toBeNull();
    expect(await teardownRow(teardown)).toEqual({ status: 'planning', leaseHeld: false, reason: null });
    // Wait until the handed-back job is picked up by the stopping worker and deferred to `retry`
    // rather than starting the destroy again.
    await expect.poll(async () => (await liveJobs(teardown)).map(job => job.state),
      { timeout: WAIT_TIME_MS, interval: 25 }).toEqual(['retry']);
    expect(await liveJobs(teardown)).toHaveLength(1);
    expect(destroy.started).toBe(1);
  } finally {
    destroy.release();
    await stopWorkers();
  }
});

test('the check every minute gives a teardown whose job ran out of tries one job, never two', async () => {
  const destroy = new HeldDestroyAdapter();
  try {
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy);
    // Lost after the worker started: its last try failed.
    const teardown = await teardownWithoutJob('planning');
    await harness.boss.send(AUDIT_TEARDOWN_RECOVERY_QUEUE, {});
    await expect.poll(() => destroy.planned, { timeout: WAIT_TIME_MS, interval: 25 }).toBe(1);
    expect(await jobsOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown)).toHaveLength(1);

    // Checks at the same moment, and while the job runs: still one job.
    const [, , recoveryJobId] = await Promise.all([
      queueLostAuditTeardownWork(harness.pool, harness.boss),
      queueLostAuditTeardownWork(harness.pool, harness.boss),
      harness.boss.send(AUDIT_TEARDOWN_RECOVERY_QUEUE, {}),
    ]);
    await expect.poll(
      async () => (await harness.boss.getJobById(AUDIT_TEARDOWN_RECOVERY_QUEUE, recoveryJobId!))?.state,
      { timeout: WAIT_TIME_MS, interval: 25 },
    ).toBe('completed');
    expect(await jobsOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown)).toHaveLength(1);

    destroy.release();
    await expect.poll(() => teardownStatus(teardown), { timeout: WAIT_TIME_MS, interval: 25 }).toBe('destroyed');
  } finally {
    destroy.release();
    await stopWorkers();
  }
});

test('checks at the same moment send one job for a teardown that has none', async () => {
  // No worker runs here, so the jobs stay queued and can be counted.
  const teardown = await teardownWithoutJob('destroying');
  const checks = createDatabase(String(harness.pool.options.connectionString));
  checks.options.max = 3;
  const holder = await checks.connect();
  try {
    // Hold every insert into the queue until the first check is blocked on pgboss.job and the
    // second check is waiting behind it on the advisory lock.
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE pgboss.job IN EXCLUSIVE MODE');
    const both = Promise.all([queueLostAuditTeardownWork(checks, harness.boss), queueLostAuditTeardownWork(checks, harness.boss)]);
    await expect.poll(async () => {
      const { rows: [counts] } = await harness.pool.query<{ jobWaiters: number; advisoryWaiters: number }>(`
        SELECT
          count(*) FILTER (WHERE locktype = 'relation' AND relation IN (
            SELECT 'pgboss.job'::regclass UNION SELECT inhrelid FROM pg_inherits WHERE inhparent = 'pgboss.job'::regclass
          ))::int AS "jobWaiters",
          count(*) FILTER (WHERE locktype = 'advisory')::int AS "advisoryWaiters"
        FROM pg_locks WHERE NOT granted`);
      return counts;
    }, { timeout: WAIT_TIME_MS, interval: 25 }).toEqual({ jobWaiters: 1, advisoryWaiters: 1 });
    await holder.query('COMMIT');
    await both;
    expect(await jobsOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown)).toHaveLength(1);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    holder.release();
    await checks.end();
    await harness.pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2`, [ENVIRONMENT_TEARDOWN_QUEUE, teardown]);
    await harness.pool.query(`UPDATE environment_teardowns SET status = 'failed', completed_at = clock_timestamp() WHERE id = $1`, [teardown]);
  }
});

/** What pg-boss leaves when a job used up its tries: the job failed, with its last error. */
async function failLiveJobs(queue: string, key: 'teardownId' | 'auditId', id: string) {
  await harness.pool.query(`UPDATE pgboss.job SET state = 'failed', completed_on = now(), output = '{"message": "boom"}'::jsonb
    WHERE name = $1 AND data->>$2 = $3 AND state IN ('created', 'retry', 'active')`, [queue, key, id]);
}
const recoveriesOf = async (queue: string, key: 'teardownId' | 'auditId', id: string) => (await harness.pool.query<{ recoveries: number | null }>(
  `SELECT (data->>'recoveries')::int AS recoveries FROM pgboss.job WHERE name = $1 AND data->>$2 = $3 ORDER BY created_on`,
  [queue, key, id])).rows.map(row => row.recoveries);

test('a teardown whose jobs keep failing is given up after a fixed number of recoveries, and Retry starts the count again', async () => {
  const teardown = await teardownWithoutJob('destroying');
  // No worker runs: each check's job is failed as a job that used up its tries is. Each check reads
  // the count from the database, as a check after a restart does.
  for (let recovery = 1; recovery <= LOST_WORK_RECOVERY_LIMIT; recovery++) {
    await queueLostAuditTeardownWork(harness.pool, harness.boss);
    expect(await liveJobs(teardown)).toHaveLength(1);
    await failLiveJobs(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown);
  }
  expect(await recoveriesOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown)).toEqual([1, 2, 3]);

  // The next check gives up: the teardown waits for the user, says why, and gets no more jobs.
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  expect(await liveJobs(teardown)).toHaveLength(0);
  expect(await teardownRow(teardown)).toEqual({ status: 'recovery_required', leaseHeld: false, reason: teardownGaveUpReason() });
  expect(teardownGaveUpReason()).toMatch(/^Soldeck tried this teardown 12 times and it failed each time, so it stopped trying\./);
  const { rows: [entry] } = await harness.pool.query<{ details: Record<string, unknown> }>(
    `SELECT details FROM audit_log WHERE action = 'environment_teardown_recovery_required' AND details->>'teardownId' = $1`, [teardown]);
  expect(entry?.details).toMatchObject({ errorMessage: teardownGaveUpReason(), phase: 'destroying', attempts: 12, lastError: 'boom' });

  // Prepare again (the user's Retry) queues a job without a count; when it also runs out of tries,
  // the check starts counting from one.
  await cloudAuditsAndTeardown(harness.pool, harness.boss, ORG).reconcileEnvironmentTeardown(teardown, { action: 'replan' });
  await failLiveJobs(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown);
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  expect((await recoveriesOf(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown)).slice(-2)).toEqual([null, 1]);
  await harness.pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2`, [ENVIRONMENT_TEARDOWN_QUEUE, teardown]);
  await harness.pool.query(`UPDATE environment_teardowns SET status = 'failed', completed_at = clock_timestamp() WHERE id = $1`, [teardown]);
});

test('a cost scan whose jobs keep failing ends as failed with a plain reason after the same number of recoveries', async () => {
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO cloud_audits (organization_id, cloud_target_id, status)
    VALUES ($1, $2, 'queued') RETURNING id`, [ORG, cloudTargetId]);
  const audit = row!.id;
  for (let recovery = 1; recovery <= LOST_WORK_RECOVERY_LIMIT; recovery++) {
    await queueLostAuditTeardownWork(harness.pool, harness.boss);
    await failLiveJobs(CLOUD_TARGET_AUDIT_QUEUE, 'auditId', audit);
  }
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  expect(await recoveriesOf(CLOUD_TARGET_AUDIT_QUEUE, 'auditId', audit)).toEqual([1, 2, 3]);
  const { rows: [scan] } = await harness.pool.query<{ status: string; error: string; done: boolean }>(
    'SELECT status, error_message AS error, completed_at IS NOT NULL AS done FROM cloud_audits WHERE id = $1', [audit]);
  expect(scan).toEqual({ status: 'failed', error: costScanGaveUpReason(), done: true });
});

test('a teardown that finishes by itself and lost its next try gets it back, until its deadline, then waits for the user', async () => {
  const { teardownFinishingReason, teardownNetworkGaveUpReason } = await import('../packages/core/src/audit-teardown');
  const env = await environment();
  const until = new Date(Date.now() + 60 * 60_000);
  const planRef = randomUUID();
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO environment_teardowns
    (organization_id, environment_id, status, plan_ref, plan_digest, confirmed_plan_digest, recovery_reason)
    VALUES ($1, $2, 'recovery_required', $5, $3, $3, $4) RETURNING id`, [ORG, env.id, 'a'.repeat(64), teardownFinishingReason(until), planRef]);
  const teardown = row!.id;
  // Its last try was lost (it used up its tries): the check sends the same try again, same plan, same deadline.
  await harness.boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { organizationId: ORG, teardownId: teardown, reconcilePlanRef: planRef,
    networkWaitUntil: until.toISOString() });
  await failLiveJobs(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown);
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  const { rows: sent } = await harness.pool.query<{ data: Record<string, unknown> }>(`SELECT data FROM pgboss.job
    WHERE name = $1 AND data->>'teardownId' = $2 AND state = 'created'`, [ENVIRONMENT_TEARDOWN_QUEUE, teardown]);
  expect(sent.map(job => job.data)).toEqual([expect.objectContaining({ reconcilePlanRef: planRef, networkWaitUntil: until.toISOString(), recoveries: 1 })]);

  // Past the deadline: back to the user with what to do, and no more tries.
  await harness.pool.query(`UPDATE pgboss.job SET data = data || jsonb_build_object('networkWaitUntil', $3::text)
    WHERE name = $1 AND data->>'teardownId' = $2`, [ENVIRONMENT_TEARDOWN_QUEUE, teardown, new Date(Date.now() - 1000).toISOString()]);
  await failLiveJobs(ENVIRONMENT_TEARDOWN_QUEUE, 'teardownId', teardown);
  await queueLostAuditTeardownWork(harness.pool, harness.boss);
  const { rows: [after] } = await harness.pool.query<{ reason: string }>(
    'SELECT recovery_reason AS reason FROM environment_teardowns WHERE id = $1', [teardown]);
  expect(after!.reason).toBe(teardownNetworkGaveUpReason());
  const { rowCount } = await harness.pool.query(`SELECT 1 FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2
    AND state IN ('created', 'retry', 'active')`, [ENVIRONMENT_TEARDOWN_QUEUE, teardown]);
  expect(rowCount).toBe(0);
  await harness.pool.query(`UPDATE environment_teardowns SET status = 'failed', completed_at = clock_timestamp() WHERE id = $1`, [teardown]);
});
