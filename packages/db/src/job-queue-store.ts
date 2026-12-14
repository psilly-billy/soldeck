/**
 * The only place Soldeck reads or writes pg-boss's own tables.
 *
 * pg-boss keeps its jobs in tables of its own (schema `pgboss`). They are its private storage: a
 * pg-boss upgrade may rename or change them. Where pg-boss has a public call that does the same
 * (sending, finding jobs by their data), Soldeck uses that call. What remains here has no public
 * call: a check on jobs that has to happen inside one SQL statement together with Soldeck's own rows
 * (so a record and its job are decided on at the same moment), putting a job that a worker just took
 * back in the queue untouched, and counting what waits across every queue.
 *
 * Checked against pg-boss `PG_BOSS_VERSION_CHECKED` (the version in pnpm-lock.yaml). The tables and
 * columns used below are listed in `PG_BOSS_COLUMNS_USED`; `tests/job-queue-store.test.ts` fails when
 * the locked pg-boss version changes, and checks those columns against a real pg-boss schema. After
 * upgrading pg-boss: read its changes to these tables, update this file, then the version here.
 */
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';

/** The pg-boss version this module was checked against. */
export const PG_BOSS_VERSION_CHECKED = '12.39.0';

/**
 * Every pg-boss table and column this module relies on, and the values of pg-boss's `job_state`
 * type it uses.
 */
export const PG_BOSS_COLUMNS_USED = {
  job: ['id', 'name', 'data', 'output', 'state', 'retry_count', 'started_on', 'created_on', 'heartbeat_on',
    'heartbeat_seconds', 'expire_seconds', 'start_after', 'keep_until'],
  queue: ['name', 'heartbeat_seconds', 'expire_seconds'],
  schedule: ['name'],
} as const;
export const PG_BOSS_JOB_STATES_USED = ['created', 'retry', 'active'] as const;

/** A job as pg-boss's public `findJobs` answers it, with the fields Soldeck reads. */
export interface FoundJob { id: string; state: string }

/** How many jobs `findEveryJob` asks pg-boss for at once: pg-boss's own default page. */
export const FIND_JOBS_PAGE = 1_000;

/**
 * Every job of queue `name` whose data contains `data`, oldest first, through pg-boss's public `findJobs`
 * (inside `client`'s transaction when given). `findJobs` answers at most one page (1,000 jobs unless told
 * otherwise), and finished jobs stay stored until pg-boss's retention removes them, so a single call could
 * miss the newest job of work that has many: this asks page after page until one comes back short. When
 * pg-boss removes the job a page ended with before the next page is read, pg-boss refuses that page, and
 * the list is read again from the start.
 */
export async function findEveryJob(boss: PgBoss, name: string, data: object, client?: PoolClient,
  pageSize = FIND_JOBS_PAGE): Promise<FoundJob[]> {
  const db = client ? { db: { executeSql: (sql: string, values?: unknown[]) => client.query(sql, values) } } : {};
  for (let attempt = 1; ; attempt++) {
    const jobs: FoundJob[] = [];
    try {
      let after: string | undefined;
      for (;;) {
        const page = await boss.findJobs(name, { data, limit: pageSize, ...(after ? { after } : {}), ...db });
        jobs.push(...page);
        if (page.length < pageSize) return jobs;
        after = page[page.length - 1]!.id;
      }
    } catch (error) {
      if (attempt < 3 && error instanceof Error && error.message.includes('no longer exists')) continue;
      throw error;
    }
  }
}

/** Job data fields are matched as text: `{ deletionId: 'd.id::text' }` is `j.data->>'deletionId' = d.id::text`. */
export type JobDataMatch = Readonly<Record<string, string>>;

function dataConditions(match: JobDataMatch): string {
  return Object.entries(match).map(([key, value]) => {
    if (!/^[A-Za-z]+$/.test(key)) throw new Error(`Not a job data field name: ${key}`);
    return `AND j.data->>'${key}' = ${value}`;
  }).join(' ');
}

/**
 * SQL condition, true when queue `queueParam` (a placeholder such as `$1`) holds a job of this work
 * that is waiting, waiting for a retry, or running. `match` ties the job's data to the row the
 * statement is about. Used inside a statement that also reads or changes Soldeck's own rows, so the
 * check and the change are one step. Relies on `job.name`, `job.state`, `job.data`.
 */
export function liveJobCondition(queueParam: string, match: JobDataMatch): string {
  return `EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = ${queueParam}
    AND j.state IN ('created', 'retry', 'active') ${dataConditions(match)})`;
}

/**
 * SQL condition, true when queue `queueParam` holds a job of this work that will still run: one
 * waiting, or one running that is within its time limit and whose worker is not known to have
 * stopped (`workerStopped`, a condition on the statement's own row). Relies on `job.name`,
 * `job.state`, `job.data`, `job.started_on`, `job.expire_seconds`.
 */
export function jobStillRunsCondition(queueParam: string, match: JobDataMatch, workerStopped: string): string {
  return `EXISTS (
  SELECT 1 FROM pgboss.job j WHERE j.name = ${queueParam}
    ${dataConditions(match)}
    AND (j.state IN ('created', 'retry') OR
      (j.state = 'active' AND j.started_on + j.expire_seconds * interval '1 second' > clock_timestamp()
        AND NOT (${workerStopped})))
)`;
}

/**
 * SQL join that adds the newest job of this work in queue `queueParam`, whatever its state, as
 * `alias` with columns `data` and `output` (null when there is none). Relies on `job.name`,
 * `job.data`, `job.output`, `job.created_on`.
 */
export function newestJobJoin(queueParam: string, match: JobDataMatch, alias: string): string {
  if (!/^[A-Za-z_]+$/.test(alias)) throw new Error(`Not an alias: ${alias}`);
  return `LEFT JOIN LATERAL (SELECT j.data, j.output FROM pgboss.job j WHERE j.name = ${queueParam}
    ${dataConditions(match)}
    ORDER BY j.created_on DESC LIMIT 1) ${alias} ON true`;
}

/**
 * The state of the job that speaks for this work in queue `name`: one waiting, waiting for a retry
 * or running if there is one, otherwise the newest. Null when the work has no job. `field` is the
 * job data field holding `value`. Relies on `job.name`, `job.data`, `job.state`, `job.created_on`.
 */
export async function currentJobState(db: Pool | PoolClient, name: string, field: string, value: string): Promise<string | null> {
  if (!/^[A-Za-z]+$/.test(field)) throw new Error(`Not a job data field name: ${field}`);
  const { rows: [job] } = await db.query<{ state: string }>(
    `SELECT state FROM pgboss.job WHERE name = $1 AND data->>'${field}' = $2 ORDER BY (state IN ('created', 'retry', 'active')) DESC, created_on DESC LIMIT 1`,
    [name, value],
  );
  return job?.state ?? null;
}

/**
 * Puts jobs a worker just took back in the queue exactly as they were: same state (waiting, or
 * waiting for a retry), same attempt count, no failure recorded. They become visible again after
 * `holdSeconds`, and their retention is extended so a long pause never drops them.
 * (pg-boss has no public call for this; its own `restore` does the same for the first-attempt case.)
 * Used by the sign-in gate, and by a worker that comes back to the same job later (project creation).
 * A job queued by an older version also takes on its queue's current heartbeat and a longer time
 * limit (queue-limits.ts), so a job that comes back for days does not keep the old ones.
 * Relies on `job.id`, `job.name`, `job.state` (and the `job_state` type), `job.retry_count`,
 * `job.started_on`, `job.heartbeat_on`, `job.heartbeat_seconds`, `job.expire_seconds`,
 * `job.start_after`, `job.keep_until`, and `queue.name`, `queue.heartbeat_seconds`, `queue.expire_seconds`.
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

/** Jobs that wait (or wait for a retry) in Soldeck's own queues: not pg-boss's internal queues, not schedules. */
const WAITING_JOBS = `FROM pgboss.job j
        WHERE j.state IN ('created', 'retry') AND left(j.name, 10) <> '__pgboss__'
          AND NOT EXISTS (SELECT 1 FROM pgboss.schedule s WHERE s.name = j.name)`;

/**
 * How many jobs wait to start in every queue, recurring sweeps (queues fed by a schedule) and
 * pg-boss's own queues left out. Relies on `job.name`, `job.state`, `schedule.name`.
 */
export async function countWaitingJobs(pool: Pool): Promise<number> {
  const { rows: [row] } = await pool.query<{ waiting: number }>(`
        SELECT count(*)::int AS waiting ${WAITING_JOBS}`);
  return row?.waiting ?? 0;
}

/** The same jobs as `countWaitingJobs` counts, with their id and data. Relies on `job.id`, `job.data` too. */
export async function listWaitingJobs(pool: Pool): Promise<{ id: string; data: unknown }[]> {
  const { rows } = await pool.query<{ id: string; data: unknown }>(`
      SELECT j.id, j.data ${WAITING_JOBS}`);
  return rows;
}
