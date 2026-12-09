/**
 * A project deleted in Google Cloud, and its way back (round 21). The rules are in
 * `packages/core/src/project-deletion.ts`.
 *
 * - `deleteFromGoogle` deletes the project as the signed-in account. It holds the project row
 *   (`FOR UPDATE`) from the check that nothing Soldeck manages is left until Google answered, so
 *   no change can start in between: every change takes that row (`FOR SHARE`) before it works.
 * - A deleted project is disconnected in the same statement. Everything that leaves disconnected
 *   projects alone (the sync scheduler, the workers, every request that changes something) then
 *   leaves it alone too. Its Activity history stays.
 * - `restoreFromGoogle` asks Google to restore it and connects it again.
 * - `markDeletedOutside` is for a project Soldeck finds deleted during a check or a sync.
 */
import { deletionPlanCloudTargetsSql, hiddenTargetsOf } from './project-reach';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import { CloudTargetConflict, CloudTargetNotFound } from '../../core/src/index';
import {
  deletedProjectStatus, InvalidProjectDeletion, isProjectLifecycleRefused, ProjectNotEmptyError, PROJECT_RESTORE_DAYS,
  projectRestorableUntil,
  type DeletedProjectStatus, type GoogleProjectLifecycle, type GoogleProjectState, type ProjectDeletionBlocker,
  type ProjectDeletionPreview, type ProjectLifecyclePort, type UnmanagedResourceCount,
} from '../../core/src/project-deletion';
import { isUuid } from '../../core/src/applications';
import { requestTransaction } from './change-queue';

/** The queue of read-only connection checks (worked in `runVerificationWorker`, packages/db/src/index.ts). */
export const CONNECTION_CHECK_QUEUE = 'verify-cloud-target';

export const PROJECT_DELETED_ACTION = 'project_deleted';
export const PROJECT_DELETED_OUTSIDE_ACTION = 'project_deleted_outside';
export const PROJECT_RESTORED_ACTION = 'project_restored';
export const PROJECT_REMOVED_FROM_LIST_ACTION = 'deleted_project_removed';

type Queryable = Pick<Pool | PoolClient, 'query'>;

interface TargetRow {
  id: string;
  organizationId: string;
  projectId: string;
  displayName: string;
  disconnectedAt: Date | null;
  googleDeletedAt: Date | null;
  googleDeletedFrom: 'soldeck' | 'outside' | null;
  googleDeletedBy: string | null;
  googlePurgedAt: Date | null;
  dismissedAt: Date | null;
  stateBucket: string | null;
  stateBucketSource: 'project' | 'legacy' | null;
}

const targetColumns = `id, organization_id AS "organizationId", project_id AS "projectId", display_name AS "displayName",
  disconnected_at AS "disconnectedAt", google_deleted_at AS "googleDeletedAt", google_deleted_from AS "googleDeletedFrom",
  google_deleted_by AS "googleDeletedBy", google_purged_at AS "googlePurgedAt", deleted_dismissed_at AS "dismissedAt",
  state_bucket AS "stateBucket", state_bucket_source AS "stateBucketSource"`;

/** A deleted project as stored. The API layer adds what Google says now (`DeletedProject`). */
export interface DeletedProjectRecord {
  id: string;
  projectId: string;
  displayName: string;
  deletedAt: string;
  deletedFrom: 'soldeck' | 'outside';
  deletedBy: string | null;
  purgedAt: string | null;
  restorableUntil: string;
}

function toRecord(row: TargetRow): DeletedProjectRecord {
  const deletedAt = row.googleDeletedAt!;
  return {
    id: row.id, projectId: row.projectId, displayName: row.displayName,
    deletedAt: deletedAt.toISOString(), deletedFrom: row.googleDeletedFrom ?? 'outside', deletedBy: row.googleDeletedBy,
    purgedAt: row.googlePurgedAt?.toISOString() ?? null,
    restorableUntil: projectRestorableUntil(deletedAt).toISOString(),
  };
}

async function audit(db: Queryable, target: Pick<TargetRow, 'organizationId' | 'id'>, actor: string, action: string,
  outcome: string, details: Record<string, unknown>) {
  await db.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6)`, [target.organizationId, target.id, actor, action, outcome, details]);
}

/** A deletion that is running or stopped and still has work in project `$2`. */
const UNFINISHED_DELETION_HERE = `ad.organization_id = $1 AND ad.status IN ('running', 'incomplete')
  AND EXISTS (SELECT 1 FROM LATERAL (${deletionPlanCloudTargetsSql('ad', { onlyUnfinished: true })}) dp WHERE dp.cloud_target_id = $2)`;
/** That deletion also covers a project the reader cannot reach (`$3`), so the reader is shown nothing of it. */
const DELETION_OUT_OF_REACH = `EXISTS (SELECT 1 FROM LATERAL (${deletionPlanCloudTargetsSql('ad')}) hp
  WHERE hp.cloud_target_id = ANY($3::uuid[]))`;

/**
 * The blocker for a deletion the reader cannot be shown: no name, no count, no link to it, and
 * what the reader can do about it.
 */
export const DELETION_OUT_OF_REACH_BLOCKER: ProjectDeletionBlocker = {
  kind: 'work',
  message: 'A deletion that is not finished still has work in this project, and it also covers a project this Google account cannot reach. ' +
    'Sign in with a Google account that reaches every project of that deletion and finish or cancel it there. Then this project can be deleted.',
  href: '/settings',
  linkLabel: 'Open Settings',
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** A resource Soldeck manages that is, or may be, in Google Cloud (the same rule as deleting an environment). */
const LIVE_RESOURCE = `mr.released_at IS NULL AND NOT (mr.status = 'healthy' AND mr.applied_spec IS NULL)`;

/**
 * What must be gone before the project can be deleted: resources Soldeck manages, and work that
 * is running, queued or waiting for a confirmation. Empty when the project can be deleted.
 * Call it while holding the project row, so nothing can start between the check and the deletion.
 *
 * `hiddenCloudTargetIds`: the projects the reader cannot reach. A deletion that also covers one of
 * them is hidden from the reader everywhere (Activity included), so it still blocks, but with a
 * sentence the reader can act on that names and counts nothing of it.
 */
export async function projectDeletionBlockers(
  db: Queryable, organizationId: string, targetId: string, hiddenCloudTargetIds: readonly string[] = [],
): Promise<ProjectDeletionBlocker[]> {
  const keys = [organizationId, targetId];
  const base = `/projects/${targetId}`;
  const blockers: ProjectDeletionBlocker[] = [];

  const { rows: resources } = await db.query<{ environmentId: string; environmentName: string; count: number }>(`
    SELECT e.id AS "environmentId", e.name AS "environmentName", count(*)::int AS count
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    WHERE e.organization_id = $1 AND e.cloud_target_id = $2 AND ${LIVE_RESOURCE}
    GROUP BY e.id, e.name ORDER BY e.name, e.id`, keys);
  for (const row of resources) {
    blockers.push({
      kind: 'resources',
      message: `The environment ${row.environmentName} still has ${plural(row.count, 'resource')} that Soldeck manages. ` +
        'Tear the environment down first.',
      href: `${base}/environments/${row.environmentId}?tab=settings&section=danger`,
      linkLabel: `Open ${row.environmentName}`,
    });
  }

  const { rows: work } = await db.query<{ environmentId: string | null; environmentName: string | null; count: number }>(`
    WITH envs AS (SELECT id, name FROM environments WHERE organization_id = $1 AND cloud_target_id = $2),
    active AS (
      SELECT environment_id FROM environment_teardowns WHERE organization_id = $1
        AND environment_id IN (SELECT id FROM envs)
        AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')
      UNION ALL
      SELECT environment_id FROM structural_changes WHERE organization_id = $1
        AND environment_id IN (SELECT id FROM envs)
        AND status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
      UNION ALL
      SELECT environment_id FROM deployments WHERE organization_id = $1
        AND environment_id IN (SELECT id FROM envs)
        AND status IN ('queued', 'building', 'migrating', 'rolling_out')
      UNION ALL
      SELECT environment_id FROM operations WHERE organization_id = $1 AND cloud_target_id = $2
        AND status IN ('awaiting_confirmation', 'queued', 'running')
      UNION ALL
      SELECT environment_id FROM database_admin_mutations WHERE organization_id = $1
        AND environment_id IN (SELECT id FROM envs) AND reservation_released_at IS NULL
      UNION ALL
      SELECT environment_id FROM resource_ownership_changes WHERE organization_id = $1 AND cloud_target_id = $2
        AND status NOT IN ('succeeded', 'failed', 'cancelled', 'expired')
      UNION ALL
      SELECT NULL::uuid FROM application_deletions ad WHERE ${UNFINISHED_DELETION_HERE}
        AND NOT ${DELETION_OUT_OF_REACH}
      UNION ALL
      SELECT NULL::uuid FROM iam_mutation_requests WHERE organization_id = $1 AND cloud_target_id = $2
        AND status = 'requested' AND created_at > clock_timestamp() - interval '2 minutes'
    )
    SELECT a.environment_id AS "environmentId", envs.name AS "environmentName", count(*)::int AS count
    FROM active a LEFT JOIN envs ON envs.id = a.environment_id
    GROUP BY a.environment_id, envs.name ORDER BY envs.name NULLS FIRST`, [...keys, [...hiddenCloudTargetIds]]);
  for (const row of work) {
    const where = row.environmentName ? `the environment ${row.environmentName}` : 'this project';
    blockers.push({
      kind: 'work',
      message: `${plural(row.count, 'change')} in ${where} ${row.count === 1 ? 'is' : 'are'} still running or waiting. ` +
        'Wait until it has finished, or cancel it in Activity.',
      href: row.environmentId ? `${base}/environments/${row.environmentId}?tab=activity` : `/activity?projectId=${targetId}`,
      linkLabel: 'Open Activity',
    });
  }
  const { rowCount: outOfReach } = await db.query(`SELECT 1 FROM application_deletions ad
    WHERE ${UNFINISHED_DELETION_HERE} AND ${DELETION_OUT_OF_REACH} LIMIT 1`, [...keys, [...hiddenCloudTargetIds]]);
  if (outOfReach) blockers.push(DELETION_OUT_OF_REACH_BLOCKER);
  return blockers;
}

/** What else goes with the project: things Soldeck found there and did not create, by kind, from the latest sync. */
async function unmanagedCounts(db: Queryable, organizationId: string, targetId: string, recordsBucket: string | null) {
  const { rows } = await db.query<UnmanagedResourceCount>(`
    SELECT resource_type AS "resourceType", count(*)::int AS count FROM external_resources
    WHERE organization_id = $1 AND cloud_target_id = $2
      AND NOT (resource_type = 'bucket' AND native_name = COALESCE($3, ''))
    GROUP BY resource_type ORDER BY resource_type`, [organizationId, targetId, recordsBucket]);
  const { rows: [sync] } = await db.query<{ at: string | null }>(`
    SELECT max((inventory->>'completedAt')::timestamptz)::text AS at FROM discovery_runs
    WHERE organization_id = $1 AND cloud_target_id = $2 AND inventory->>'status' IN ('succeeded', 'partial')`,
  [organizationId, targetId]);
  return { unmanaged: rows, lastSyncedAt: sync?.at ? new Date(sync.at).toISOString() : null };
}

export interface ProjectDeletionDependencies {
  lifecycle: ProjectLifecyclePort;
  now?: () => Date;
}

export function projectDeletions(pool: Pool, boss: PgBoss, scope: string | ActorContext, deps: ProjectDeletionDependencies) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : (scope.googleEmail ?? scope.actor);
  const now = () => deps.now?.() ?? new Date();

  const hidden = hiddenTargetsOf(scope);

  /** A change to one project record asked for by a request: it answers `waiting_for_change` while a running change holds the row. */
  const change = <T>(targetId: string, run: (client: PoolClient) => Promise<T>) =>
    requestTransaction(pool, { organizationId, cloudTargetId: targetId, hiddenCloudTargetIds: hidden }, run);

  async function findRow(db: Queryable, targetId: string, lock = ''): Promise<TargetRow> {
    if (!isUuid(targetId)) throw new CloudTargetNotFound('Project not found.');
    const { rows: [row] } = await db.query<TargetRow>(`SELECT ${targetColumns} FROM cloud_targets
      WHERE organization_id = $1 AND id = $2 AND NOT (id = ANY($3::uuid[])) ${lock}`, [organizationId, targetId, hidden]);
    if (!row) throw new CloudTargetNotFound('Project not found.');
    return row;
  }

  async function auditRefusal(row: TargetRow, action: string, error: unknown) {
    if (!isProjectLifecycleRefused(error)) return;
    // The transaction was rolled back, so this is written on its own. It never hides Google's refusal.
    await audit(pool, row, actorName, action, 'refused', {
      projectId: row.projectId, reason: error.message, startedBy: { kind: 'operator', name: actorName },
    }).catch(() => undefined);
  }

  return {
    /** What "Delete project" shows: what blocks it, and what else is in the project. Read-only. */
    async preview(targetId: string): Promise<ProjectDeletionPreview> {
      const row = await findRow(pool, targetId);
      if (row.disconnectedAt) throw new CloudTargetNotFound('Project not found.');
      const recordsBucket = row.stateBucketSource === 'project' ? row.stateBucket : null;
      const [blockers, counts] = await Promise.all([
        projectDeletionBlockers(pool, organizationId, targetId, hidden),
        unmanagedCounts(pool, organizationId, targetId, recordsBucket),
      ]);
      return {
        cloudTargetId: row.id, projectId: row.projectId, displayName: row.displayName,
        blockers, ...counts, recordsBucket, restoreDays: PROJECT_RESTORE_DAYS,
      };
    },

    /**
     * Deletes the project in Google Cloud as the signed-in account, then keeps it in Soldeck as
     * "deleted". Refused (`ProjectNotEmptyError`) while Soldeck manages anything there or work is
     * running or queued. `confirmProjectId` is the project ID the user typed.
     */
    async deleteFromGoogle(targetId: string, confirmProjectId: string): Promise<DeletedProjectRecord> {
      let locked: TargetRow | null = null;
      try {
        return await change(targetId, async client => {
          const row = await findRow(client, targetId, 'FOR UPDATE');
          if (row.googleDeletedAt) throw new CloudTargetConflict('This project is already deleted in Google Cloud.');
          if (row.disconnectedAt) throw new CloudTargetConflict('This project is disconnected. Reconnect it before you delete it.');
          if (confirmProjectId !== row.projectId) throw new InvalidProjectDeletion('Type the project ID exactly to confirm.');
          const blockers = await projectDeletionBlockers(client, organizationId, targetId, hidden);
          if (blockers.length) throw new ProjectNotEmptyError(blockers);
          const recordsBucket = row.stateBucketSource === 'project' ? row.stateBucket : null;
          const counts = await unmanagedCounts(client, organizationId, targetId, recordsBucket);

          locked = row;
          await deps.lifecycle.deleteProject(row.projectId);
          // Google accepted the deletion. Whatever happens next, the project is deleted there.
          const google = await deps.lifecycle.readProject(row.projectId).catch((): GoogleProjectLifecycle => ({ state: 'UNKNOWN', deleteTime: null }));
          const deletedAt = google.state === 'DELETE_REQUESTED' && google.deleteTime && !Number.isNaN(Date.parse(google.deleteTime))
            ? new Date(google.deleteTime) : now();
          const { rows: [updated] } = await client.query<TargetRow>(`UPDATE cloud_targets SET
              disconnected_at = clock_timestamp(), verification_id = NULL,
              google_deleted_at = $3, google_deleted_from = 'soldeck', google_deleted_by = $4,
              google_purged_at = NULL, deleted_dismissed_at = NULL,
              -- The records bucket is gone with the project. A restored project gets (or finds) its bucket at the next change.
              state_bucket = CASE WHEN state_bucket_source = 'project' THEN NULL ELSE state_bucket END,
              state_bucket_ensured_at = CASE WHEN state_bucket_source = 'project' THEN NULL ELSE state_bucket_ensured_at END,
              state_bucket_error = NULL,
              state_bucket_source = CASE WHEN state_bucket_source = 'project' THEN NULL ELSE state_bucket_source END
            WHERE organization_id = $1 AND id = $2 RETURNING ${targetColumns}`, [organizationId, targetId, deletedAt, actorName]);
          await audit(client, row, actorName, PROJECT_DELETED_ACTION, 'succeeded', {
            projectId: row.projectId, name: row.displayName, restorableUntil: projectRestorableUntil(deletedAt).toISOString(),
            ...(recordsBucket ? { recordsBucket } : {}),
            notCreatedBySoldeck: Object.fromEntries(counts.unmanaged.map(entry => [entry.resourceType, entry.count])),
            startedBy: { kind: 'operator', name: actorName },
          });
          return toRecord(updated);
        });
      } catch (error) {
        if (locked) await auditRefusal(locked, PROJECT_DELETED_ACTION, error);
        throw error;
      }
    },

    /**
     * Restores a deleted project: asks Google to restore it (unless somebody already did), then
     * connects it again and queues the read-only connection check.
     */
    async restoreFromGoogle(targetId: string): Promise<{ id: string; projectId: string; displayName: string; alreadyActive: boolean }> {
      let locked: TargetRow | null = null;
      try {
        return await change(targetId, async client => {
          const row = await findRow(client, targetId, 'FOR UPDATE');
          if (!row.googleDeletedAt) throw new CloudTargetConflict('This project is not deleted.');
          const other = await client.query(`SELECT 1 FROM cloud_targets
            WHERE organization_id = $1 AND project_id = $2 AND disconnected_at IS NULL AND id <> $3 LIMIT 1`,
          [organizationId, row.projectId, targetId]);
          if (other.rowCount) {
            throw new CloudTargetConflict('This project is already in Soldeck as a separate project. You can remove this entry from the list.');
          }
          locked = row;
          const google = await deps.lifecycle.readProject(row.projectId);
          const alreadyActive = google.state === 'ACTIVE';
          if (!alreadyActive) await deps.lifecycle.restoreProject(row.projectId);

          const verificationId = randomUUID();
          await client.query(`UPDATE cloud_targets SET disconnected_at = NULL, status = 'verifying', diagnostics = '{}',
              verification_id = $3, google_deleted_at = NULL, google_deleted_from = NULL, google_deleted_by = NULL,
              google_purged_at = NULL, deleted_dismissed_at = NULL
            WHERE organization_id = $1 AND id = $2`, [organizationId, targetId, verificationId]);
          // The scheduled sync resumes, as after a reconnect.
          await client.query(`INSERT INTO target_discovery_schedules (organization_id, cloud_target_id)
            VALUES ($1, $2) ON CONFLICT (organization_id, cloud_target_id) DO UPDATE
            SET next_run_at = clock_timestamp(), updated_at = clock_timestamp(), updated_by = 'system'
            WHERE target_discovery_schedules.enabled`, [organizationId, targetId]);
          await audit(client, row, actorName, PROJECT_RESTORED_ACTION, 'succeeded', {
            projectId: row.projectId, name: row.displayName, ...(alreadyActive ? { restoredOutsideSoldeck: true } : {}),
            startedBy: { kind: 'operator', name: actorName },
          });
          const jobId = await boss.send(CONNECTION_CHECK_QUEUE, { organizationId, targetId, verificationId }, {
            id: verificationId, db: { executeSql: (sql, values) => client.query(sql, values) },
          });
          if (!jobId) throw new Error('Project connection check could not be queued.');
          await audit(client, row, actorName, 'verification_requested', 'queued', { verificationId });
          return { id: row.id, projectId: row.projectId, displayName: row.displayName, alreadyActive };
        });
      } catch (error) {
        if (locked) await auditRefusal(locked, PROJECT_RESTORED_ACTION, error);
        throw error;
      }
    },

    /** Deleted projects that are still on the list, newest deletion first. */
    async listDeleted(): Promise<DeletedProjectRecord[]> {
      const { rows } = await pool.query<TargetRow>(`SELECT ${targetColumns} FROM cloud_targets
        WHERE organization_id = $1 AND google_deleted_at IS NOT NULL AND deleted_dismissed_at IS NULL
          -- Not the deleted projects the signed-in account never could reach (project-reach.ts).
          AND NOT (id = ANY($2::uuid[]))
        ORDER BY google_deleted_at DESC, project_id, id`, [organizationId, hiddenTargetsOf(scope)]);
      return rows.map(toRecord);
    },

    async findDeleted(targetId: string): Promise<DeletedProjectRecord | null> {
      if (!isUuid(targetId)) return null;
      const { rows: [row] } = await pool.query<TargetRow>(`SELECT ${targetColumns} FROM cloud_targets
        WHERE organization_id = $1 AND id = $2 AND google_deleted_at IS NOT NULL AND NOT (id = ANY($3::uuid[]))`,
      [organizationId, targetId, hidden]);
      return row ? toRecord(row) : null;
    },

    /** Records that Google no longer shows the project (best effort; the list works without it). */
    async notePurged(targetId: string): Promise<void> {
      await pool.query(`UPDATE cloud_targets SET google_purged_at = clock_timestamp()
        WHERE organization_id = $1 AND id = $2 AND google_deleted_at IS NOT NULL AND google_purged_at IS NULL
          AND NOT (id = ANY($3::uuid[]))`,
      [organizationId, targetId, hidden]);
    },

    /** The status of one deleted project, given what Google says now. */
    statusOf(record: Pick<DeletedProjectRecord, 'deletedAt' | 'purgedAt'>, google: GoogleProjectState): DeletedProjectStatus {
      return deletedProjectStatus({ deletedAt: record.deletedAt, purgedAt: record.purgedAt, google, now: now() });
    },

    /**
     * Removes a deleted project from the list. Only once it cannot be restored any more (or was
     * restored outside Soldeck). Its record and its Activity history stay in the database.
     */
    async removeFromList(targetId: string, google: GoogleProjectState): Promise<void> {
      await change(targetId, async client => {
        const row = await findRow(client, targetId, 'FOR UPDATE');
        if (!row.googleDeletedAt || row.dismissedAt) throw new CloudTargetNotFound('Project not found.');
        const status = deletedProjectStatus({ deletedAt: row.googleDeletedAt, purgedAt: row.googlePurgedAt, google, now: now() });
        if (status === 'restorable') {
          throw new CloudTargetConflict('This project can still be restored. It stays on the list until Google has deleted it for good.');
        }
        await client.query(`UPDATE cloud_targets SET deleted_dismissed_at = clock_timestamp()
          WHERE organization_id = $1 AND id = $2`, [organizationId, targetId]);
        await audit(client, row, actorName, PROJECT_REMOVED_FROM_LIST_ACTION, 'succeeded', {
          projectId: row.projectId, name: row.displayName, status, startedBy: { kind: 'operator', name: actorName },
        });
      });
    },
  };
}

/**
 * A connected project that Google reports as deleted (`DELETE_REQUESTED`), found by a connection
 * check or a sync: it lands in the same state as a project deleted from Soldeck. Returns false
 * when the project was not connected any more.
 */
export async function markDeletedOutside(pool: Pool, target: { organizationId: string; id: string },
  google: Pick<GoogleProjectLifecycle, 'deleteTime'>, foundBy: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query<TargetRow>(`SELECT ${targetColumns} FROM cloud_targets
      WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL FOR UPDATE`, [target.organizationId, target.id]);
    if (!row) {
      await client.query('ROLLBACK');
      return false;
    }
    const deletedAt = google.deleteTime && !Number.isNaN(Date.parse(google.deleteTime)) ? new Date(google.deleteTime) : new Date();
    await client.query(`UPDATE cloud_targets SET disconnected_at = clock_timestamp(), verification_id = NULL,
        google_deleted_at = $3, google_deleted_from = 'outside', google_deleted_by = NULL,
        google_purged_at = NULL, deleted_dismissed_at = NULL
      WHERE organization_id = $1 AND id = $2`, [target.organizationId, target.id, deletedAt]);
    await audit(client, row, foundBy, PROJECT_DELETED_OUTSIDE_ACTION, 'succeeded', {
      projectId: row.projectId, name: row.displayName, deletedAt: deletedAt.toISOString(),
      restorableUntil: projectRestorableUntil(deletedAt).toISOString(),
      startedBy: { kind: 'system', name: foundBy },
    });
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
