/** Cost scans and teardowns whose job was lost get a new one, up to a limit. */
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { liveJobCondition, newestJobJoin } from '../job-queue-store';
import {
  CLOUD_TARGET_AUDIT_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE, type CloudAuditJob, type TeardownJob, transaction,
  findEnvironment, appendTeardownAuditLog,
} from './audit-teardown-records';
import { TEARDOWN_FINISHING_LEAD, teardownNetworkGaveUpReason } from '../../../core/src/audit-teardown';

/**
 * Cost scans and teardowns in progress with no job waiting or running: their job was lost (a
 * database restored from a backup, a queue cleared, a job that ran out of tries). A teardown that
 * waits for the user (approval, recovery) is left to the user.
 */
interface LostWork {
  /** Recoveries in a row: the `recoveries` of the newest job of this work (0 when a user or a step queued it). */
  recoveries: number;
  /** A run still holds the work's lease (its job was failed while it is alive, for example after a sleep). */
  leaseHeld: boolean;
  /** pg-boss's record of why the newest job ended, for the Activity entry. */
  lastError: string | null;
}

async function workWithoutJob(client: PoolClient, hiddenCloudTargetIds: readonly string[]) {
  const ofRow = (key: string) => ({ [key]: 'x.id::text', organizationId: 'x.organization_id::text' });
  const noLiveJob = (key: string) => `NOT ${liveJobCondition('$1', ofRow(key))}`;
  const newestJob = (key: string) => newestJobJoin('$1', ofRow(key), 'newest');
  const lostColumns = `coalesce((newest.data->>'recoveries')::int, 0) AS recoveries,
    coalesce(x.worker_lease_expires_at > clock_timestamp(), false) AS "leaseHeld",
    newest.output->>'message' AS "lastError"`;
  const hidden = [...hiddenCloudTargetIds];
  const { rows: audits } = await client.query<CloudAuditJob & LostWork>(`SELECT x.organization_id AS "organizationId",
      x.id AS "auditId", ${lostColumns}
    FROM cloud_audits x ${newestJob('auditId')}
    WHERE x.status IN ('queued', 'running') AND ${noLiveJob('auditId')}
      AND NOT (x.cloud_target_id = ANY($2::uuid[]))`, [CLOUD_TARGET_AUDIT_QUEUE, hidden]);
  const { rows: teardowns } = await client.query<TeardownJob & LostWork & { environmentId: string; status: string }>(`SELECT
      x.organization_id AS "organizationId", x.id AS "teardownId", x.environment_id AS "environmentId", x.status, ${lostColumns}
    FROM environment_teardowns x JOIN environments e ON (e.organization_id, e.id) = (x.organization_id, x.environment_id)
    ${newestJob('teardownId')}
    WHERE x.status IN ('planning', 'destroying', 'auditing') AND ${noLiveJob('teardownId')}
      AND NOT (e.cloud_target_id = ANY($2::uuid[]))`, [ENVIRONMENT_TEARDOWN_QUEUE, hidden]);
  // A teardown that finishes by itself while Google holds its network, whose next try was lost.
  const { rows: finishing } = await client.query<TeardownJob & LostWork & { environmentId: string; planRef: string }>(`SELECT
      x.organization_id AS "organizationId", x.id AS "teardownId", x.environment_id AS "environmentId", x.plan_ref AS "planRef",
      newest.data->>'networkWaitUntil' AS "networkWaitUntil", ${lostColumns}
    FROM environment_teardowns x JOIN environments e ON (e.organization_id, e.id) = (x.organization_id, x.environment_id)
    ${newestJob('teardownId')}
    WHERE x.status = 'recovery_required' AND x.plan_ref IS NOT NULL AND starts_with(x.recovery_reason, $3)
      AND ${noLiveJob('teardownId')} AND NOT (e.cloud_target_id = ANY($2::uuid[]))`,
  [ENVIRONMENT_TEARDOWN_QUEUE, hidden, TEARDOWN_FINISHING_LEAD]);
  return { audits, teardowns, finishing };
}

/**
 * How many times in a row Soldeck gives a teardown or cost scan a new job after its job ran out of
 * tries. Each job is tried three times (pg-boss's first try and two retries, five minutes apart), so
 * work that fails every time is tried twelve times, about an hour, before Soldeck stops and says so.
 * The count is kept on the jobs themselves (`recoveries` in the job's data), so a restart does not
 * reset it; a job queued by the user (Retry, Prepare again) or by a step that moved on carries no
 * count, which starts it from zero again.
 */
export const LOST_WORK_RECOVERY_LIMIT = 3;
const TRIES_PER_JOB = 3;

export function teardownGaveUpReason(): string {
  return `Soldeck tried this teardown ${TRIES_PER_JOB * (LOST_WORK_RECOVERY_LIMIT + 1)} times and it failed each time, so it ` +
    'stopped trying. Part of the environment may already be deleted. Check whether the teardown finished in Google Cloud, ' +
    'or prepare it again.';
}

export function costScanGaveUpReason(): string {
  return `This cost scan failed ${TRIES_PER_JOB * (LOST_WORK_RECOVERY_LIMIT + 1)} times in a row, so Soldeck stopped trying. ` +
    'Run a new cost scan to try again.';
}

/**
 * Sends one job for each cost scan and teardown in progress that has none: at worker start, and
 * every minute (a job that ran out of tries leaves its work with no job). Checking and sending
 * happen under one lock, so two checks at the same moment never send two jobs for the same work.
 * After `LOST_WORK_RECOVERY_LIMIT` recoveries in a row it stops: a teardown waits for the user
 * ("Recovery required", with a plain reason and an Activity entry), a cost scan is marked failed.
 * Projects the signed-in account cannot reach are left alone, like every sweep.
 */
export async function queueLostAuditTeardownWork(pool: Pool, boss: PgBoss, hiddenCloudTargetIds: readonly string[] = []) {
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['audit-teardown-lost-work']);
    const lost = await workWithoutJob(client, hiddenCloudTargetIds);
    // A run that still holds the lease is alive: its new job waits for it and is not a failure in a row.
    const nextCount = (work: LostWork) => (work.leaseHeld ? work.recoveries : work.recoveries + 1);
    for (const { organizationId, auditId, ...work } of lost.audits) {
      if (!work.leaseHeld && work.recoveries >= LOST_WORK_RECOVERY_LIMIT) {
        await client.query(`UPDATE cloud_audits SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
            worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status IN ('queued', 'running')`,
        [organizationId, auditId, costScanGaveUpReason()]);
        continue;
      }
      if (!await boss.send(CLOUD_TARGET_AUDIT_QUEUE, { organizationId, auditId, recoveries: nextCount(work) }, {
        retryDelay: 300, db: { executeSql: (sql, values) => client.query(sql, values) },
      })) throw new Error('Project cost scan could not be queued.');
    }
    for (const { organizationId, teardownId, environmentId, status, ...work } of lost.teardowns) {
      if (!work.leaseHeld && work.recoveries >= LOST_WORK_RECOVERY_LIMIT) {
        const reason = teardownGaveUpReason();
        const updated = await client.query(`UPDATE environment_teardowns SET status = 'recovery_required',
            error_message = $3, recovery_reason = $3, worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status IN ('planning', 'destroying', 'auditing')`,
        [organizationId, teardownId, reason]);
        if (updated.rowCount) {
          const environment = await findEnvironment(client, organizationId, environmentId);
          await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
            'failed', { teardownId, phase: status, errorMessage: reason, attempts: TRIES_PER_JOB * (LOST_WORK_RECOVERY_LIMIT + 1),
              ...(work.lastError ? { lastError: work.lastError } : {}) });
        }
        continue;
      }
      if (!await boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { organizationId, teardownId, recoveries: nextCount(work) }, {
        retryDelay: 300, db: { executeSql: (sql, values) => client.query(sql, values) },
      })) {
        throw new Error('Environment teardown Operation could not be queued.');
      }
    }
    for (const { organizationId, teardownId, environmentId, planRef, networkWaitUntil, ...work } of lost.finishing) {
      const until = Date.parse(networkWaitUntil ?? '');
      if (!Number.isFinite(until) || until <= Date.now() || (!work.leaseHeld && work.recoveries >= LOST_WORK_RECOVERY_LIMIT)) {
        // Out of time (or its tries kept failing): back to the user, as before Soldeck finished teardowns by itself.
        const reason = teardownNetworkGaveUpReason();
        const updated = await client.query(`UPDATE environment_teardowns SET error_message = $3, recovery_reason = $3,
            worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status = 'recovery_required' AND starts_with(recovery_reason, $4)`,
        [organizationId, teardownId, reason, TEARDOWN_FINISHING_LEAD]);
        if (updated.rowCount) {
          const environment = await findEnvironment(client, organizationId, environmentId);
          await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
            'failed', { teardownId, phase: 'recovery_required', errorMessage: reason, ...(work.lastError ? { lastError: work.lastError } : {}) });
        }
        continue;
      }
      if (!await boss.send(ENVIRONMENT_TEARDOWN_QUEUE,
        { organizationId, teardownId, reconcilePlanRef: planRef, networkWaitUntil, recoveries: nextCount(work) }, {
          retryDelay: 300, db: { executeSql: (sql, values) => client.query(sql, values) },
        })) {
        throw new Error('Environment teardown Operation could not be queued.');
      }
    }
  });
}
