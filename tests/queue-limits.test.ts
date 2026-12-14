/**
 * The time limit pg-boss gives a running job must be longer than the job's longest real run: when it
 * runs out, pg-boss marks the job failed, uses up one of its tries and runs it once more after the
 * first run ends. Queues with long runs send a heartbeat, so a worker that stopped is still noticed
 * within minutes. For a teardown the run's real end is its own time limit, so the queue's limit is
 * compared with that.
 */
import { afterAll, beforeAll, expect, test } from 'vitest';
import { TOFU_COMMAND_TIMEOUT_MS } from '../apps/worker/src/tofu-command';
import { APPLICATION_DELETION_QUEUE, ensureApplicationDeletionQueue } from '../packages/db/src/application-deletion';
import {
  CLOUD_TARGET_AUDIT_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE, ensureAuditTeardownQueues, TEARDOWN_TIME_LIMIT_MS,
} from '../packages/db/src/audit-teardown';
import { putBackJobs } from '../packages/db/src/background-work';
import { DEPLOYMENT_QUEUE, ensureDeploymentQueue } from '../packages/db/src/deployments';
import { ensureStructuralQueue, STRUCTURAL_CHANGE_QUEUE } from '../packages/db/src/managed-resources';
import { JOB_HEARTBEAT_SECONDS } from '../packages/db/src/queue-limits';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

const MINUTE = 60;
const TOFU_COMMAND = TOFU_COMMAND_TIMEOUT_MS / 1000;
/** Cloud Run, Cloud Build and Cloud SQL operations are waited on for up to 450 polls, two seconds apart. */
const OPERATION_WAIT = 450 * 2;

/** The longest run of one job of each queue, from the limits of the steps it runs (docs/adr/0004). */
const longestRun: Record<string, number> = {
  // The teardown handler stops itself at its own limit, so no teardown job runs longer.
  [ENVIRONMENT_TEARDOWN_QUEUE]: TEARDOWN_TIME_LIMIT_MS / 1000,
  // A plan, then its apply in the same job: init, plan and show twice, recheck, apply, check.
  [STRUCTURAL_CHANGE_QUEUE]: 12 * TOFU_COMMAND,
  // Build, a migration and a rollout of a service (staged, then promoted).
  [DEPLOYMENT_QUEUE]: 5 * OPERATION_WAIT,
  // One Cloud Run delete (waited on for up to 10 minutes), its reads and the records clean-up.
  [APPLICATION_DELETION_QUEUE]: 15 * MINUTE,
  // Reads only, each given up after 45 seconds.
  [CLOUD_TARGET_AUDIT_QUEUE]: 15 * MINUTE,
};
const withHeartbeat = [ENVIRONMENT_TEARDOWN_QUEUE, STRUCTURAL_CHANGE_QUEUE, DEPLOYMENT_QUEUE, APPLICATION_DELETION_QUEUE];

async function queueSettings(name: string) {
  const { rows: [row] } = await harness.pool.query<{ expire: number; heartbeat: number | null }>(
    'SELECT expire_seconds AS expire, heartbeat_seconds AS heartbeat FROM pgboss.queue WHERE name = $1', [name]);
  return row!;
}

async function ensureAll() {
  await ensureAuditTeardownQueues(harness.boss);
  await ensureStructuralQueue(harness.boss);
  await ensureDeploymentQueue(harness.boss);
  await ensureApplicationDeletionQueue(harness.boss);
}

test('every queue gives its jobs more time than their longest run, and long ones send a heartbeat', async () => {
  await ensureAll();
  for (const [name, seconds] of Object.entries(longestRun)) {
    const settings = await queueSettings(name);
    expect({ name, enough: settings.expire > seconds }).toEqual({ name, enough: true });
    expect({ name, heartbeat: settings.heartbeat }).toEqual({
      name, heartbeat: withHeartbeat.includes(name) ? JOB_HEARTBEAT_SECONDS : null,
    });
  }
});

test("a teardown's own time limit leaves room for a long real teardown", () => {
  // Preview, recheck and destroy: about ten OpenTofu commands, which in a real teardown end long
  // before their limit, plus Cloud SQL deletions of usually under half an hour (waited on for up to
  // 45 minutes). Room for eight commands that each run to their 90-minute limit.
  expect(TEARDOWN_TIME_LIMIT_MS / 1000).toBeGreaterThanOrEqual(8 * TOFU_COMMAND);
});

test('a queue an older version created with the old limits gets the new ones at start', async () => {
  for (const name of withHeartbeat) await harness.boss.updateQueue(name, { expireInSeconds: 900, heartbeatSeconds: null } as never);
  await ensureAll();
  for (const name of withHeartbeat) {
    const settings = await queueSettings(name);
    expect({ name, expire: settings.expire > longestRun[name]!, heartbeat: settings.heartbeat })
      .toEqual({ name, expire: true, heartbeat: JOB_HEARTBEAT_SECONDS });
  }
});

test('a job queued with the old limits takes on the new ones when it is put back', async () => {
  await ensureAll();
  const id = await harness.boss.send(APPLICATION_DELETION_QUEUE, { organizationId: 'x', deletionId: 'old-job' }, { expireInSeconds: 900 });
  await harness.pool.query('UPDATE pgboss.job SET heartbeat_seconds = NULL WHERE id = $1', [id]);
  await harness.pool.query(`UPDATE pgboss.job SET state = 'active', started_on = now() WHERE id = $1`, [id]);
  await putBackJobs(harness.pool, APPLICATION_DELETION_QUEUE, [id!], 60);
  const { rows: [job] } = await harness.pool.query<{ state: string; expire: number; heartbeat: number | null }>(
    'SELECT state, expire_seconds AS expire, heartbeat_seconds AS heartbeat FROM pgboss.job WHERE id = $1', [id]);
  expect(job).toEqual({ state: 'created', expire: (await queueSettings(APPLICATION_DELETION_QUEUE)).expire, heartbeat: JOB_HEARTBEAT_SECONDS });
  expect(job!.expire).toBeGreaterThan(900);
  await harness.pool.query('DELETE FROM pgboss.job WHERE id = $1', [id]);
});
