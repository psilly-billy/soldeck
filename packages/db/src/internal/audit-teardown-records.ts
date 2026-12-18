/**
 * Cost scan and teardown records, their queues, and the checks and Activity entries that requests and
 * the worker share.
 */
import { hasActiveBucketOperationForEnvironment } from '../buckets';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from '../change-queue';
import { knownEnvironmentIds } from '../physical-ownership';
import { assertOwnershipEnvironmentAvailable } from '../ownership-reservations';
import { copiedDatabaseCheck } from '../install-identity';
import { requireOverrides, type OverridableWarning } from '../../../core/src/overrides';
import { hasActiveServiceTrafficOperation, reconcileOrphanedRollbacks } from '../deployments';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS, LONG_JOB_EXPIRE_SECONDS } from '../queue-limits';
import { CloudTargetNotFound } from '../../../core/src/index';
import { isUuid, type Environment } from '../../../core/src/applications';
import { EnvironmentLockedError, ManagedResourceNotFound } from '../../../core/src/managed-resources';
import type {
  CloudAuditItem, CloudAuditManagedResourceInput, EnvironmentTeardownRun,
} from '../../../core/src/audit-teardown';

export const CLOUD_TARGET_AUDIT_QUEUE = 'cloud-target-audit';
export const ENVIRONMENT_TEARDOWN_QUEUE = 'environment-teardown';

export interface CloudAuditJob {
  organizationId: string;
  auditId: string;
  /** Only on a job the lost-work check sent: its recoveries in a row (`LOST_WORK_RECOVERY_LIMIT`). */
  recoveries?: number;
}

export interface TeardownJob {
  organizationId: string;
  teardownId: string;
  reconcilePlanRef?: string;
  /** A lock on the records the user asked to release before the recovery runs (`TeardownRecoveryRequest.releaseLockId`). */
  releaseLockId?: string;
  /** Only on a job the lost-work check sent: its recoveries in a row (`LOST_WORK_RECOVERY_LIMIT`). */
  recoveries?: number;
  /** Times this teardown already waited because Google was too busy to answer (`TEARDOWN_GOOGLE_BUSY_RETRIES`). */
  waitedForGoogle?: number;
  /**
   * Set on the tries of a teardown that waits for Google Cloud to release its free network (with
   * `reconcilePlanRef`): until when Soldeck tries by itself (`TEARDOWN_NETWORK_WAIT_LIMIT_MS`).
   */
  networkWaitUntil?: string;
}

export interface TargetEnvironment extends Environment {
  projectId: string;
  region: string;
  disconnected: boolean;
}

export interface TeardownRow extends EnvironmentTeardownRun {
  confirmationToken: string | null;
}

export const auditColumns = `
  id,
  organization_id AS "organizationId",
  cloud_target_id AS "cloudTargetId",
  status,
  items,
  billable_count AS "billableCount",
  orphan_count AS "orphanCount",
  error_message AS "errorMessage",
  created_at::text AS "createdAt",
  completed_at::text AS "completedAt"
`;

/**
 * What the check after a teardown counted, or null when no such check ran. The column defaults to 0,
 * so a teardown that stopped before the check (a refusal, a Google rate limit, a recovery) or whose
 * check failed would otherwise read as "0 billable resources left" while everything may still run.
 * Only the check writes the count: 0 with status `destroyed`, at least 1 with status `failed`.
 */
const remainingBillableCountColumn =
  `CASE WHEN status = 'destroyed' OR remaining_billable_count > 0 THEN remaining_billable_count END`;

export const teardownColumns = `
  id,
  organization_id AS "organizationId",
  environment_id AS "environmentId",
  status,
  destroy_preview AS "destroyPreview",
  plan_ref AS "planRef",
  plan_digest AS "planDigest",
  confirmed_plan_digest AS "confirmedPlanDigest",
  recovery_reason AS "recoveryReason",
  post_audit_items AS "postAuditItems",
  ${remainingBillableCountColumn} AS "remainingBillableCount",
  error_message AS "errorMessage",
  created_at::text AS "createdAt",
  completed_at::text AS "completedAt"
`;

/**
 * Recorded on a teardown that deleting its whole Application started. The user approved it there
 * (the typed application name after the list of everything deleted), so an Environment that reviews
 * its changes does not wait again. A Protected one also needs `protected_environment`.
 */
export const APPLICATION_DELETION_APPROVAL = 'application_deletion';

export const activeStructuralStatuses = "('planning', 'awaiting_confirmation', 'applying', 'recovery_required')";
const activeTeardownStatuses = "('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')";
const activeDeploymentStatuses = "('queued', 'building', 'migrating', 'rolling_out')";

/** Note on a cost-audit item another Soldeck install manages (instead of "potential orphan"). */
export const FOREIGN_INSTALL_AUDIT_NOTE =
  'Managed by another Soldeck install: labeled managed-by=soldeck for an environment this install does not have.';

/**
 * The audit adapter calls every untracked `managed-by=soldeck` resource a potential orphan. One
 * whose `soldeck-env` this install never had (or has no `soldeck-env`) belongs to another Soldeck
 * install: say so, and don't count it as drift or orphan here.
 */
export async function relabelForeignInstallItems(
  db: Pool | PoolClient, items: CloudAuditItem[], managed: readonly Pick<CloudAuditManagedResourceInput, 'resourceType' | 'name'>[],
): Promise<CloudAuditItem[]> {
  const tracked = new Set(managed.map(resource => `${resource.resourceType}:${resource.name}`));
  const untracked = (item: CloudAuditItem) => item.ownership === 'managed' && !item.artifactKind &&
    !tracked.has(`${item.resourceType}:${item.nativeName}`);
  const candidates = items.filter(untracked);
  if (!candidates.length) return items;
  const ours = await knownEnvironmentIds(db, candidates.flatMap(item => item.environmentId ? [item.environmentId] : []));
  return items.map(item => untracked(item) && !(item.environmentId && ours.has(item.environmentId.toLowerCase()))
    ? { ...item, ownership: 'external' as const, driftOrOrphan: false, notes: FOREIGN_INSTALL_AUDIT_NOTE }
    : item);
}

/**
 * `queue`: a transaction started by a request. It answers `waiting_for_change` for that scope
 * instead of blocking on a row a running change holds (change-queue.ts). Never set by the workers.
 */
export async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>, queue?: ChangeQueueScope): Promise<T> {
  if (queue) {
    return queuedBehindChanges(pool, queue, () => transaction(pool, async client => {
      await waitBrieflyForLocks(client);
      return run(client);
    }));
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { constraint?: string }).constraint === 'environment_teardown_active_environment') {
      throw new EnvironmentLockedError('This Environment already has an active teardown Operation.');
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function findCloudTarget(
  db: Pool | PoolClient,
  organizationId: string,
  cloudTargetId: string,
  lock: '' | 'FOR UPDATE' = '',
) {
  if (!isUuid(cloudTargetId)) throw new CloudTargetNotFound('Project not found.');
  const { rows: [target] } = await db.query<{
    id: string;
    organizationId: string;
    projectId: string;
    defaultRegion: string;
  }>(
    `SELECT id, organization_id AS "organizationId", project_id AS "projectId", default_region AS "defaultRegion"
     FROM cloud_targets
     WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL ${lock}`,
    [organizationId, cloudTargetId],
  );
  if (!target) throw new CloudTargetNotFound('Project not found.');
  return target;
}

export async function findEnvironment(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string,
  lock: '' | 'FOR UPDATE OF e' | 'FOR SHARE OF e, ct' = '',
): Promise<TargetEnvironment> {
  if (!isUuid(environmentId)) throw new ManagedResourceNotFound('Environment not found.');
  const { rows: [environment] } = await db.query<TargetEnvironment>(
    `SELECT
       e.id,
       e.name,
       e.organization_id AS "organizationId",
       e.application_id AS "applicationId",
       e.cloud_target_id AS "cloudTargetId",
       e.protection_tier AS "protectionTier",
       e.review_changes AS "reviewChanges",
       ct.project_id AS "projectId",
       ct.default_region AS region,
       ct.disconnected_at IS NOT NULL AS disconnected
     FROM environments e
     JOIN cloud_targets ct
       ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE e.organization_id = $1 AND e.id = $2 ${lock}`,
    [organizationId, environmentId],
  );
  if (!environment) throw new ManagedResourceNotFound('Environment not found.');
  return environment;
}

async function assertNoDatabaseOperations(db: Pool | PoolClient, organizationId: string, environmentId: string) {
  const active = await db.query(`SELECT 1 FROM operations WHERE organization_id=$1
    AND status IN ('awaiting_confirmation','queued','running') AND left(operation_type, 3) = 'db_'
    AND (environment_id=$2 OR parameters->>'sourceEnvironmentId'=$2::text) LIMIT 1`, [organizationId, environmentId]);
  if (active.rowCount) throw new EnvironmentLockedError('Cannot tear down an Environment while a database operation is active.');
  const admin = await db.query(`SELECT 1 FROM database_admin_mutations dam
    WHERE dam.reservation_released_at IS NULL AND (
      (dam.organization_id = $1 AND dam.environment_id = $2)
      OR EXISTS (
        SELECT 1 FROM managed_resources mr
        JOIN environments e ON (e.organization_id,e.id) = (mr.organization_id,mr.environment_id)
        JOIN cloud_targets ct ON (ct.organization_id,ct.id) = (e.organization_id,e.cloud_target_id)
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'database'
          AND ct.project_id = dam.project_id AND mr.name = dam.instance_name
      )
    ) LIMIT 1`, [organizationId, environmentId]);
  if (admin.rowCount) throw new EnvironmentLockedError('Cannot tear down an Environment while a database administration mutation is active.');

}

/** The warnings the user accepted for this teardown (migration 051). */
export async function teardownConfirmedOverrides(db: Pool | PoolClient, organizationId: string, teardownId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM environment_teardowns WHERE organization_id = $1 AND id = $2`, [organizationId, teardownId]);
  return row?.confirmedOverrides ?? [];
}

/**
 * The teardown's safety checks. "Are you sure?" warnings: an environment from a copied
 * database (`copied_database`) and services added from Google Cloud, which a teardown leaves
 * running (`in_use`). With `confirmed` (a request) they are asked once, together with what the
 * teardown already recorded, and the accepted codes are returned for the caller to record. Without
 * it (the worker) a warning the teardown did not record refuses. Everything else is a lock.
 */
export async function assertEnvironmentAvailableForTeardown(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string,
  ignoreTeardownId: string | undefined,
  confirmed?: ReadonlySet<string>,
): Promise<string[]> {
  await assertOwnershipEnvironmentAvailable(db, organizationId, environmentId, null);
  const recorded = ignoreTeardownId ? await teardownConfirmedOverrides(db, organizationId, ignoreTeardownId) : [];
  const copied = await copiedDatabaseCheck(db, organizationId, [environmentId]);
  const { rows: adopted } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NOT NULL AND released_at IS NULL ORDER BY name`,
  [organizationId, environmentId]);
  const adoptedWarning: OverridableWarning | null = adopted.length ? {
    code: 'in_use',
    message: `${adopted.map(row => row.name).join(', ')} ${adopted.length === 1 ? 'was' : 'were'} added to this Environment from Google Cloud. `
      + 'Tearing it down leaves ' + (adopted.length === 1 ? 'it' : 'them') + ' running, still in this Environment until released.',
  } : null;
  let accepted: string[] = [];
  if (confirmed) {
    accepted = requireOverrides(new Set([...confirmed, ...recorded]), [copied.warning, adoptedWarning]).map(warning => warning.code);
    if (copied.warning) await copied.allow();
  } else {
    if (copied.conflict && !recorded.includes('copied_database')) throw new EnvironmentLockedError(copied.conflict.reason);
    if (adoptedWarning && !recorded.includes('in_use')) throw new EnvironmentLockedError('Release adopted services first.');
  }
  if (await hasActiveServiceTrafficOperation(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a Service traffic Operation is active.');
  }
  await assertNoDatabaseOperations(db, organizationId, environmentId);
  if (await hasActiveBucketOperationForEnvironment(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a bucket deletion is active in the project.');
  }
  const activeStructural = await db.query(
    `SELECT 1 FROM structural_changes
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeStructuralStatuses}`,
    [organizationId, environmentId],
  );
  if (activeStructural.rowCount) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a structural change is active or awaiting recovery.');
  }

  await reconcileOrphanedRollbacks(db, organizationId, environmentId);
  const activeDeployments = await db.query(
    `SELECT 1 FROM deployments
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeDeploymentStatuses}
     LIMIT 1`,
    [organizationId, environmentId],
  );
  if (activeDeployments.rowCount) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a deployment is active.');
  }

  const activeTeardown = await db.query(
    `SELECT 1 FROM environment_teardowns
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeTeardownStatuses}
       AND ($3::uuid IS NULL OR id <> $3::uuid)`,
    [organizationId, environmentId, ignoreTeardownId ?? null],
  );
  if (activeTeardown.rowCount) {
    throw new EnvironmentLockedError('This Environment already has an active teardown Operation.');
  }
  return accepted;
}

/** Adds warnings accepted while confirming or recovering a teardown to the ones it recorded. */
export async function recordTeardownOverrides(client: PoolClient, organizationId: string, teardownId: string, accepted: readonly string[]) {
  if (!accepted.length) return;
  await client.query(`UPDATE environment_teardowns SET confirmed_overrides = ARRAY(
      SELECT DISTINCT unnest(confirmed_overrides || $3::text[]) ORDER BY 1)
    WHERE organization_id = $1 AND id = $2`, [organizationId, teardownId, accepted]);
}

export async function appendCloudAuditLog(
  client: PoolClient,
  organizationId: string,
  cloudTargetId: string,
  actor: string,
  action: 'cloud_audit_requested' | 'cloud_audit_completed',
  outcome: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [organizationId, cloudTargetId, actor, action, outcome, details],
  );
}

export async function appendTeardownAuditLog(
  client: PoolClient,
  environment: TargetEnvironment,
  actor: string,
  action:
    | 'environment_teardown_requested'
    | 'environment_teardown_confirmed'
    | 'environment_teardown_planned'
    | 'environment_teardown_discarded'
    | 'environment_teardown_preview_outdated'
    | 'environment_teardown_recovery_requested'
    | 'environment_teardown_recovery_required'
    | 'environment_teardown_finishing'
    | 'environment_teardown_completed'
    | 'environment_teardown_failed',
  outcome: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      environment.organizationId,
      environment.applicationId,
      environment.id,
      environment.cloudTargetId,
      actor,
      action,
      outcome,
      details,
    ],
  );
}

/**
 * A cost scan only reads Google Cloud (each read gives up after 45 seconds), so 30 minutes is far
 * more than one needs. A teardown job runs several OpenTofu commands of up to 90 minutes each plus
 * Cloud SQL deletions, so it gets the long limit, longer than its own `TEARDOWN_TIME_LIMIT_MS`; the
 * heartbeat, not the limit, notices a worker that stopped (queue-limits.ts).
 */
export const CLOUD_TARGET_AUDIT_QUEUE_OPTIONS = { expireInSeconds: 1800, retryDelay: 300 } as const;
export const ENVIRONMENT_TEARDOWN_QUEUE_OPTIONS = {
  expireInSeconds: LONG_JOB_EXPIRE_SECONDS, heartbeatSeconds: JOB_HEARTBEAT_SECONDS, retryDelay: 300,
} as const;

/**
 * How long one teardown job may run before Soldeck stops it. A real teardown needs far less: each
 * OpenTofu command already stops after 90 minutes, a Cloud SQL deletion with its final backup
 * usually takes minutes to half an hour (Soldeck waits up to 45), and one job runs about ten
 * commands. Twelve hours is room for eight commands that each run to their own limit. The queue's
 * limit (`LONG_JOB_EXPIRE_SECONDS`, a day) is longer, so this stop, with its plain reason, always
 * comes first (docs/adr/0004, queue-limits.ts).
 */
export const TEARDOWN_TIME_LIMIT_MS = 12 * 60 * 60_000;

/** The reason a teardown stopped at `TEARDOWN_TIME_LIMIT_MS` shows (the user then chooses what to do). */
export function teardownTimeLimitReason(limitMs = TEARDOWN_TIME_LIMIT_MS): string {
  const minutes = Math.max(1, Math.round(limitMs / 60_000));
  const span = minutes >= 120 ? `${Number((minutes / 60).toFixed(1))} hours` : minutes === 1 ? '1 minute' : `${minutes} minutes`;
  return `Soldeck stopped this teardown because it was still running after ${span}. Part of the environment may ` +
    'already be deleted. Check whether the teardown finished in Google Cloud, or prepare it again.';
}

export async function ensureAuditTeardownQueues(boss: PgBoss): Promise<void> {
  await ensureQueueOptions(boss, CLOUD_TARGET_AUDIT_QUEUE, CLOUD_TARGET_AUDIT_QUEUE_OPTIONS);
  await ensureQueueOptions(boss, ENVIRONMENT_TEARDOWN_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE_OPTIONS);
}

export async function enqueueTeardown(client: PoolClient, boss: PgBoss, payload: TeardownJob) {
  const jobId = await boss.send(ENVIRONMENT_TEARDOWN_QUEUE, payload, {
    retryDelay: 300,
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!jobId) throw new Error('Environment teardown Operation could not be queued.');
}
