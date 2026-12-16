/**
 * The one server helper for "this request would have to wait for a running change".
 *
 * A running change keeps its project row locked (`FOR SHARE OF ct`, and its environment row) for
 * its whole transaction where a worker holds a transaction (such as adoption, deployment and
 * operation workers), so the project cannot be renamed, disconnected or changed under them. A
 * request that needs the same row (`FOR UPDATE`, or an UPDATE of it) used to block inside
 * PostgreSQL until the change finished, with nothing shown to the user.
 *
 * The structural worker (and the teardown worker) hold no transaction while OpenTofu runs
 * (minutes): the structural worker holds its change with a lease instead
 * (`structural_changes.worker_lease_expires_at`, migration 064). Inside `queuedBehindChanges`,
 * `waitBrieflyForLocks` also locks the active structural changes in the request's scope and
 * answers `waiting_for_change` while one of them is leased (`refuseWhileStructuralRunHolds`), so a
 * request still waits for that run as it waited for the rows it used to lock. Taking the same rows
 * the worker's claim updates serializes the check against an existing change's claim.
 *
 * Use, in every transaction started by an HTTP request that locks a project or environment row:
 *
 *   return queuedBehindChanges(pool, { organizationId, cloudTargetId }, () => transaction(async client => {
 *     await waitBrieflyForLocks(client);
 *     ...
 *   }));
 *
 * `waitBrieflyForLocks` makes the transaction give up after a short wait for any lock (PostgreSQL
 * raises 55P03 and the transaction is rolled back, so nothing has been changed), and
 * `queuedBehindChanges` turns that into a `WaitingForChangeError` that names the running change.
 * The API layer answers it as HTTP 409 `waiting_for_change` (see `apps/web/src/auth.ts`).
 *
 * The locking itself is unchanged: what a change locks and what a request locks are the same as
 * before. Only the waiting moved from inside PostgreSQL to the page, where it can be explained.
 * Never call `waitBrieflyForLocks` in a worker transaction: a worker is meant to wait.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';
import { isUuid } from '../../core/src/applications';
import {
  WaitingForChangeError, isWaitingForChangeError, type RunningChange, type WaitingProject,
} from '../../core/src/waiting-for-change';
import { deletionPlanCloudTargetsSql } from './project-reach';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/** PostgreSQL's code for "could not get the lock within lock_timeout". */
export const LOCK_NOT_AVAILABLE = '55P03';
/** How long a request waits for a row before it answers `waiting_for_change`. */
export const REQUEST_LOCK_WAIT_MS = 1_500;

export function isLockNotAvailable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === LOCK_NOT_AVAILABLE;
}

/**
 * Limits every lock wait of the current transaction. Transaction-local (`set_config(..., true)`),
 * so the setting never leaks to the next user of a pooled connection. Call it right after BEGIN.
 * Inside `queuedBehindChanges`, it then answers `waiting_for_change` while the structural worker
 * holds a change in the request's scope (`refuseWhileStructuralRunHolds`).
 */
export async function waitBrieflyForLocks(client: Pick<PoolClient, 'query'>, lockWaitMs = REQUEST_LOCK_WAIT_MS): Promise<void> {
  await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${Math.max(1, Math.floor(lockWaitMs))}ms`]);
  const scope = requestScopes.getStore();
  if (scope) await refuseWhileStructuralRunHolds(client, typeof scope === 'function' ? scope() : scope);
}

/** The scope of the `queuedBehindChanges` call a request transaction runs in. */
const requestScopes = new AsyncLocalStorage<ChangeQueueScope | (() => ChangeQueueScope)>();

/** A structural run holds a change in the request's scope: answered like a busy row (`LOCK_NOT_AVAILABLE`). */
class StructuralRunHoldsScope extends Error {
  readonly code = LOCK_NOT_AVAILABLE;
  constructor() {
    super('A structural change is running in this project.');
  }
}

/**
 * The structural worker holds no row locks while OpenTofu runs, only its lease on the change. This
 * locks the active structural changes in `scope` (the rows the worker's claim, renewal and outcome
 * update) and refuses while one of them is leased. Locked until the request ends, so a claim waits
 * for the request, and a request waits (briefly, then `waiting_for_change`) for a claim in progress.
 * Scope: changes in the environment; in any environment of the project; or of the application.
 */
async function refuseWhileStructuralRunHolds(client: Pick<PoolClient, 'query'>, scope: ChangeQueueScope): Promise<void> {
  const cloudTargetId = uuidOrNull(scope.cloudTargetId);
  const environmentId = uuidOrNull(scope.environmentId);
  const applicationId = uuidOrNull(scope.applicationId);
  const projectId = scope.projectId?.trim() || null;
  if (!cloudTargetId && !environmentId && !applicationId && !projectId) return;
  const { rows } = await client.query<{ leased: boolean }>(`
    SELECT sc.worker_lease_expires_at > clock_timestamp() AS leased
    FROM structural_changes sc
    JOIN environments e ON (e.organization_id, e.id) = (sc.organization_id, sc.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ($1::uuid IS NULL OR sc.organization_id = $1::uuid)
      AND sc.status IN ('planning', 'applying', 'recovery_required')
      AND (
        e.id = $3::uuid
        OR ct.id = $2::uuid
        OR e.application_id = $4::uuid
        OR ct.project_id = $5::text
        OR ($2::uuid IS NOT NULL AND ct.project_id IN (
          SELECT alias.project_id FROM cloud_targets alias
          WHERE ($1::uuid IS NULL OR alias.organization_id = $1::uuid) AND alias.id = $2::uuid
        ))
      )
    ORDER BY sc.organization_id, sc.id
    FOR NO KEY UPDATE OF sc`, [uuidOrNull(scope.organizationId), cloudTargetId, environmentId, applicationId, projectId]);
  if (rows.some(row => row.leased)) throw new StructuralRunHoldsScope();
}

/** Where the request waits. Any one of the ids is enough; unknown or malformed ids are ignored. */
export interface ChangeQueueScope {
  organizationId?: string | null;
  cloudTargetId?: string | null;
  environmentId?: string | null;
  applicationId?: string | null;
  /** The GCP project ID. */
  projectId?: string | null;
  /**
   * Cloud Targets the signed-in account cannot reach (`hiddenTargetsOf(actor)`): work in them, and a
   * run that also covers one of them, is never named in the answer. Required, so that no request can
   * forget it; `null` only where nobody is signed in (a worker).
   */
  hiddenCloudTargetIds: readonly string[] | null;
}

interface RunningRow extends RunningChange {
  projectId: string;
  displayName: string;
}

const uuidOrNull = (value: string | null | undefined) => (isUuid(value) ? value : null);

/**
 * The change that is running in the scope's project right now, and the project. Read-only, takes
 * no locks. Only work that is actually executing counts (a change that waits for the user's
 * confirmation holds no lock). A change in the same environment is preferred, then the newest.
 * `running` is `null` when nothing was found: the caller then says "another change".
 */
export async function findRunningChange(db: Queryable, scope: ChangeQueueScope):
Promise<{ project: WaitingProject | null; running: RunningChange | null }> {
  const organizationId = uuidOrNull(scope.organizationId);
  const cloudTargetId = uuidOrNull(scope.cloudTargetId);
  const environmentId = uuidOrNull(scope.environmentId);
  const applicationId = uuidOrNull(scope.applicationId);
  const projectId = scope.projectId?.trim() || null;
  const hidden = (scope.hiddenCloudTargetIds ?? []).filter(isUuid);
  if (!cloudTargetId && !environmentId && !applicationId && !projectId) return { project: null, running: null };
  const values = [organizationId, cloudTargetId, environmentId, applicationId, projectId, hidden];
  const named = `
    WITH named AS (
      SELECT ct.organization_id, ct.id, ct.project_id, ct.display_name,
        (ct.id = $2::uuid OR EXISTS (SELECT 1 FROM environments e
          WHERE (e.organization_id, e.cloud_target_id) = (ct.organization_id, ct.id) AND e.id = $3::uuid)) AS exact
      FROM cloud_targets ct
      WHERE ($1::uuid IS NULL OR ct.organization_id = $1::uuid)
        AND NOT (ct.id = ANY($6::uuid[]))
        AND (
          ct.id = $2::uuid OR ct.project_id = $5::text OR EXISTS (SELECT 1 FROM environments e
            WHERE (e.organization_id, e.cloud_target_id) = (ct.organization_id, ct.id)
              AND (e.id = $3::uuid OR e.application_id = $4::uuid)))
    )`;
  const targets = `${named}, targets AS (
      SELECT ct.organization_id, ct.id, ct.project_id, ct.display_name
      FROM cloud_targets ct
      WHERE ($1::uuid IS NULL OR ct.organization_id = $1::uuid)
        AND NOT (ct.id = ANY($6::uuid[]))
        AND ct.project_id IN (SELECT project_id FROM named)
    )`;
  const { rows: [running] } = await db.query<RunningRow>(`${targets}
    SELECT r.*, (SELECT max(a.id)::text FROM audit_log a
      WHERE a.organization_id = r.organization_id AND r.audit_key IS NOT NULL AND a.details->>r.audit_key = r.id) AS "auditEntryId"
    FROM (
      SELECT 'change' AS kind, sc.id::text AS id, sc.organization_id, t.id AS "cloudTargetId", t.project_id AS "projectId",
        t.display_name AS "displayName", e.id AS "environmentId", e.name AS "environmentName",
        CASE WHEN sc.action = 'destroy' THEN 'remove' WHEN mr.applied_spec IS NULL THEN 'add' ELSE 'change' END AS action,
        mr.resource_type AS "resourceType", mr.name AS "resourceName", NULL::text AS "operationType",
        'changeId' AS audit_key, sc.created_at AS started_at, 1 AS rank
      FROM structural_changes sc
      JOIN environments e ON (e.organization_id, e.id) = (sc.organization_id, sc.environment_id)
      JOIN targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
      LEFT JOIN managed_resources mr ON (mr.organization_id, mr.id) = (sc.organization_id, sc.resource_id)
      WHERE sc.status IN ('planning', 'applying')
        OR (sc.status = 'recovery_required' AND sc.worker_lease_expires_at > clock_timestamp())
      UNION ALL
      SELECT 'teardown', et.id::text, et.organization_id, t.id, t.project_id, t.display_name, e.id, e.name,
        NULL, NULL, NULL, NULL, 'teardownId', et.created_at, 1
      FROM environment_teardowns et
      JOIN environments e ON (e.organization_id, e.id) = (et.organization_id, et.environment_id)
      JOIN targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
      WHERE et.status IN ('planning', 'destroying', 'auditing')
      UNION ALL
      SELECT 'application_deletion', ad.id::text, ad.organization_id, t.id, t.project_id, t.display_name, NULL, NULL,
        NULL, 'application', ad.application_name, NULL, NULL, ad.updated_at, 1
      FROM application_deletions ad
      JOIN targets t ON t.organization_id = ad.organization_id AND (
        EXISTS (SELECT 1 FROM LATERAL (${deletionPlanCloudTargetsSql('ad')}) dp WHERE dp.cloud_target_id = t.id)
        OR ((jsonb_typeof(ad.plan->'environments') IS DISTINCT FROM 'array' OR jsonb_array_length(ad.plan->'environments') = 0)
          AND EXISTS (SELECT 1 FROM environments e
            WHERE (e.organization_id, e.cloud_target_id) = (t.organization_id, t.id) AND e.application_id = ad.application_id))
      )
      WHERE ad.status = 'running'
        AND NOT EXISTS (SELECT 1 FROM LATERAL (${deletionPlanCloudTargetsSql('ad')}) dp WHERE dp.cloud_target_id = ANY($6::uuid[]))
      UNION ALL
      SELECT 'deployment', d.id::text, d.organization_id, t.id, t.project_id, t.display_name, e.id, e.name,
        NULL, mr.resource_type, mr.name, NULL, NULL, d.created_at, 2
      FROM deployments d
      JOIN environments e ON (e.organization_id, e.id) = (d.organization_id, d.environment_id)
      JOIN targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
      LEFT JOIN managed_resources mr ON (mr.organization_id, mr.id) = (d.organization_id, d.managed_resource_id)
      WHERE d.status IN ('building', 'migrating', 'rolling_out')
      UNION ALL
      SELECT 'operation', o.id::text, o.organization_id, t.id, t.project_id, t.display_name, e.id, e.name,
        NULL, NULL, o.resource_name, o.operation_type, NULL, o.created_at, 2
      FROM operations o
      JOIN targets t ON (t.organization_id, t.id) = (o.organization_id, o.cloud_target_id)
      LEFT JOIN environments e ON (e.organization_id, e.id) = (o.organization_id, o.environment_id)
      WHERE o.status = 'running'
      UNION ALL
      SELECT 'ownership', oc.id::text, oc.organization_id, t.id, t.project_id, t.display_name, e.id, e.name,
        oc.action, NULL, oc.native_name, NULL, 'ownershipChangeId', oc.created_at, 2
      FROM resource_ownership_changes oc
      JOIN targets t ON (t.organization_id, t.id) = (oc.organization_id, oc.cloud_target_id)
      LEFT JOIN environments e ON (e.organization_id, e.id) = (oc.organization_id, oc.environment_id)
      WHERE oc.status IN ('planning', 'executing')
      UNION ALL
      SELECT 'access_change', im.id::text, im.organization_id, t.id, t.project_id, t.display_name, NULL, NULL,
        NULL, NULL, NULL, NULL, NULL, im.created_at, 3
      FROM iam_mutation_requests im
      JOIN targets t ON (t.organization_id, t.id) = (im.organization_id, im.cloud_target_id)
      WHERE im.status = 'requested' AND im.created_at > clock_timestamp() - interval '2 minutes'
    ) r
    ORDER BY (r."environmentId" IS NOT DISTINCT FROM $3::uuid AND $3::uuid IS NOT NULL) DESC, r.rank, r.started_at DESC
    LIMIT 1`, values);
  if (running) {
    const { projectId: runningProjectId, displayName, ...rest } = running;
    const change: RunningChange = {
      kind: rest.kind, id: rest.id, cloudTargetId: rest.cloudTargetId,
      environmentId: rest.environmentId ?? null, environmentName: rest.environmentName ?? null,
      action: rest.action ?? null, resourceType: rest.resourceType ?? null, resourceName: rest.resourceName ?? null,
      operationType: rest.operationType ?? null, auditEntryId: rest.auditEntryId ?? null,
    };
    return { project: { cloudTargetId: rest.cloudTargetId, projectId: runningProjectId, displayName }, running: change };
  }
  const { rows: [project] } = await db.query<WaitingProject>(`${named}
    SELECT id AS "cloudTargetId", project_id AS "projectId", display_name AS "displayName"
    FROM named ORDER BY exact DESC, id LIMIT 1`, values);
  return { project: project ?? null, running: null };
}

/** The error for a busy row in `scope`. The lookup never fails the request: at worst nothing is named. */
export async function waitingForChange(pool: Queryable, scope: ChangeQueueScope): Promise<WaitingForChangeError> {
  try {
    const { project, running } = await findRunningChange(pool, scope);
    return new WaitingForChangeError(project, running);
  } catch (error) {
    console.warn(`Soldeck could not read which change is running: ${error instanceof Error ? error.message : 'unknown error'}`);
    return new WaitingForChangeError(null, null);
  }
}

/**
 * Runs `run` (which starts its own transaction and calls `waitBrieflyForLocks` in it). When a lock
 * was not available in time, throws a `WaitingForChangeError` for `scope` instead of PostgreSQL's
 * error. `scope` may be a function when the ids are only known after `run` started.
 */
export async function queuedBehindChanges<T>(pool: Queryable, scope: ChangeQueueScope | (() => ChangeQueueScope),
  run: () => Promise<T>): Promise<T> {
  try {
    return await requestScopes.run(scope, run);
  } catch (error) {
    if (isWaitingForChangeError(error) || !isLockNotAvailable(error)) throw error;
    throw await waitingForChange(pool, typeof scope === 'function' ? scope() : scope);
  }
}

/**
 * A transaction started by a request, in one call: BEGIN, `waitBrieflyForLocks`, `run`, COMMIT
 * (ROLLBACK on any error), wrapped in `queuedBehindChanges`. For modules whose own `transaction`
 * helper is also used by workers.
 */
export function requestTransaction<T>(pool: Pool, scope: ChangeQueueScope | (() => ChangeQueueScope),
  run: (client: PoolClient) => Promise<T>): Promise<T> {
  return queuedBehindChanges(pool, scope, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await waitBrieflyForLocks(client);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
}
