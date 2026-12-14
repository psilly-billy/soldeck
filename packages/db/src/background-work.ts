/**
 * Signing out pauses background work.
 *
 * The worker starts new work only while somebody is signed in to Soldeck: there is a Soldeck session
 * and the Google account on this computer (the one the worker would act as) is that session's
 * account. Anything else is "paused":
 * - `signed_out`: no session, or no usable Google sign-in on this computer;
 * - `account_changed`: the computer's Google account is not the session's account. Work queued by
 *   one account never runs as another until the user confirms the new account in Soldeck.
 *
 * The gate is asked at the moment a job would start. Work that is already running finishes. Queued
 * jobs go back to the queue untouched (same attempt count, no failure) and are looked at again a few
 * seconds later, so they start by themselves once somebody signs in. Tests that run workers on an
 * ungated queue (tests/harness.ts) are not affected: without `gateBackgroundWork` nothing is gated.
 *
 * The worker acts as the signed-in account, so it also leaves alone every stored project
 * that account cannot reach in Google Cloud (packages/db/src/project-reach.ts). A queued job that
 * names anything in such a project goes back to the queue the same way and waits there until an
 * account that can reach the project is signed in; sweeps and polling loops skip those projects
 * (`backgroundHiddenTargets`). So a change queued by one account never runs with another account's
 * credentials on a project that other account cannot reach.
 */
import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { collectStrings, collectUuids, hiddenEntityIds, type ProjectReach } from './project-reach';

export type BackgroundWorkPauseReason = 'signed_out' | 'account_changed';

export interface BackgroundWorkState {
  paused: boolean;
  reason: BackgroundWorkPauseReason | null;
}

/** `backgroundWork` of `GET /api/auth/session`. */
export interface BackgroundWorkSummary extends BackgroundWorkState {
  /** Queued jobs that have not started (best effort). */
  waiting: number;
  /**
   * True when this install receives GitHub pushes through a webhook queue (a Pub/Sub pull
   * subscription). While work is paused those pushes wait in Google Cloud, only for as long as
   * the subscription keeps messages; the sign-in screen says so.
   */
  githubWebhookQueue?: boolean;
}

/** Whether a GitHub webhook subscription is configured (the same settings the worker reads). */
export function githubWebhookQueueConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return Boolean(env.SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION?.trim() || env.SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION?.trim());
}

const RUNNING: BackgroundWorkState = { paused: false, reason: null };

/** The rule itself. `gcloudAccount` is the Google account the worker would act as on this computer. */
export function backgroundWorkState(sessionAccount: string | null, gcloudAccount: string | null): BackgroundWorkState {
  const session = sessionAccount?.trim().toLowerCase();
  const gcloud = gcloudAccount?.trim().toLowerCase();
  if (!session || !gcloud) return { paused: true, reason: 'signed_out' };
  if (session !== gcloud) return { paused: true, reason: 'account_changed' };
  return RUNNING;
}

export interface BackgroundWorkGate {
  /** Asked whenever a job, a sweep or a polling loop is about to start work. */
  check(): Promise<BackgroundWorkState>;
  /**
   * The stored projects the signed-in account cannot reach, with the Organization they belong to.
   * Null when the worker was not told how to ask (tests of the pause alone): then nothing is hidden.
   */
  hidden?(): Promise<(ProjectReach & { organizationId: string }) | null>;
}

export interface BackgroundWorkGateDependencies {
  /** The account of the Soldeck session, or null when nobody is signed in. Read at every check. */
  readSessionAccount: () => Promise<string | null>;
  /** The Google account on this computer, or null. Cached for `gcloudCacheMs`. */
  readGcloudAccount: () => Promise<string | null>;
  /** Default 5 seconds. */
  gcloudCacheMs?: number;
  now?: () => number;
  /** One line when work pauses and one when it resumes. Never an email address. */
  log?: (line: string) => void;
  /**
   * The stored projects `account` cannot reach (`resolveProjectReach` with the worker's own Google
   * adapter). Asked whenever work is about to start; the answer itself is remembered for 15 minutes.
   */
  readHiddenProjects?: (account: string) => Promise<ProjectReach & { organizationId: string }>;
}

const PAUSE_LINES: Record<BackgroundWorkPauseReason, string> = {
  signed_out: 'Background work is paused: nobody is signed in to Soldeck. Queued work waits. Jobs already running finish.',
  account_changed: 'Background work is paused: the Google account on this computer is not the one signed in to Soldeck. ' +
    'Queued work waits until the account is confirmed in Soldeck.',
};

export function createBackgroundWorkGate(dependencies: BackgroundWorkGateDependencies): BackgroundWorkGate {
  const cacheMs = dependencies.gcloudCacheMs ?? 5_000;
  const now = dependencies.now ?? Date.now;
  let gcloud: { account: string | null; expiresAt: number } | null = null;
  let pending: Promise<string | null> | null = null;
  let logged: BackgroundWorkPauseReason | 'running' | null = null;

  function gcloudAccount(): Promise<string | null> {
    if (gcloud && gcloud.expiresAt > now()) return Promise.resolve(gcloud.account);
    pending ??= dependencies.readGcloudAccount()
      // A lookup that fails (no network) says nothing new: keep the last answer, or none.
      .catch(() => gcloud?.account ?? null)
      .then(account => {
        gcloud = { account, expiresAt: now() + cacheMs };
        return account;
      })
      .finally(() => { pending = null; });
    return pending;
  }

  return {
    async check() {
      const sessionAccount = await dependencies.readSessionAccount();
      // No session: paused whatever gcloud says, so gcloud is not asked.
      const state = backgroundWorkState(sessionAccount, sessionAccount ? await gcloudAccount() : null);
      const current = state.reason ?? 'running';
      if (current !== logged) {
        if (state.reason) dependencies.log?.(PAUSE_LINES[state.reason]);
        else if (logged) dependencies.log?.('Background work resumed.');
        logged = current;
      }
      return state;
    },
    async hidden() {
      if (!dependencies.readHiddenProjects) return null;
      const sessionAccount = await dependencies.readSessionAccount();
      return sessionAccount ? dependencies.readHiddenProjects(sessionAccount) : null;
    },
  };
}

export interface HiddenBackgroundWorkScope {
  organizationId: string;
  hiddenCloudTargetIds: readonly string[];
  /** Their GCP project ids. Looked up from `cloud_targets` when omitted. */
  hiddenProjectIds?: readonly string[];
}

/**
 * Ids of jobs among `jobs` that name something only in hidden projects (either a hidden GCP
 * project id in any string field, or a Soldeck UUID belonging only to hidden Cloud Targets).
 * Shared by `gateBackgroundWork` and `countWaitingBackgroundWork` so the count matches what the
 * worker would hold back.
 */
async function unreachableJobIds(
  pool: Pool,
  scope: HiddenBackgroundWorkScope | null | undefined,
  jobs: readonly { id: string; data?: unknown }[],
): Promise<string[]> {
  if (!scope?.hiddenCloudTargetIds.length || !jobs.length) return [];
  const hiddenProjectList = scope.hiddenProjectIds ?? (
    await pool.query<{ projectId: string }>(
      `SELECT DISTINCT project_id AS "projectId" FROM cloud_targets
       WHERE organization_id = $1 AND id = ANY($2::uuid[])
         AND project_id NOT IN (
           SELECT project_id FROM cloud_targets
           WHERE organization_id = $1 AND NOT (id = ANY($2::uuid[]))
         )`,
      [scope.organizationId, [...scope.hiddenCloudTargetIds]],
    )
  ).rows.map(row => row.projectId);
  const hiddenProjects = new Set(hiddenProjectList);
  const waiting: string[] = [];
  for (const job of jobs) {
    const named = [...collectStrings(job.data)].some(value => hiddenProjects.has(value));
    if (named) {
      waiting.push(job.id);
      continue;
    }
    const ids = [...collectUuids(job.data)];
    if (ids.length && (await hiddenEntityIds(pool, scope.organizationId, ids, scope.hiddenCloudTargetIds)).length) {
      waiting.push(job.id);
    }
  }
  return waiting;
}

/** The jobs among `jobs` that name something only in projects the signed-in account cannot reach. */
async function unreachableJobs(pool: Pool, gate: BackgroundWorkGate, jobs: { id: string; data?: unknown }[]): Promise<string[]> {
  return unreachableJobIds(pool, await gate.hidden?.(), jobs);
}

type Work = (name: string, ...args: unknown[]) => Promise<string>;

interface Gated {
  gate: BackgroundWorkGate;
  /** pg-boss's own `work`, for sweeps that are skipped instead of put back. */
  work: Work;
}

const gated = new WeakMap<object, Gated>();

export interface GateBackgroundWorkOptions {
  /** How long a job that was put back waits before the worker looks at it again. Default 10 seconds. */
  holdSeconds?: number;
  /** The same for a job in a project the signed-in account cannot reach. Default 60 seconds. */
  unreachableHoldSeconds?: number;
}

/**
 * Puts jobs a worker just took back in the queue exactly as they were: same state (waiting, or
 * waiting for a retry), same attempt count, no failure recorded. They become visible again after
 * `holdSeconds`, and their retention is extended so a long pause never drops them.
 * (pg-boss has no public call for this; its own `restore` does the same for the first-attempt case.)
 * Used by the sign-in gate, and by a worker that comes back to the same job later (project creation).
 * A job queued by an older version also takes on its queue's current heartbeat and a longer time
 * limit (queue-limits.ts), so a job that comes back for days does not keep the old ones.
 */
export async function putBackJobs(pool: Pool, name: string, ids: string[], holdSeconds: number) {
  if (!ids.length) return;
  await pool.query(`
    UPDATE pgboss.job j SET
      state = CASE WHEN j.retry_count > 0 THEN 'retry' ELSE 'created' END::pgboss.job_state,
      started_on = CASE WHEN j.retry_count > 0 THEN j.started_on ELSE NULL END,
      retry_count = GREATEST(j.retry_count - 1, 0),
      heartbeat_on = NULL,
      heartbeat_seconds = coalesce(j.heartbeat_seconds, q.heartbeat_seconds),
      expire_seconds = GREATEST(j.expire_seconds, q.expire_seconds),
      start_after = now() + make_interval(secs => $3),
      keep_until = GREATEST(j.keep_until, now() + interval '14 days')
    FROM pgboss.queue q
    WHERE q.name = j.name AND j.name = $1 AND j.id = ANY($2::uuid[]) AND j.state = 'active'`, [name, ids, holdSeconds]);
}

/**
 * Gates every worker registered on `boss` from now on: `boss.work(...)` handlers run only while
 * the gate says work may start. Call it before the workers are registered. Returns `boss`.
 */
export function gateBackgroundWork<T extends PgBoss>(boss: T, pool: Pool, gate: BackgroundWorkGate,
  options: GateBackgroundWorkOptions = {}): T {
  const holdSeconds = options.holdSeconds ?? 10;
  const work = boss.work.bind(boss) as unknown as Work;
  gated.set(boss, { gate, work });
  const gatedWork: Work = (name, ...args) => {
    const handler = args.at(-1) as (jobs: { id: string }[], ...rest: unknown[]) => Promise<unknown>;
    return work(name, ...args.slice(0, -1), async (jobs: { id: string }[], ...rest: unknown[]) => {
      if ((await gate.check()).paused) {
        await putBackJobs(pool, name, jobs.map(job => job.id), holdSeconds);
        return undefined;
      }
      // Jobs for projects the signed-in account cannot reach wait; the others run.
      const waiting = await unreachableJobs(pool, gate, jobs);
      if (waiting.length) {
        await putBackJobs(pool, name, waiting, options.unreachableHoldSeconds ?? 60);
        const runnable = jobs.filter(job => !waiting.includes(job.id));
        if (!runnable.length) return undefined;
        return handler(runnable, ...rest);
      }
      return handler(jobs, ...rest);
    });
  };
  boss.work = gatedWork as unknown as T['work'];
  return boss;
}

/** True when work may start now on this queue. A queue nobody gated always allows it. */
export async function backgroundWorkAllowed(boss: PgBoss): Promise<boolean> {
  const entry = gated.get(boss);
  return !entry || !(await entry.gate.check()).paused;
}

/**
 * The Cloud Target ids background work must leave alone now: stored projects the signed-in account
 * cannot reach. Empty on a queue nobody gated.
 */
export async function backgroundHiddenTargets(boss: PgBoss): Promise<string[]> {
  return (await gated.get(boss)?.gate.hidden?.())?.hiddenCloudTargetIds ?? [];
}

/**
 * Registers a recurring sweep (a queue fed by a schedule) and runs it once now. While work is
 * paused the sweep is skipped, not kept: the next tick comes anyway, so nothing piles up.
 */
export async function runBackgroundSweep(boss: PgBoss, queue: string, sweep: () => Promise<void>): Promise<void> {
  const run = async () => {
    if (await backgroundWorkAllowed(boss)) await sweep();
  };
  const work = gated.get(boss)?.work ?? (boss.work.bind(boss) as unknown as Work);
  await work(queue, run);
  await run();
}

/**
 * Queued jobs that have not started: waiting, or waiting for a retry. Recurring sweeps and
 * pg-boss's own queues are left out. With `hidden`, jobs `gateBackgroundWork` would hold back for
 * that account are left out too. Best effort: 0 when the queue tables do not exist yet.
 */
export async function countWaitingBackgroundWork(pool: Pool, hidden?: HiddenBackgroundWorkScope | null): Promise<number> {
  try {
    if (!hidden?.hiddenCloudTargetIds.length) {
      const { rows: [row] } = await pool.query<{ waiting: number }>(`
        SELECT count(*)::int AS waiting FROM pgboss.job j
        WHERE j.state IN ('created', 'retry') AND left(j.name, 10) <> '__pgboss__'
          AND NOT EXISTS (SELECT 1 FROM pgboss.schedule s WHERE s.name = j.name)`);
      return row?.waiting ?? 0;
    }
    const { rows } = await pool.query<{ id: string; data: unknown }>(`
      SELECT j.id, j.data FROM pgboss.job j
      WHERE j.state IN ('created', 'retry') AND left(j.name, 10) <> '__pgboss__'
        AND NOT EXISTS (SELECT 1 FROM pgboss.schedule s WHERE s.name = j.name)`);
    if (!rows.length) return 0;
    const heldBack = await unreachableJobIds(pool, hidden, rows);
    return rows.length - heldBack.length;
  } catch {
    return 0;
  }
}
