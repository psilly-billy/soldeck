import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import { splitConfirmOverrides } from '../../core/src/overrides';
import type { OperationRecord } from '../../core/src/operations';
import {
  STATE_BUCKET_MOVE_OPERATION, STATE_MOVE_IN_PROGRESS_MESSAGE, STATE_MOVED_MARKER_FILE, StateLocationError,
  StateLocationRequestError, buildStateMovedMarker, sameStateObjectContent, stateObjectSelectors,
  type CloudTargetStateLocation, type StateBucketSource, type StateLocationErrorCode, type StateObjectMetadata,
  type StateStoragePort,
} from '../../core/src/state-location';
import { environmentStatePrefix } from '../../core/src/audit-teardown';
import { ENVIRONMENT_RECORDS_FILE } from '../../core/src/project-records';
import { systemResourceConfigFromEnv, type SystemResourceConfig } from '../../core/src/system-resources';
import { activeBucketStatusesSql, bucketOperationTypesSql } from './migrations/036-bucket-operations';
import { activeStateMoveStatusesSql } from './migrations/045-project-state-buckets';
import { lockOperationLease } from './operation-provider-steps';
import { requestTransaction } from './change-queue';
import { hiddenTargetsOf, refuseHidden } from './project-reach';

type Queryable = Pool | PoolClient;
type Enqueue = (client: PoolClient, boss: PgBoss, organizationId: string, operationId: string, startAfter?: Date) => Promise<void>;
type StateMoveOperation = OperationRecord & { operationType: typeof STATE_BUCKET_MOVE_OPERATION };

export function isStateMoveOperation(operation: OperationRecord): operation is StateMoveOperation {
  return operation.operationType === STATE_BUCKET_MOVE_OPERATION;
}

/**
 * SQL arm (for `UNION ALL`) that finds a queued or running state move for the cloud target of an
 * Environment. `environmentPredicate` applies to `sme.id`, for example `= $2` or `= ANY($2::uuid[])`.
 */
export function activeStateMoveSql(organizationParam: string, environmentPredicate: string) {
  return `SELECT 1 FROM operations sm
    JOIN environments sme ON (sme.organization_id, sme.cloud_target_id) = (sm.organization_id, sm.cloud_target_id)
    WHERE sm.operation_type = '${STATE_BUCKET_MOVE_OPERATION}' AND sm.status IN ${activeStateMoveStatusesSql}
      AND sme.organization_id = ${organizationParam} AND sme.id ${environmentPredicate}`;
}

export async function hasActiveStateMove(db: Queryable, organizationId: string, environmentIds: readonly string[]) {
  if (!environmentIds.length) return false;
  const { rowCount } = await db.query(`${activeStateMoveSql('$1', '= ANY($2::uuid[])')} LIMIT 1`,
    [organizationId, [...environmentIds]]);
  return Boolean(rowCount);
}

/** Refuses any change to these Environments while their project's state is being moved. */
export async function assertNoActiveStateMove(
  db: Queryable, organizationId: string, environmentIds: readonly string[],
  error: (message: string) => Error = message => new StateLocationRequestError('state_move_active', message),
) {
  if (await hasActiveStateMove(db, organizationId, environmentIds)) throw error(STATE_MOVE_IN_PROGRESS_MESSAGE);
}

/** A state move is queued or running for any cloud target of this GCP project (any organization). */
export async function hasActiveStateMoveForProject(db: Queryable, projectId: string) {
  const { rowCount } = await db.query(`SELECT 1 FROM operations
    WHERE operation_type = '${STATE_BUCKET_MOVE_OPERATION}' AND status IN ${activeStateMoveStatusesSql}
      AND parameters->>'projectId' = $1 LIMIT 1`, [projectId]);
  return Boolean(rowCount);
}

export interface TargetStateRow {
  organizationId: string;
  id: string;
  projectId: string;
  region: string;
  disconnected: boolean;
  bucket: string | null;
  source: StateBucketSource | null;
  previousBucket: string | null;
  ensuredAt: string | null;
  /** `ensuredAt` in epoch milliseconds: when the bucket was last created or its access granted. */
  ensuredAtMs: number | null;
  movedAt: string | null;
  error: { code: StateLocationErrorCode; message: string; at: string } | null;
}

const stateColumns = `organization_id AS "organizationId", id, project_id AS "projectId", default_region AS region,
  disconnected_at IS NOT NULL AS disconnected, state_bucket AS bucket, state_bucket_source AS source,
  state_bucket_previous AS "previousBucket", state_bucket_ensured_at::text AS "ensuredAt",
  (extract(epoch FROM state_bucket_ensured_at) * 1000)::float8 AS "ensuredAtMs",
  state_bucket_moved_at::text AS "movedAt", state_bucket_error AS error`;

export async function findTargetStateRow(db: Queryable, organizationId: string, targetId: string, lock = '') {
  if (!isUuid(targetId)) return null;
  const { rows: [row] } = await db.query<TargetStateRow>(`SELECT ${stateColumns} FROM cloud_targets
    WHERE organization_id = $1 AND id = $2 ${lock}`, [organizationId, targetId]);
  return row ?? null;
}

/**
 * The cloud target an OpenTofu run belongs to: by id when known, otherwise the connected target
 * for the project in this organization (falling back to the newest disconnected one).
 */
export async function findStateRowFor(db: Queryable, target: { organizationId: string; projectId: string; cloudTargetId?: string | null }) {
  if (target.cloudTargetId && isUuid(target.cloudTargetId)) {
    const row = await findTargetStateRow(db, target.organizationId, target.cloudTargetId);
    if (row && row.projectId === target.projectId) return row;
  }
  const { rows: [row] } = await db.query<TargetStateRow>(`SELECT ${stateColumns} FROM cloud_targets
    WHERE organization_id = $1 AND project_id = $2
    ORDER BY disconnected_at IS NULL DESC, disconnected_at DESC NULLS LAST, id LIMIT 1`,
  [target.organizationId, target.projectId]);
  return row ?? null;
}

/**
 * Records a target's state location only when none is recorded yet (a recorded location is never
 * overwritten here; only a completed move switches it). Returns the location now recorded.
 */
export async function recordStateBucket(db: Queryable, organizationId: string, targetId: string,
  bucket: string, source: StateBucketSource) {
  await db.query(`UPDATE cloud_targets SET state_bucket = $3, state_bucket_source = $4, state_bucket_error = NULL,
      state_bucket_ensured_at = CASE WHEN $4 = 'project' THEN clock_timestamp() ELSE state_bucket_ensured_at END
    WHERE organization_id = $1 AND id = $2 AND state_bucket IS NULL`, [organizationId, targetId, bucket, source]);
  const row = await findTargetStateRow(db, organizationId, targetId);
  if (!row?.bucket || !row.source) throw new Error('The project state location could not be recorded.');
  return { bucket: row.bucket, source: row.source };
}

/** Why the bucket could not be created yet. Ignored once a location is recorded. */
export async function recordStateBucketError(db: Queryable, organizationId: string, targetId: string,
  error: { code: StateLocationErrorCode; message: string }) {
  await db.query(`UPDATE cloud_targets SET state_bucket_error = jsonb_build_object('code', $3::text, 'message', $4::text,
      'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    WHERE organization_id = $1 AND id = $2 AND state_bucket IS NULL`, [organizationId, targetId, error.code, error.message]);
}

/** PostgreSQL's code for "could not get the lock within lock_timeout". */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Runs `write` on its own connection and gives up (answers `null`) when the project row stays
 * locked for `lockTimeoutMs`.
 *
 * Why: a running change of some workers keeps the project row locked (`FOR SHARE OF ct`) for its
 * whole transaction, and the state location is first needed inside that same change. (The
 * structural worker holds the row only while it claims its change and records its outcome.) A plain UPDATE of
 * the row from another connection would wait for a transaction that is itself waiting for the
 * UPDATE, forever. PostgreSQL cannot see that deadlock (the first connection is idle, not waiting).
 */
async function writeUnlessLocked<T>(pool: Pool, lockTimeoutMs: number, write: (client: PoolClient) => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${Math.max(1, Math.floor(lockTimeoutMs))}ms`]);
    const result = await write(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((error as { code?: string }).code === LOCK_NOT_AVAILABLE) return null;
    throw error;
  } finally {
    client.release();
  }
}

/**
 * `recordStateBucket` for callers that may run inside a change that holds the project row locked:
 * answers `null` when the row is locked, so the caller can use the bucket now and record it later.
 */
export function tryRecordStateBucket(pool: Pool, organizationId: string, targetId: string,
  bucket: string, source: StateBucketSource, lockTimeoutMs = 2_000) {
  return writeUnlessLocked(pool, lockTimeoutMs, client => recordStateBucket(client, organizationId, targetId, bucket, source));
}

/** `recordStateBucketError` that gives up when the project row is locked. Answers whether it was written. */
export async function tryRecordStateBucketError(pool: Pool, organizationId: string, targetId: string,
  error: { code: StateLocationErrorCode; message: string }, lockTimeoutMs = 2_000): Promise<boolean> {
  return await writeUnlessLocked(pool, lockTimeoutMs, async client => {
    await recordStateBucketError(client, organizationId, targetId, error);
    return true;
  }) ?? false;
}

/** Audit action of the one-time legacy backfill. Its row (append-only) marks the backfill as done. */
export const LEGACY_STATE_BACKFILL_ACTION = 'state_bucket_legacy_backfill';

/**
 * Worker startup with `SOLDECK_STATE_BUCKET` set: targets connected before per-project buckets
 * keep using that shared bucket, recorded as `legacy`. Runs once per install: the first run records
 * every target without a location and writes an audit row per organization; later runs see that
 * row and change nothing, so targets connected afterwards get their own bucket. Never creates anything.
 */
export async function backfillLegacyStateBuckets(pool: Pool, legacyBucket: string | null | undefined) {
  const bucket = legacyBucket?.trim();
  if (!bucket) return 0;
  return transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [LEGACY_STATE_BACKFILL_ACTION]);
    const { rowCount: done } = await client.query('SELECT 1 FROM audit_log WHERE action = $1 LIMIT 1',
      [LEGACY_STATE_BACKFILL_ACTION]);
    if (done) return 0;
    // One audit row per organization whose projects were kept on the shared bucket; at least one row
    // in all (the first organization) so the backfill is marked done even when nothing was recorded.
    const { rows: [{ count }] } = await client.query<{ count: number }>(`
      WITH updated AS (
        UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'legacy', state_bucket_error = NULL
        WHERE state_bucket IS NULL RETURNING organization_id
      ), per_org AS (
        SELECT organization_id, count(*)::int AS targets FROM updated GROUP BY organization_id
        UNION ALL SELECT id, 0 FROM organizations WHERE NOT EXISTS (SELECT 1 FROM updated)
          AND id = (SELECT id FROM organizations ORDER BY id LIMIT 1)
      ), marked AS (
        INSERT INTO audit_log (organization_id, actor, action, outcome, details)
        SELECT organization_id, 'operations worker', $1, 'succeeded', jsonb_build_object('bucket', $2::text, 'projects', targets,
          'note', 'Projects connected before per-project state buckets keep their state in this shared bucket. Projects connected later get their own bucket.')
        FROM per_org RETURNING 1
      ) SELECT coalesce((SELECT sum(targets) FROM per_org), 0)::int AS count, (SELECT count(*) FROM marked) AS marked`,
    [LEGACY_STATE_BACKFILL_ACTION, bucket]);
    return count;
  });
}

export interface SystemResourceConfigOptions {
  /**
   * Projects the signed-in account cannot reach (`hiddenTargetsOf(actor)`).
   * Pass `null` when no account is acting (worker, startup checks).
   */
  hiddenCloudTargetIds: readonly string[] | null;
  env?: Record<string, string | undefined>;
}

/**
 * True when the bucket named by `column` is listed (found in Google, or managed by Soldeck) in a
 * project the account reaches. `$1` is the hidden Cloud Target ids.
 */
function bucketInVisibleProjectSql(column: string): string {
  return `(${column} IS NOT NULL AND (
        EXISTS (
          SELECT 1 FROM external_resources er
          WHERE er.resource_type = 'bucket' AND er.native_name = ${column}
            AND NOT (er.cloud_target_id = ANY($1::uuid[]))
        )
        OR EXISTS (
          SELECT 1 FROM managed_resources mr
          JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
          WHERE mr.resource_type = 'bucket' AND mr.name = ${column}
            AND mr.released_at IS NULL
            -- Created or adopted, so it exists in Google: a name merely asked for proves nothing.
            AND (mr.applied_spec IS NOT NULL OR mr.adoption IS NOT NULL)
            AND NOT (e.cloud_target_id = ANY($1::uuid[]))
        )
      ))`;
}

/**
 * Soldeck system resource configuration from the environment plus every state bucket recorded in
 * the database for projects visible to the caller: each visible target's current bucket, and each
 * bucket moved away from (with where it moved to when that target is visible). A bucket in a
 * visible project that a hidden project moved away from stays protected without naming the hidden
 * project or its destination bucket. A bucket the account can see that a hidden project still keeps
 * its records in is listed as still in use (`stateBucketsStillInUse`), again without naming the
 * project, so it is never described as a copy Soldeck no longer writes to. Exact names only.
 */
export async function systemResourceConfig(db: Queryable, options: SystemResourceConfigOptions):
Promise<SystemResourceConfig> {
  const env = options.env ?? process.env;
  const hidden = options.hiddenCloudTargetIds ? [...options.hiddenCloudTargetIds] : [];
  const { rows } = await db.query<{
    current: string | null;
    previous: string | null;
    projectId: string;
    hidden: boolean;
    previousInVisibleProject: boolean;
    currentInVisibleProject: boolean;
  }>(`
    SELECT ct.state_bucket AS current, ct.state_bucket_previous AS previous, ct.project_id AS "projectId",
      (ct.id = ANY($1::uuid[])) AS hidden,
      ${bucketInVisibleProjectSql('ct.state_bucket_previous')} AS "previousInVisibleProject",
      ${bucketInVisibleProjectSql('ct.state_bucket')} AS "currentInVisibleProject"
    FROM cloud_targets ct
    WHERE ct.state_bucket IS NOT NULL OR ct.state_bucket_previous IS NOT NULL
    ORDER BY ct.disconnected_at IS NULL, ct.id`, [hidden]);
  const visibleRows = rows.filter(row => !row.hidden);
  const current = new Set(visibleRows.flatMap(row => row.current ? [row.current] : []));
  // Buckets a hidden project still keeps its records in. Only the ones the account can see anyway
  // are reported, as "still in use": never as a copy Soldeck no longer writes to.
  const usedByHidden = new Set(rows.flatMap(row => row.hidden && row.current ? [row.current] : []));
  const stillInUse = new Set<string>();
  for (const row of rows) {
    if (row.hidden && row.current && row.currentInVisibleProject && !current.has(row.current)) stillInUse.add(row.current);
  }
  const former: Record<string, string | null> = {};
  for (const { current: movedTo, previous } of visibleRows) {
    if (!previous || current.has(previous)) continue;
    if (usedByHidden.has(previous)) {
      stillInUse.add(previous);
      continue;
    }
    // Moved to different buckets by different targets: no single "moved to" name.
    former[previous] = Object.prototype.hasOwnProperty.call(former, previous) && former[previous] !== movedTo ? null : movedTo;
  }
  for (const row of rows) {
    if (!row.hidden || !row.previous || !row.previousInVisibleProject) continue;
    if (current.has(row.previous) || stillInUse.has(row.previous)) continue;
    if (Object.prototype.hasOwnProperty.call(former, row.previous)) continue;
    former[row.previous] = null;
  }
  // Connected targets come last in the query, so they win when a project id appears more than once.
  const moved: Record<string, { from: string; to: string }> = {};
  for (const { current: to, previous: from, projectId } of visibleRows) {
    if (from && to && from !== to) moved[projectId] = { from, to };
  }
  return {
    ...systemResourceConfigFromEnv(env),
    stateBuckets: [...current].sort(),
    formerStateBuckets: former,
    movedStateBuckets: moved,
    stateBucketsStillInUse: [...stillInUse].sort(),
  };
}

/**
 * What still runs for a target's Environments (or the target itself). `null` when nothing does.
 * Used before a move is admitted, before it starts, and again inside the transaction that switches
 * the state location.
 */
export async function activeTargetWork(db: Queryable, organizationId: string, targetId: string, projectId: string,
  excludeOperationId?: string): Promise<string | null> {
  const { rows: [row] } = await db.query<{ kind: string }>(`
    WITH envs AS (SELECT id FROM environments WHERE organization_id = $1 AND cloud_target_id = $2)
    SELECT 'an operation' AS kind FROM operations o WHERE o.organization_id = $1
      AND o.status IN ('awaiting_confirmation', 'queued', 'running') AND ($4::uuid IS NULL OR o.id <> $4::uuid)
      AND (o.cloud_target_id = $2 OR o.environment_id IN (SELECT id FROM envs)
        OR o.parameters->>'sourceEnvironmentId' IN (SELECT id::text FROM envs))
    UNION ALL SELECT 'a bucket deletion' FROM operations o
      WHERE o.operation_type IN ${bucketOperationTypesSql} AND o.status IN ${activeBucketStatusesSql}
        AND o.parameters->>'projectId' = $3
    UNION ALL SELECT 'a deployment' FROM deployments d WHERE d.organization_id = $1 AND d.environment_id IN (SELECT id FROM envs)
      AND d.status IN ('queued', 'building', 'migrating', 'rolling_out')
    UNION ALL SELECT 'a structural change' FROM structural_changes sc WHERE sc.organization_id = $1
      AND sc.environment_id IN (SELECT id FROM envs)
      AND sc.status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
    UNION ALL SELECT 'a teardown' FROM environment_teardowns et WHERE et.organization_id = $1
      AND et.environment_id IN (SELECT id FROM envs)
      AND et.status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')
    UNION ALL SELECT 'an ownership change' FROM resource_ownership_changes oc WHERE oc.organization_id = $1
      AND oc.environment_id IN (SELECT id FROM envs)
      AND oc.status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required')
      AND (oc.status <> 'awaiting_confirmation' OR oc.expires_at > clock_timestamp())
    UNION ALL SELECT 'a database administration change' FROM database_admin_mutations dam
      WHERE dam.reservation_released_at IS NULL AND ((dam.organization_id = $1 AND dam.environment_id IN (SELECT id FROM envs))
        OR (dam.organization_id = $1 AND dam.cloud_target_id = $2))
    LIMIT 1`, [organizationId, targetId, projectId, excludeOperationId ?? null]);
  return row?.kind ?? null;
}

const MOVE_COLUMNS = `id AS "operationId", status, error_message AS "errorMessage",
  created_at::text AS "createdAt", completed_at::text AS "completedAt"`;

function toLocation(row: TargetStateRow, move: CloudTargetStateLocation['move']): CloudTargetStateLocation {
  return {
    cloudTargetId: row.id,
    projectId: row.projectId,
    bucket: row.bucket,
    source: row.source,
    previousBucket: row.previousBucket,
    ensuredAt: row.ensuredAt,
    movedAt: row.movedAt,
    error: row.bucket ? null : row.error,
    move,
  };
}

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function audit(client: PoolClient, organizationId: string, targetId: string, actor: string, outcome: string, details: object) {
  await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6)`, [organizationId, targetId, actor, STATE_BUCKET_MOVE_OPERATION, outcome, details]);
}

function parseMoveRequest(body: unknown): { requestId: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'requestId')) {
    throw new StateLocationRequestError('invalid_request', 'Send only a requestId.', 400);
  }
  const { requestId } = body as { requestId?: unknown };
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId)) {
    throw new StateLocationRequestError('invalid_request', 'Provide a lower-case UUID requestId.', 400);
  }
  return { requestId };
}

/**
 * Read and "Move state to this project" for one cloud target. Reads the database only. Every refusal
 * left is a lock or an integrity check (another move or change running, nothing to move, the
 * project disconnected); there is no Soldeck-only restriction to confirm.
 */
export function stateLocations(pool: Pool, boss: PgBoss, actor: ActorContext, enqueue: Enqueue) {
  const organizationId = actor.organizationId;
  /** A project the account cannot reach is answered exactly like one that does not exist (docs/adr/0006). */
  const missing = () => new StateLocationRequestError('not_found', 'Project not found.', 404);

  async function latestMove(db: Queryable, targetId: string) {
    const { rows: [move] } = await db.query<NonNullable<CloudTargetStateLocation['move']>>(`SELECT ${MOVE_COLUMNS}
      FROM operations WHERE organization_id = $1 AND cloud_target_id = $2 AND operation_type = '${STATE_BUCKET_MOVE_OPERATION}'
      ORDER BY created_at DESC, id DESC LIMIT 1`, [organizationId, targetId]);
    return move ?? null;
  }

  return {
    async get(targetId: string): Promise<CloudTargetStateLocation> {
      await refuseHidden(pool, actor, targetId, missing);
      const row = await findTargetStateRow(pool, organizationId, targetId);
      if (!row) throw missing();
      return toLocation(row, await latestMove(pool, targetId));
    },

    async requestMove(targetId: string, body: unknown): Promise<CloudTargetStateLocation> {
      // A generic client may send `confirmOverrides`; this request has no warnings, so it is ignored.
      const { requestId } = parseMoveRequest(splitConfirmOverrides(body).body);
      if (!isUuid(targetId)) throw missing();
      // Answers `waiting_for_change` instead of blocking while a change holds the project row.
      await requestTransaction(pool, { organizationId, cloudTargetId: targetId, hiddenCloudTargetIds: hiddenTargetsOf(actor) }, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`state-move-request/${organizationId}/${requestId}`]);
        const { rows: [previous] } = await client.query<{ cloudTargetId: string }>(`SELECT cloud_target_id AS "cloudTargetId"
          FROM operations WHERE organization_id = $1 AND operation_type = '${STATE_BUCKET_MOVE_OPERATION}'
            AND parameters->>'requestId' = $2`, [organizationId, requestId]);
        if (previous) {
          if (previous.cloudTargetId.toLowerCase() !== targetId.toLowerCase()) {
            throw new StateLocationRequestError('request_conflict', 'This request ID was already used for another project.');
          }
          return;
        }
        // Where an id of nothing is found to be one: a request ID used for another project is a conflict for both.
        await refuseHidden(client, actor, targetId, missing);
        const target = await findTargetStateRow(client, organizationId, targetId, 'FOR UPDATE');
        if (!target) throw missing();
        if (target.disconnected) throw new StateLocationRequestError('target_disconnected', 'Connect the project first.');
        if (target.source !== 'legacy' || !target.bucket) {
          throw new StateLocationRequestError('not_legacy', target.source === 'project'
            ? 'This project already keeps its state in a bucket inside the project.'
            : 'This project has no shared state location to move from.');
        }
        await client.query(`SELECT id FROM environments WHERE organization_id = $1 AND cloud_target_id = $2 ORDER BY id FOR UPDATE`,
          [organizationId, targetId]);
        const { rowCount: moving } = await client.query(`SELECT 1 FROM operations WHERE organization_id = $1 AND cloud_target_id = $2
          AND operation_type = '${STATE_BUCKET_MOVE_OPERATION}' AND status IN ${activeStateMoveStatusesSql}`, [organizationId, targetId]);
        if (moving) throw new StateLocationRequestError('state_move_active', 'A state move is already running for this project.');
        const busy = await activeTargetWork(client, organizationId, targetId, target.projectId);
        if (busy) {
          throw new StateLocationRequestError('resource_busy',
            `Wait until ${busy} in this project finishes, then move the state. Nothing can run while state moves.`);
        }
        const operationId = randomUUID();
        const parameters = {
          requestId, projectId: target.projectId, sourceBucket: target.bucket,
          authorization: { actor: actor.actor },
        };
        await client.query(`INSERT INTO operations
          (organization_id, id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters,
           confirmed_at, requested_by, started_by_kind, started_by_details)
          VALUES ($1, $2, '${STATE_BUCKET_MOVE_OPERATION}', 'managed', $3, $4, $3, 'queued', $5, clock_timestamp(), $6,
            'operator', jsonb_build_object('name', $6::text))`,
        [organizationId, operationId, targetId, target.projectId, parameters, actor.actor]);
        await audit(client, organizationId, targetId, actor.actor, 'requested', {
          operationId, correlationId: operationId, projectId: target.projectId, sourceBucket: target.bucket,
        });
        await enqueue(client, boss, organizationId, operationId);
      });
      return this.get(targetId);
    },
  };
}

export class StateMoveFailure extends Error {}

/**
 * Worker side of "Move state to this project". Copies every live object of the target's
 * Environments from the legacy bucket into the project's own bucket (pinned to the listed
 * generation), verifies each copy by size, CRC32C and MD5, checks the originals did not change,
 * and only then switches the recorded location in one transaction. Any problem stops it without
 * switching. It never deletes or changes an object it copies, and a re-run is safe. In the same
 * transaction as the switch it leaves one note per environment that has a records copy
 * (`moved.json`, see core state-location.ts) beside that copy in the legacy bucket, so the stale
 * copy is never offered for a rebuild; a note that cannot be written undoes the switch.
 */
export async function runStateMoveOperation(pool: Pool, port: StateStoragePort | undefined,
  operation: StateMoveOperation, leaseToken: string) {
  const { organizationId, id, cloudTargetId } = operation;
  const keys = [organizationId, id];
  const sourceBucket = String(operation.parameters.sourceBucket ?? '');
  const projectId = String(operation.parameters.projectId ?? '');
  const heartbeat = setInterval(() => {
    void pool.query(`UPDATE operations SET worker_lease_expires_at = clock_timestamp() + interval '120 seconds'
      WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
        AND worker_lease_expires_at > clock_timestamp() AND status = 'running'`, [...keys, leaseToken]).catch(() => {});
  }, 30_000);
  heartbeat.unref();

  const fenced = <T>(run: (client: PoolClient) => Promise<T>) => transaction(pool, async client => {
    await lockOperationLease(client, organizationId, id, leaseToken);
    return run(client);
  });
  const finish = (outcome: 'succeeded' | 'failed', result: object, message: string | null) => fenced(async client => {
    await client.query(`UPDATE operations SET status = $3, completed_at = clock_timestamp(), result = $4, error_message = $5,
        worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
      WHERE organization_id = $1 AND id = $2`, [...keys, outcome, result, message]);
    await audit(client, organizationId, cloudTargetId, 'operations worker', outcome, {
      operationId: id, correlationId: id, projectId, sourceBucket, ...result, ...(message ? { error: message } : {}),
    });
  });

  const progress: Record<string, unknown> = { sourceBucket, copied: 0, alreadyPresent: 0, total: 0 };
  try {
    const preflight = await fenced(async client => {
      const target = await findTargetStateRow(client, organizationId, cloudTargetId, 'FOR UPDATE');
      if (!target || target.projectId !== projectId) throw new StateMoveFailure('The project changed after the move was requested.');
      if (target.source === 'project' && target.previousBucket === sourceBucket) return { done: true as const, target };
      if (target.disconnected) throw new StateMoveFailure('The project was disconnected. Connect it and move the state again.');
      if (target.source !== 'legacy' || target.bucket !== sourceBucket) {
        throw new StateMoveFailure('The project\'s state location changed after the move was requested.');
      }
      const busy = await activeTargetWork(client, organizationId, cloudTargetId, projectId, id);
      if (busy) throw new StateMoveFailure(`The move did not start because ${busy} began in this project. Try again when it finishes.`);
      const { rows: environments } = await client.query<{ id: string }>(
        'SELECT id FROM environments WHERE organization_id = $1 AND cloud_target_id = $2 ORDER BY id', [organizationId, cloudTargetId]);
      return { done: false as const, target, environments: environments.map(row => row.id) };
    });
    if (preflight.done) {
      await finish('succeeded', { ...progress, destinationBucket: preflight.target.bucket }, null);
      return;
    }
    if (!port) throw new StateMoveFailure('Cloud Storage is not available on this worker.');

    const { bucket: destinationBucket } = await port.ensureProjectBucket({ projectId, region: preflight.target.region });
    progress.destinationBucket = destinationBucket;
    const selectors = stateObjectSelectors(preflight.environments.map(environmentId => ({ organizationId, environmentId, projectId })));
    const environmentPrefixes = preflight.environments.map(environmentId => environmentStatePrefix({ organizationId, environmentId }));
    const movedMarkerKeys = new Set(environmentPrefixes.map(prefix => `${prefix}/${STATE_MOVED_MARKER_FILE}`));

    const snapshot = async () => {
      const objects = new Map<string, StateObjectMetadata>();
      for (const prefix of selectors.prefixes) {
        for (const object of await port.listObjects(sourceBucket, prefix)) {
          // An earlier attempt's note (its switch was not committed) is the move's own, not state to copy.
          if (movedMarkerKeys.has(object.name)) continue;
          objects.set(object.name, object);
        }
      }
      for (const name of selectors.exact) {
        const object = await port.readObject(sourceBucket, name);
        if (object) objects.set(object.name, object);
      }
      return objects;
    };

    const originals = destinationBucket === sourceBucket ? new Map<string, StateObjectMetadata>() : await snapshot();
    progress.total = originals.size;
    for (const object of [...originals.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!object.crc32c || !object.md5Hash) {
        throw new StateMoveFailure(`Cloud Storage did not report checksums for ${object.name}, so its copy could not be verified.`);
      }
      const existing = await port.readObject(destinationBucket, object.name);
      if (sameStateObjectContent(object, existing)) {
        progress.alreadyPresent = Number(progress.alreadyPresent) + 1;
        continue;
      }
      const copied = await port.copyObject(sourceBucket, object, destinationBucket);
      const verified = sameStateObjectContent(object, copied) ? await port.readObject(destinationBucket, object.name) : null;
      if (!sameStateObjectContent(object, verified)) {
        throw new StateMoveFailure(`The copy of ${object.name} does not match the original (size, CRC32C or MD5 differ).`);
      }
      progress.copied = Number(progress.copied) + 1;
    }

    if (destinationBucket !== sourceBucket) {
      const after = await snapshot();
      const unchanged = after.size === originals.size &&
        [...originals].every(([name, object]) => after.get(name)?.generation === object.generation);
      if (!unchanged) throw new StateMoveFailure('State in the shared bucket changed during the move. Try again when nothing is running.');
    }

    await fenced(async client => {
      await findTargetStateRow(client, organizationId, cloudTargetId, 'FOR UPDATE');
      await client.query('SELECT id FROM environments WHERE organization_id = $1 AND cloud_target_id = $2 ORDER BY id FOR UPDATE',
        [organizationId, cloudTargetId]);
      const busy = await activeTargetWork(client, organizationId, cloudTargetId, projectId, id);
      if (busy) throw new StateMoveFailure(`The location was not switched because ${busy} began in this project. Try again when it finishes.`);
      const switched = await client.query(`UPDATE cloud_targets SET state_bucket = $3, state_bucket_source = 'project',
          state_bucket_previous = $4, state_bucket_moved_at = clock_timestamp(), state_bucket_ensured_at = clock_timestamp(),
          state_bucket_error = NULL
        WHERE organization_id = $1 AND id = $2 AND state_bucket = $4 AND state_bucket_source = 'legacy' AND disconnected_at IS NULL`,
      [organizationId, cloudTargetId, destinationBucket, sourceBucket]);
      if (switched.rowCount !== 1) throw new StateMoveFailure('The project\'s state location changed during the move.');
      // Inside the transaction, after the switch: a note that cannot be written rolls the switch back.
      progress.movedNotes = 0;
      if (destinationBucket !== sourceBucket) {
        const movedAt = new Date().toISOString();
        for (const prefix of environmentPrefixes) {
          const records = originals.get(`${prefix}/${ENVIRONMENT_RECORDS_FILE}`);
          if (!records) continue;
          const name = `${prefix}/${STATE_MOVED_MARKER_FILE}`;
          const existing = await port.readObject(sourceBucket, name);
          await port.writeMovedMarker(sourceBucket, name, buildStateMovedMarker({
            environmentId: prefix.split('/')[2], movedTo: destinationBucket, movedAt, recordsGeneration: records.generation,
          }), existing?.generation ?? '0').catch(error => {
            throw new StateMoveFailure(`Soldeck could not leave the note that ${records.name} was moved: ${
              error instanceof Error && error.message ? error.message : 'unexpected error'}.`);
          });
          progress.movedNotes = Number(progress.movedNotes) + 1;
        }
      }
      await client.query(`UPDATE operations SET status = 'succeeded', completed_at = clock_timestamp(), result = $3, error_message = NULL,
          worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
        WHERE organization_id = $1 AND id = $2`, [...keys, progress]);
      await audit(client, organizationId, cloudTargetId, 'operations worker', 'succeeded', {
        operationId: id, correlationId: id, projectId, ...progress,
        note: 'The originals in the shared bucket were kept and not changed. A note beside each records copy there says it moved.',
      });
    });
  } catch (error) {
    const message = error instanceof StateMoveFailure || error instanceof StateLocationError
      ? error.message
      : `The state move stopped: ${error instanceof Error && error.message ? error.message : 'unexpected error'}.`;
    try {
      // A note written before a later one failed stays (the move has no delete); it names the copy's
      // generation, so it stops counting as soon as that copy is written again, and a new move replaces it.
      const notes = Number(progress.movedNotes ?? 0);
      await finish('failed', progress, `${message} The state location was not switched, and nothing in gs://${sourceBucket} was ${
        notes > 0 ? 'deleted; the only thing added there is a note that the records copy moved, which the next move replaces' : 'changed or deleted'}.`);
    } catch {
      // The lease was lost; the reconciliation sweep runs the move again from the start.
    }
  } finally {
    clearInterval(heartbeat);
  }
}
