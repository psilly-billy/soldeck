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
  deletedProjectStatus, effectiveDeletedAt, InvalidProjectDeletion, isLaterDeletion, isProjectLifecycleRefused, notVisibleProject, ProjectNotEmptyError, PROJECT_RESTORE_DAYS, unansweredProject,
  projectRestorableUntil,
  type DeletedProjectStatus, type GoogleProjectLifecycle, type GoogleProjectState, type ProjectDeletionBlocker,
  type ProjectDeletionPreview, type ProjectLifecyclePort, type UnmanagedResourceCount,
  summarizeProjectContents, type ClassifiedProjectResource, type ProjectContents,
} from '../../core/src/project-deletion';
import { isUuid } from '../../core/src/applications';
import { runBackgroundSweep } from './background-work';
import type { ManagedResourceCount } from '../../core/src/project-disconnect';
import type { DiscoveredExternalResource, ExternalResourceScan } from '../../core/src/external-resources';
import { isForeignInstallMetadata } from '../../core/src/external-resources';
import { classifyResourceOwnership } from '../../core/src/install-identity';
import { classifySystemResource, type SystemResourceConfig } from '../../core/src/system-resources';
import { installOwnershipContext } from './install-identity';
import { knownEnvironmentIds, managedScheduleNames } from './physical-ownership';
import { systemResourceConfig } from './state-location';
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
  dismissedAt: Date | null;
  stateBucket: string | null;
  stateBucketSource: 'project' | 'legacy' | null;
  defaultRegion: string;
}

const targetColumns = `id, organization_id AS "organizationId", project_id AS "projectId", display_name AS "displayName",
  disconnected_at AS "disconnectedAt", google_deleted_at AS "googleDeletedAt", google_deleted_from AS "googleDeletedFrom",
  google_deleted_by AS "googleDeletedBy", deleted_dismissed_at AS "dismissedAt",
  state_bucket AS "stateBucket", state_bucket_source AS "stateBucketSource", default_region AS "defaultRegion"`;

/**
 * A deleted project as stored. The API layer adds what Google says now (`DeletedProject`).
 *
 * `cloud_targets.google_purged_at` is no longer written or read. Older versions set it the first
 * time Google did not show the project to whichever account looked, which Google also answers for an
 * account that only lost its role; such a value proves nothing, so it is ignored (and cleared when
 * the project is restored or found deleted again). Gone for good is decided from the 30 days alone
 * (`deletedProjectStatus`).
 */
export interface DeletedProjectRecord {
  id: string;
  projectId: string;
  displayName: string;
  deletedAt: string;
  deletedFrom: 'soldeck' | 'outside';
  deletedBy: string | null;
  restorableUntil: string;
}

function toRecord(row: TargetRow): DeletedProjectRecord {
  const deletedAt = row.googleDeletedAt!;
  return {
    id: row.id, projectId: row.projectId, displayName: row.displayName,
    deletedAt: deletedAt.toISOString(), deletedFrom: row.googleDeletedFrom ?? 'outside', deletedBy: row.googleDeletedBy,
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
 * Work that is running, queued or waiting for a confirmation in project `$2` (`envs`: its
 * environments, `active`: one row per piece of work, with its environment when it has one).
 * `$3`: the projects the reader cannot reach.
 */
const ACTIVE_WORK_CTE = `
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
    )`;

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
    ${ACTIVE_WORK_CTE}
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

/**
 * What a disconnect leaves behind in project `targetId`: the resources Soldeck manages there, by
 * kind over every environment (the same rule as the deletion blockers), and how many changes are
 * still running or waiting. Call it while holding the project row.
 */
export async function projectManagedSummary(
  db: Queryable, organizationId: string, targetId: string, hiddenCloudTargetIds: readonly string[] = [],
): Promise<{ managed: ManagedResourceCount[]; waitingChanges: number }> {
  const keys = [organizationId, targetId];
  const { rows: managed } = await db.query<ManagedResourceCount>(`
    SELECT mr.resource_type AS "resourceType", count(*)::int AS count
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    WHERE e.organization_id = $1 AND e.cloud_target_id = $2 AND ${LIVE_RESOURCE}
    GROUP BY mr.resource_type ORDER BY mr.resource_type`, keys);
  const { rows: [work] } = await db.query<{ count: number }>(`
    ${ACTIVE_WORK_CTE}
    SELECT count(*)::int AS count FROM active`, [...keys, [...hiddenCloudTargetIds]]);
  // A deletion that also covers a project the reader cannot reach counts once, as the blocker does.
  const { rowCount: outOfReach } = await db.query(`SELECT 1 FROM application_deletions ad
    WHERE ${UNFINISHED_DELETION_HERE} AND ${DELETION_OUT_OF_REACH} LIMIT 1`, [...keys, [...hiddenCloudTargetIds]]);
  return { managed, waitingChanges: (work?.count ?? 0) + (outOfReach ? 1 : 0) };
}

/** When the latest sync of the project's resources ended (ISO), or null when none finished. */
async function lastSyncAt(db: Queryable, organizationId: string, targetId: string): Promise<string | null> {
  const { rows: [sync] } = await db.query<{ at: string | null }>(`
    SELECT max((inventory->>'completedAt')::timestamptz)::text AS at FROM discovery_runs
    WHERE organization_id = $1 AND cloud_target_id = $2 AND inventory->>'status' IN ('succeeded', 'partial')`,
  [organizationId, targetId]);
  return sync?.at ? new Date(sync.at).toISOString() : null;
}

/**
 * Reads everything in the project now, as the signed-in account, read-only (the real one is
 * `GcpExternalResourceDiscoveryAdapter.readProjectContents`). Null: no live read (the fake cloud),
 * so the latest sync is shown.
 */
export type ProjectContentsReader = (target: { projectId: string; defaultRegion: string }) => Promise<ExternalResourceScan>;

export interface ProjectContentsOptions {
  read: ProjectContentsReader | null;
  /** Whether a failed read means the account is signed out: the dialog then asks the user to sign in again. */
  isSignInError?: (error: unknown) => boolean;
}

/** Shown when Google could not be read just now. */
export const CONTENTS_READ_PROBLEM =
  'Soldeck could not read this project from Google Cloud just now, so this is what the latest sync found. There may be more.';

/** Shown when Google could not be read because the account is signed out. */
export const CONTENTS_SIGN_IN_PROBLEM =
  'Google no longer accepts your sign-in, so Soldeck could not read this project just now. Sign in with Google again to see '
  + 'what is in it now. This is what the latest sync found. There may be more.';

/**
 * Sorts resources found in a project: which install made each one (the one ownership rule,
 * `classifyResourceOwnership`, or this install's records for an adopted resource and for a
 * schedule of a Job it manages), and whether it is one of Soldeck's system resources. Reads the
 * database only; writes nothing.
 */
async function classifyFound(db: Pool | PoolClient, projectId: string, resources: readonly DiscoveredExternalResource[],
  systemConfig: SystemResourceConfig): Promise<ClassifiedProjectResource[]> {
  const labelsOf = (resource: DiscoveredExternalResource) => {
    const labels = resource.metadata?.labels;
    return labels && typeof labels === 'object' && !Array.isArray(labels) ? labels as Record<string, unknown> : null;
  };
  const envs = resources.flatMap(resource => {
    const env = labelsOf(resource)?.['soldeck-env'] ?? scheduleEnvironment(resource);
    return typeof env === 'string' ? [env.toLowerCase()] : [];
  });
  const context = { ...await installOwnershipContext(db), knownEnvironmentIds: await knownEnvironmentIds(db, envs) };
  const ownSchedules = await managedScheduleNames(db, projectId);
  const { rows: adopted } = await db.query<{ key: string }>(`SELECT mr.resource_type || '/' ||
      COALESCE(mr.adoption #>> '{identity,region}', '') || '/' || (mr.adoption #>> '{identity,nativeName}') AS key
    FROM managed_resources mr WHERE mr.released_at IS NULL AND mr.adoption IS NOT NULL
      AND mr.adoption #>> '{identity,projectId}' = $1`, [projectId]);
  const adoptedKeys = new Set(adopted.map(row => row.key));
  const classified = resources.map(resource => {
    const metadata = resource.metadata ?? {};
    let owner: ClassifiedProjectResource['owner'] = 'none';
    if (resource.resourceType === 'schedule') {
      if (ownSchedules.has(resource.nativeName)) owner = 'this_install';
    } else if (adoptedKeys.has(`${resource.resourceType}/${resource.region}/${resource.nativeName}`)) {
      owner = 'this_install';
    } else {
      // This install's labels (an environment it no longer has a record of included) count as its own.
      const ownership = classifyResourceOwnership(labelsOf(resource), context);
      if (ownership.owner === 'this_install') owner = 'this_install';
      else if (ownership.owner === 'other_install' || isForeignInstallMetadata(metadata)) owner = 'other_install';
    }
    const system = classifySystemResource({
      projectId, kind: resource.resourceType, name: resource.nativeName, labels: labelsOf(resource),
      holdsSoldeckState: metadata.holdsSoldeckState === true,
    }, systemConfig);
    return { resourceType: resource.resourceType, nativeName: resource.nativeName, owner, systemRole: system?.role ?? null };
  });
  // A Cloud Scheduler job has no labels. One a Soldeck install made says so in its description (its
  // environment), and runs a Cloud Run job of the same install: either one tells whose it is.
  const jobOwners = new Map(resources.flatMap((resource, index) => resource.resourceType === 'job'
    ? [[`${resource.region}/${resource.nativeName}`, classified[index].owner] as const] : []));
  for (const [index, resource] of resources.entries()) {
    if (resource.resourceType !== 'schedule' || classified[index].owner !== 'none') continue;
    const target = resource.metadata?.targetJob as { region?: unknown; name?: unknown } | null | undefined;
    const targetOwner = target && typeof target.name === 'string' ? jobOwners.get(`${target.region}/${target.name}`) : undefined;
    const env = scheduleEnvironment(resource);
    if (targetOwner && targetOwner !== 'none') classified[index].owner = targetOwner;
    else if (env) classified[index].owner = context.knownEnvironmentIds.has(env) ? 'this_install' : 'other_install';
  }
  return classified;
}

/** The environment a Soldeck-made Cloud Scheduler job names in its description (`managed-by=soldeck, ..., soldeck-env=<id>`), or null. */
function scheduleEnvironment(resource: DiscoveredExternalResource): string | null {
  if (resource.resourceType !== 'schedule') return null;
  const description = resource.metadata?.description;
  if (typeof description !== 'string' || !/(?:^|,\s*)managed-by=soldeck(?:,|$)/.test(description)) return null;
  return /(?:^|,\s*)soldeck-env=([0-9a-f-]{36})(?:,|$)/i.exec(description)?.[1]?.toLowerCase() ?? null;
}

/**
 * What the latest sync found in the project, sorted like a live read: the resources it stored
 * (another install's are kept there, flagged), plus what this install's records say it manages
 * there now, plus this project's records bucket as recorded. Reads the database only.
 */
async function lastSyncContents(db: Pool | PoolClient, organizationId: string,
  row: Pick<TargetRow, 'id' | 'projectId' | 'stateBucket' | 'stateBucketSource'>, hidden: readonly string[]) {
  const found = await lastSyncFound(db, organizationId, row, hidden);
  return { ...summarizeProjectContents(found, row.stateBucket), readAt: await lastSyncAt(db, organizationId, row.id) };
}

/**
 * The resources behind `lastSyncContents`, classified; only the given kinds when `kinds` is set.
 * Each resource this install manages there counts once (it has no name here).
 */
async function lastSyncFound(db: Pool | PoolClient, organizationId: string,
  row: Pick<TargetRow, 'id' | 'projectId' | 'stateBucket' | 'stateBucketSource'>, hidden: readonly string[],
  kinds?: ReadonlySet<string>): Promise<ClassifiedProjectResource[]> {
  const systemConfig = await systemResourceConfig(db, { hiddenCloudTargetIds: hidden });
  const { rows: stored } = await db.query<DiscoveredExternalResource>(`SELECT resource_type AS "resourceType",
      native_name AS "nativeName", region, status, metadata FROM external_resources
    WHERE organization_id = $1 AND cloud_target_id = $2`, [organizationId, row.id]);
  const found = await classifyFound(db, row.projectId, stored.filter(item => !kinds || kinds.has(item.resourceType)), systemConfig);
  const { managed } = await projectManagedSummary(db, organizationId, row.id, hidden);
  for (const entry of managed) {
    if (kinds && !kinds.has(entry.resourceType)) continue;
    for (let index = 0; index < entry.count; index++) {
      found.push({ resourceType: entry.resourceType, nativeName: '', owner: 'this_install', systemRole: null });
    }
  }
  if (!kinds || kinds.has('bucket')) addRecordedRecordsBucket(found, row);
  return found;
}

/** This project's records bucket as Soldeck recorded it, when the list does not name it already. */
function addRecordedRecordsBucket(found: ClassifiedProjectResource[], row: Pick<TargetRow, 'stateBucket' | 'stateBucketSource'>) {
  if (row.stateBucket && row.stateBucketSource === 'project' && !found.some(item => item.nativeName === row.stateBucket)) {
    found.push({ resourceType: 'bucket', nativeName: row.stateBucket, owner: 'none', systemRole: 'state_bucket' });
  }
}

/**
 * A live read with some kinds not shown completely: for those kinds, adds what the latest sync
 * found and Soldeck's records hold that the read did not name. A resource this install manages has
 * no name in the records, so for each kind it adds only as many as the read is short of.
 */
function addMissingFromLastSync(found: ClassifiedProjectResource[], fromSync: readonly ClassifiedProjectResource[]) {
  const named = new Set(found.map(item => `${item.resourceType}/${item.nativeName}`));
  const ownFound = new Map<string, number>();
  for (const item of found) if (item.owner === 'this_install') ownFound.set(item.resourceType, (ownFound.get(item.resourceType) ?? 0) + 1);
  for (const item of fromSync) {
    if (item.nativeName) {
      if (!named.has(`${item.resourceType}/${item.nativeName}`)) found.push(item);
    } else if ((ownFound.get(item.resourceType) ?? 0) > 0) {
      ownFound.set(item.resourceType, ownFound.get(item.resourceType)! - 1);
    } else {
      found.push(item);
    }
  }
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
    /** What the "Delete project" row shows: what blocks the deletion. Read-only, from Soldeck's records only. */
    async preview(targetId: string): Promise<ProjectDeletionPreview> {
      const row = await findRow(pool, targetId);
      if (row.disconnectedAt) throw new CloudTargetNotFound('Project not found.');
      return {
        cloudTargetId: row.id, projectId: row.projectId, displayName: row.displayName,
        blockers: await projectDeletionBlockers(pool, organizationId, targetId, hidden), restoreDays: PROJECT_RESTORE_DAYS,
      };
    },

    /**
     * What "Delete project" lists before the user confirms: everything in the project, read now
     * from Google Cloud as the signed-in account (read-only), sorted into what this install made,
     * what another Soldeck install made, every bucket holding Soldeck's records, Soldeck's other
     * system resources, and what was made outside Soldeck. When Google cannot be read, the latest
     * sync is shown and says so.
     */
    async contents(targetId: string, options: ProjectContentsOptions): Promise<ProjectContents> {
      const row = await findRow(pool, targetId);
      if (row.disconnectedAt) throw new CloudTargetNotFound('Project not found.');
      const base = { cloudTargetId: row.id, projectId: row.projectId };
      let readProblem: string | null = null;
      let signInRequired = false;
      if (options.read) {
        let scan: ExternalResourceScan | null = null;
        try {
          scan = await options.read({ projectId: row.projectId, defaultRegion: row.defaultRegion });
        } catch (error) {
          // Never an empty-looking project: the latest sync, said to be one, and why.
          signInRequired = options.isSignInError?.(error) === true;
          readProblem = signInRequired ? CONTENTS_SIGN_IN_PROBLEM : CONTENTS_READ_PROBLEM;
        }
        if (scan) {
          const systemConfig = await systemResourceConfig(pool, { hiddenCloudTargetIds: hidden });
          const found = await classifyFound(pool, row.projectId, scan.resources, systemConfig);
          const incomplete = [...new Set(scan.coverage.filter(entry => entry.status !== 'complete').map(entry => entry.resourceType))].sort();
          // Kinds Google did not show completely: what the latest sync and the records knew of them is listed too.
          if (incomplete.length) {
            addMissingFromLastSync(found, await lastSyncFound(pool, organizationId, row, hidden, new Set(incomplete)));
          }
          return {
            ...base, source: 'google', readAt: now().toISOString(), readProblem: null, signInRequired: false, incomplete,
            lastSyncAt: incomplete.length ? await lastSyncAt(pool, organizationId, row.id) : null,
            uncheckedBuckets: scan.resources.filter(resource => resource.resourceType === 'bucket' &&
              resource.metadata?.holdsSoldeckStateUnknown === true && resource.metadata?.holdsSoldeckState !== true).length,
            ...summarizeProjectContents(found, row.stateBucket),
          };
        }
      }
      const { readAt, ...summary } = await lastSyncContents(pool, organizationId, row, hidden);
      return {
        ...base, source: 'last_sync', readAt, readProblem, signInRequired, incomplete: [], lastSyncAt: null, uncheckedBuckets: 0, ...summary,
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
          // What went with the project, as the latest sync and Soldeck's records knew it, for Activity.
          const gone = await lastSyncContents(client, organizationId, row, hidden);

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
            ...(gone.recordsBuckets.length ? { recordsBuckets: gone.recordsBuckets.map(bucket => bucket.name) } : {}),
            ...(gone.otherInstalls.length
              ? { madeByOtherInstalls: Object.fromEntries(gone.otherInstalls.map(entry => [entry.resourceType, entry.count])) } : {}),
            notCreatedBySoldeck: Object.fromEntries(gone.notSoldeck.map(entry => [entry.resourceType, entry.count])),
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

    /** The status of one deleted project, given what Google says now to the signed-in account. */
    statusOf(record: Pick<DeletedProjectRecord, 'deletedAt'>, google: GoogleProjectState): DeletedProjectStatus {
      return deletedProjectStatus({ deletedAt: record.deletedAt, google, now: now() });
    },

    /**
     * Removes a deleted project from the list. Only once it cannot be restored any more (or was
     * restored outside Soldeck). Its record and its Activity history stay in the database.
     */
    async removeFromList(targetId: string, google: GoogleProjectState | Pick<GoogleProjectLifecycle, 'state' | 'deleteTime'>): Promise<void> {
      const answer = typeof google === 'string' ? { state: google, deleteTime: null } : google;
      await change(targetId, async client => {
        const row = await findRow(client, targetId, 'FOR UPDATE');
        if (!row.googleDeletedAt || row.dismissedAt) throw new CloudTargetNotFound('Project not found.');
        // Judged by the latest deletion: Google's own time when it reports one.
        const deletedAt = effectiveDeletedAt(row.googleDeletedAt, answer);
        const status = deletedProjectStatus({ deletedAt, google: answer.state, now: now() });
        if (status === 'restorable') {
          throw new CloudTargetConflict('This project can still be restored. It stays on the list until Google has deleted it for good.');
        }
        if (status === 'not_visible') throw new CloudTargetConflict(notVisibleProject.removeRefused(projectRestorableUntil(deletedAt)));
        if (status === 'unknown') throw new CloudTargetConflict(unansweredProject.removeRefused);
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

/** The recurring check that copies Google's deletion time of a project deleted again (`refreshDeletedProjectTimes`). */
export const DELETED_PROJECT_TIMES_QUEUE = 'deleted-project-times';

/**
 * A project on the deleted list that was restored outside Soldeck and deleted again: Google's
 * `deleteTime` names the later deletion, and the 30 days count from it. Reading the list shows
 * Google's time but stores nothing; this worker step stores it, so an account that Google does not
 * show the project to is judged by the latest deletion too (as far as this install's account saw
 * it). It stores only a copy of what Google answered, and only a later time than the stored one.
 * A project Google shows as active again is left as it is: once it is deleted again, Google
 * reports the new time and the next check stores it. Returns how many deletion times it updated.
 */
export async function refreshDeletedProjectTimes(pool: Pool, lifecycle: Pick<ProjectLifecyclePort, 'readProject'>,
  foundBy = 'deleted projects check'): Promise<number> {
  const { rows } = await pool.query<TargetRow>(`SELECT ${targetColumns} FROM cloud_targets
    WHERE google_deleted_at IS NOT NULL AND deleted_dismissed_at IS NULL ORDER BY organization_id, id`);
  let updated = 0;
  for (const row of rows) {
    const google = await lifecycle.readProject(row.projectId).catch((): GoogleProjectLifecycle => ({ state: 'UNKNOWN', deleteTime: null }));
    const deletedAt = effectiveDeletedAt(row.googleDeletedAt!, google);
    if (!isLaterDeletion(row.googleDeletedAt!, deletedAt)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Only while the row still holds the time this check compared with.
      const result = await client.query(`UPDATE cloud_targets SET google_deleted_at = $3, google_deleted_from = 'outside',
          google_deleted_by = NULL, google_purged_at = NULL
        WHERE organization_id = $1 AND id = $2 AND google_deleted_at = $4 AND deleted_dismissed_at IS NULL`,
      [row.organizationId, row.id, deletedAt, row.googleDeletedAt]);
      if (result.rowCount) {
        await audit(client, row, foundBy, PROJECT_DELETED_OUTSIDE_ACTION, 'succeeded', {
          projectId: row.projectId, name: row.displayName, deletedAt: deletedAt.toISOString(),
          restorableUntil: projectRestorableUntil(deletedAt).toISOString(), deletedAgain: true,
          startedBy: { kind: 'system', name: foundBy },
        });
        updated += 1;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return updated;
}

/** Runs `refreshDeletedProjectTimes` at the worker's start and then every hour. */
export async function runDeletedProjectTimesWorker(pool: Pool, boss: PgBoss, lifecycle: Pick<ProjectLifecyclePort, 'readProject'>) {
  await boss.createQueue(DELETED_PROJECT_TIMES_QUEUE);
  await boss.schedule(DELETED_PROJECT_TIMES_QUEUE, '23 * * * *');
  await runBackgroundSweep(boss, DELETED_PROJECT_TIMES_QUEUE, async () => {
    await refreshDeletedProjectTimes(pool, lifecycle);
  });
}
