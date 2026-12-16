/**
 * The structural worker's lease on a change (migration 064). The worker holds no database
 * transaction while OpenTofu runs: it claims the change in a short transaction, renews the lease
 * while OpenTofu runs, and records the outcome in a second short transaction only while the lease
 * is still its own. Every transition the worker records gives the lease up, so the next phase (or
 * the next delivery of the job) can claim the change at once.
 */
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { STRUCTURAL_CHANGE_QUEUE, changeColumns, type ChangeRow, type StructuralJob } from './structural-change-records';

/** How long a claimed change stays the worker's without renewal, and how often a running worker renews it. */
export const STRUCTURAL_LEASE_SECONDS = 300;
export const STRUCTURAL_LEASE_RENEW_MS = 30_000;

/** The change moved on, or another run holds it now: this run records nothing. */
export class StructuralLeaseLostError extends Error {
  constructor(changeId: string) {
    super(`The structural worker no longer holds change ${changeId}; its result was not recorded.`);
  }
}

export type LeasedStatus = 'planning' | 'applying' | 'recovery_required';

export function leasedStatusOf(phase: StructuralJob['phase']): LeasedStatus {
  return phase === 'plan' ? 'planning' : phase === 'apply' ? 'applying' : 'recovery_required';
}

export interface StructuralLease {
  organizationId: string;
  changeId: string;
  status: LeasedStatus;
  token: string;
}

/**
 * Claims the change for this run when it is in `status` and no other run holds an unexpired lease.
 * Answers the change, or `undefined` when it is not there to claim.
 */
export async function claimChange(client: PoolClient, lease: StructuralLease, leaseSeconds: number): Promise<ChangeRow | undefined> {
  const { rows: [change] } = await client.query<ChangeRow>(`UPDATE structural_changes
    SET worker_lease_token = $4, worker_lease_expires_at = clock_timestamp() + make_interval(secs => $5::float8)
    WHERE organization_id = $1 AND id = $2 AND status = $3
      AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())
    RETURNING ${changeColumns}, plan_ref AS "planRef",
      confirmation_token AS "confirmationToken",
      held_for_admin_mutation_id AS "heldForAdminMutationId",
      recovery_plan_ref AS "recoveryPlanRef",
      github_deploy IS NOT NULL AND github_deploy->>'kind' IS DISTINCT FROM 'image' AS "hasGitHubDeploy",
      github_deploy IS NOT NULL AS "hasFirstDeploy",
      setup_approved_at IS NOT NULL AS "setupApproved"`,
  [lease.organizationId, lease.changeId, lease.status, lease.token, leaseSeconds]);
  return change;
}

/**
 * A delivery that found the change held by another run (a queue retry, or a second job for the
 * same change) tries again just after that lease runs out. A change that moved on gets nothing.
 */
export async function retryAfterLease(client: PoolClient, boss: PgBoss, job: StructuralJob, status: LeasedStatus) {
  const { rows: [lease] } = await client.query<{ expiresAt: Date }>(`SELECT worker_lease_expires_at AS "expiresAt"
    FROM structural_changes WHERE organization_id = $1 AND id = $2 AND status = $3
      AND worker_lease_expires_at > clock_timestamp()`, [job.organizationId, job.changeId, status]);
  if (!lease) return;
  const retry = await boss.send(STRUCTURAL_CHANGE_QUEUE, job, {
    startAfter: new Date(Math.max(Date.now(), new Date(lease.expiresAt).getTime()) + 1_000),
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!retry) throw new Error('Structural change retry could not be queued.');
}

/** Locks the change for recording this run's outcome. Throws `StructuralLeaseLostError` when the lease is no longer this run's. */
export async function lockLeasedChange(client: PoolClient, lease: StructuralLease) {
  const { rowCount } = await client.query(`SELECT 1 FROM structural_changes
    WHERE organization_id = $1 AND id = $2 AND status = $3 AND worker_lease_token = $4 FOR UPDATE`,
  [lease.organizationId, lease.changeId, lease.status, lease.token]);
  if (!rowCount) throw new StructuralLeaseLostError(lease.changeId);
}

/** Gives the lease up (only while it is still this run's). */
export async function releaseLease(db: Pick<Pool | PoolClient, 'query'>, lease: StructuralLease) {
  await db.query(`UPDATE structural_changes SET worker_lease_token = NULL, worker_lease_expires_at = NULL
    WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [lease.organizationId, lease.changeId, lease.token]);
}

/**
 * Renews the lease every `renewEveryMs` while OpenTofu runs, on a pooled connection that is
 * returned at once. `lost` turns true when the change moved on or another run took it over;
 * a renewal that fails for another reason (the database is briefly unreachable) is tried again.
 */
export function renewWhileRunning(pool: Pool, lease: StructuralLease, leaseSeconds: number, renewEveryMs: number) {
  let lost = false;
  let renewing = false;
  const timer = setInterval(() => void (async () => {
    if (renewing || lost) return;
    renewing = true;
    try {
      const renewed = await pool.query(`UPDATE structural_changes
        SET worker_lease_expires_at = clock_timestamp() + make_interval(secs => $5::float8)
        WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3 AND status = $4`,
      [lease.organizationId, lease.changeId, lease.token, lease.status, leaseSeconds]);
      if (!renewed.rowCount) lost = true;
    } catch (error) {
      console.warn(`Soldeck could not renew its hold on structural change ${lease.changeId}: `
        + `${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      renewing = false;
    }
  })(), renewEveryMs);
  return {
    get lost() { return lost; },
    stop() { clearInterval(timer); },
  };
}

/** What a call to OpenTofu answered: its result, or the error it threw. */
export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

export async function settle<T>(run: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}
