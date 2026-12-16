/**
 * How long a background job may run, and how the queue notices a worker that stopped.
 *
 * pg-boss gives every running job a time limit (`expireInSeconds`). What pg-boss 12.39 does when it
 * runs out (manager.js, `#processJobs` and `#awaitHandlerOverrun`): it marks the job failed, aborts
 * the job's signal, and holds the worker until the handler returns; the worker fetches nothing
 * meanwhile, and the job's retry runs after the first run has ended. Soldeck's handlers do not stop
 * on that signal, so an old, short limit never started a run twice: it cut nothing short either, but
 * it used up one of the job's tries and ran the job once more afterwards for nothing. The limit was
 * also the only way to notice a worker that stopped (a closed terminal, a crash): its job stayed
 * "running" until the limit ran out, and only then was started again.
 *
 * Queues whose jobs run long now send a heartbeat instead (`heartbeatSeconds`): while the worker is
 * alive, pg-boss refreshes the job every minute; when the refreshes stop for two minutes, the job is
 * failed and tried again. The time limit is then only the outer bound for a run that never ends, and
 * it can be as long as the work needs. A heartbeat can also look stale while the worker is alive (the
 * computer slept for a few minutes): pg-boss then fails the job and aborts its signal. That is why
 * no handler passes pg-boss's job signal on to its work; each run keeps its own lock or lease and
 * goes on, and the retry finds the work held or done.
 *
 * The limit of each queue and its longest run (docs/adr/0004):
 * - environment-teardown: `LONG_JOB_EXPIRE_SECONDS` with the heartbeat. The teardown stops itself
 *   first, at `TEARDOWN_TIME_LIMIT_MS` (12 hours, audit-teardown.ts), with a plain reason. One job
 *   runs about ten OpenTofu commands of up to 90 minutes each (preview, recheck, destroy, and after
 *   a Cloud SQL deletion, waited on for up to 45 minutes per instance, a second plan and apply).
 * - structural-change, run-deployment: `LONG_JOB_EXPIRE_SECONDS` with the heartbeat. A structural
 *   change runs plan, recheck, apply, up to four retries and a check, each OpenTofu command up to 90
 *   minutes; a deployment runs a build, its migrations and a rollout, each waited on for up to 450
 *   polls. Each run is held by its own lease or lock (the change's lease, the service's lock).
 * - application-deletion: 30 minutes with the heartbeat. A step deletes at most one resource in
 *   Google Cloud (Cloud Run is waited on for up to 10 minutes) and then hands its job back.
 * - cloud-target-audit (30 min), resource-ownership-change (30 min, four OpenTofu commands of up to
 *   5 minutes), image-cleanup-apply (60 min, 50 revisions of up to a minute), day2-operation (60 min,
 *   steps that submit and come back; the longest wait is a Cloud Run job run, up to 450 polls),
 *   project-creation (15 min, Google's project creation is waited on for up to 3 minutes), records
 *   rebuild (15 min, reads only), and the queues fed by a schedule (pg-boss's 15 minutes; each run
 *   only reads or moves work one short step on).
 */
import type { PgBoss } from 'pg-boss';

/** A job whose worker stopped refreshing it for this long is started again. pg-boss refreshes at half of it. */
export const JOB_HEARTBEAT_SECONDS = 120;

/** The outer limit of a job that sends a heartbeat and may run for hours: a day. */
export const LONG_JOB_EXPIRE_SECONDS = 24 * 60 * 60;

export interface QueueOptions {
  expireInSeconds?: number;
  heartbeatSeconds?: number;
  retryLimit?: number;
  retryDelay?: number;
}

/**
 * Creates the queue, and sets these options on a queue an older version created: `createQueue`
 * leaves an existing queue as it was. A job already queued keeps the options it was queued with,
 * until a worker puts it back (`putBackJobs` gives it the queue's heartbeat and longer limit).
 */
export async function ensureQueueOptions(boss: PgBoss, name: string, options: QueueOptions): Promise<void> {
  await boss.createQueue(name, options);
  if (typeof boss.updateQueue === 'function') await boss.updateQueue(name, options);
}
