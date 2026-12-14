import { foreignInstallSql, hasPhysicalOwner, isForeignInstallExternal, physicalOwnerSql } from './physical-ownership';
import { hiddenTargetsOf, isHiddenFrom, refuseHidden } from './project-reach';
import { installConflictFromDatabaseError } from '../../core/src/install-identity';
import { FOREIGN_INSTALL_REFUSAL, externalServiceChangeWarning } from '../../core/src/external-resources';
import { requireOverrides } from '../../core/src/overrides';
import { DATABASE_MACHINES, describeCloneCost, type ScannedCostInput } from '../../core/src/cost-estimate';
import { defaultDiskGrowthLimitGb } from '../../core/src/managed-extras';
import {
  assertEnvironmentsNotInConflict, copiedDatabaseCheck, installConflictAs, unconfirmedInstallConflict,
} from './install-identity';
import { JobError } from '../../core/src/jobs';
import { isBucketOperation, runBucketOperation } from './bucket-operations';
import type { BucketsPort } from '../../core/src/buckets';
import type {
  ExternalResourceDeleteAccepted, ExternalResourceDeletePreview, GoogleResourceDeletionPort,
} from '../../core/src/external-resources';
import {
  externalResourceDeletion, isExternalResourceDeleteOperation, runExternalResourceDeleteOperation,
} from './external-resource-deletion';
import type { StateStoragePort } from '../../core/src/state-location';
import { activeStateMoveSql, isStateMoveOperation, runStateMoveOperation, stateLocations } from './state-location';
import { activeOwnershipStatuses } from './ownership-reservations';
import { candidateHealthTag } from '../../core/src/candidate-health';
import { AuthorizationError, type ActorContext } from '../../core/src/actor';
import { parseStartedBy, startedByDetails, startedByOperator } from '../../core/src/started-by';
import { parseDatabasePointInTime } from '../../core/src/database-recovery';
import { isExternalReplicaName, databaseNameMatchesSql } from './database-targets';
import { cleanupTransferGrants } from './operation-transfer-grants';
import { runBackgroundSweep } from './background-work';
import { reconcileOrphanedRollbacks } from './deployments';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { isUuid, type Environment } from '../../core/src/applications';
import {
  buildDatabaseClonePreview,
  buildDatabaseRestorePreview,
  parseCloneStorageGrowthLimit,
  CloudRunOperationNotFoundError,
  CloudSqlSubmissionRejectedError,
  CloudSqlTerminalOperationError,
  InvalidOperationError,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  isDatabaseOperation,
  parseDatabaseInstanceName,
  parseDatabaseTransferParameters,
  requiresDatabaseConfirmation,
  OperationConfirmationError,
  OperationNotFound,
  parseOperationFilters,
  parseOperationOwnership,
  parseRevisionName,
  parseSecretRotationValue,
  parseExpectedTrafficSnapshot,
  parseServiceTrafficTargets,
  mergePreservedTrafficTags,
  settledServiceTrafficMatches,
  desiredTrafficConfigurationsMatch,
  effectiveTrafficMatches,
  pinnedTrafficMapsMatch,
  type CloudRunOperationHandle,
  type DurableServiceTrafficExecutionContext,
  type LiveServiceTrafficSnapshot,
  type ServiceTrafficControlState,
  type ServiceTrafficExecutionInput,
  type ServiceTrafficTarget,
  type DatabaseBackupRecord,
  type DatabaseOperationType,
  type CloudSqlBackupSummary,
  type Day2OperationsPort,
  type LiveDatabaseBackup,
  buildDatabaseBackupDeletePreview,
  isDeletableBackupType,
  type LiveDatabaseBackupSelector,
  type OperationOwnership,
  type OperationRecord,
  type OperationType,
} from '../../core/src/operations';

import {
  createDurableDatabaseExecutionContext,
  lockOperationLease,
  OperationLeaseLostError,
  operationSubmissionUnknownMessage,
  validCloudSqlHandle,
} from './operation-provider-steps';

const OPERATIONS_RECONCILIATION_QUEUE = 'day2-operation-reconciliation';

export const DAY2_OPERATION_QUEUE = 'day2-operation';

interface Day2OperationJobPayload {
  organizationId: string;
  operationId: string;
  reconcileDelaySeconds?: number;
}

interface OperationRow {
  id: string;
  organizationId: string;
  operationType: OperationType;
  ownership: OperationOwnership;
  resourceId: string;
  resourceName: string;
  cloudTargetId: string;
  applicationId: string | null;
  environmentId: string | null;
  targetEnvironmentName: string | null;
  status: OperationRecord['status'];
  previewSummary: string | null;
  parameters: Record<string, unknown> | null;
  logs: string[] | null;
  exitCode: number | null;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  transferIamCleanup?: OperationRecord['transferIamCleanup'];
  reconciliation: OperationRecord['reconciliation'];
  confirmationToken?: string | null;
  confirmedAt: Date | string | null;
  createdAt: Date | string;
  completedAt: Date | string | null;
  startedBy?: unknown;
}

interface BackupRow {
  id: string;
  organizationId: string;
  ownership: OperationOwnership;
  databaseId: string;
  databaseName: string;
  sourceProjectId: string | null;
  cloudTargetId: string;
  environmentId: string | null;
  operationId: string | null;
  externalBackupId: string;
  status: DatabaseBackupRecord['status'];
  sizeBytes: string | number | null;
  createdAt: Date | string;
  completedAt: Date | string | null;
}

interface ResolvedResource {
  id: string;
  ownership: OperationOwnership;
  resourceType: 'service' | 'job' | 'database' | 'secret' | 'bucket';
  name: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  disconnected: boolean;
  applicationId: string | null;
  environmentId: string | null;
  environmentName: string | null;
  protectionTier: Environment['protectionTier'] | null;
}

interface TargetEnvironmentRow extends Environment {
  projectId: string;
  region: string;
  disconnected: boolean;
}

/**
 * Who started an Operation. Rows written before it was stored, or by code that only records the
 * requesting operator, read as that operator; anything else is unknown.
 */
const OPERATION_STARTED_BY_SQL = `CASE
  WHEN started_by_kind IS NOT NULL THEN jsonb_build_object('kind', started_by_kind) || COALESCE(started_by_details, '{}'::jsonb)
  WHEN requested_by IS NOT NULL THEN jsonb_build_object('kind', 'operator', 'name', requested_by)
  WHEN jsonb_typeof(parameters->'authorization'->'actor') = 'string'
    THEN jsonb_build_object('kind', 'operator', 'name', parameters->'authorization'->>'actor')
END`;

const OPERATION_COLUMNS = `
  id,
  organization_id AS "organizationId",
  operation_type AS "operationType",
  ownership,
  resource_id AS "resourceId",
  resource_name AS "resourceName",
  cloud_target_id AS "cloudTargetId",
  application_id AS "applicationId",
  environment_id AS "environmentId",
  target_environment_name AS "targetEnvironmentName",
  status,
  preview_summary AS "previewSummary",
  parameters,
  reconciliation,
  logs,
  exit_code AS "exitCode",
  result,
  error_message AS "errorMessage",
  confirmed_at AS "confirmedAt",
  created_at AS "createdAt",
  completed_at AS "completedAt",
  ${OPERATION_STARTED_BY_SQL} AS "startedBy"
`;

const TRANSFER_CLEANUP_COLUMN = `CASE WHEN operation_type IN ('db_import','db_export') THEN (
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'status', CASE WHEN count(*)=0 THEN 'not_required'
      WHEN bool_or(g.last_error_code IS NOT NULL) THEN 'failed'
      WHEN count(*) FILTER (WHERE g.state <> 'cleaned') > 0 THEN 'pending' ELSE 'complete' END,
    'pendingGrantCount', count(*) FILTER (WHERE g.state <> 'cleaned'),
    'warning', CASE WHEN bool_or(g.last_error_code IS NOT NULL) THEN 'Temporary bucket IAM cleanup will retry.' END
  )) || jsonb_build_object('nextAttemptAt', min(g.next_attempt_at))
  FROM operation_transfer_grants g
  WHERE (g.organization_id,g.operation_id)=(operations.organization_id,operations.id) AND g.added_by_soldeck
) END AS "transferIamCleanup"`;

const BACKUP_COLUMNS = `
  id,
  organization_id AS "organizationId",
  ownership,
  database_id AS "databaseId",
  database_name AS "databaseName",
  source_project_id AS "sourceProjectId",
  cloud_target_id AS "cloudTargetId",
  environment_id AS "environmentId",
  operation_id AS "operationId",
  external_backup_id AS "externalBackupId",
  status,
  size_bytes AS "sizeBytes",
  created_at AS "createdAt",
  completed_at AS "completedAt"
`;

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toOperationRecord(row: OperationRow): OperationRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    operationType: row.operationType,
    ownership: row.ownership,
    resourceId: row.resourceId,
    resourceName: row.resourceName,
    cloudTargetId: row.cloudTargetId,
    applicationId: row.applicationId,
    environmentId: row.environmentId,
    targetEnvironmentName: row.targetEnvironmentName,
    status: row.status,
    previewSummary: row.previewSummary,
    parameters: row.parameters ?? {},
    reconciliation: row.reconciliation ?? null,
    ...((row.operationType === 'db_import' || row.operationType === 'db_export') && {
      transferIamCleanup: row.transferIamCleanup ?? { status: 'not_required', pendingGrantCount: 0, nextAttemptAt: null },
    }),
    logs: row.logs ?? [],
    exitCode: row.exitCode,
    result: row.result ?? null,
    errorMessage: row.errorMessage,
    confirmedAt: row.confirmedAt ? toIsoString(row.confirmedAt) : null,
    createdAt: toIsoString(row.createdAt),
    completedAt: row.completedAt ? toIsoString(row.completedAt) : null,
    startedBy: parseStartedBy(row.startedBy),
  };
}

function toBackupRecord(row: BackupRow): DatabaseBackupRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    ownership: row.ownership,
    databaseId: row.databaseId,
    databaseName: row.databaseName,
    sourceProjectId: row.sourceProjectId,
    cloudTargetId: row.cloudTargetId,
    environmentId: row.environmentId,
    operationId: row.operationId,
    externalBackupId: row.externalBackupId,
    status: row.status,
    sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
    createdAt: toIsoString(row.createdAt),
    completedAt: row.completedAt ? toIsoString(row.completedAt) : null,
  };
}

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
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

type OperationAuditAction =
  | 'external_service_writes_updated'
  | 'service_auto_promotion_resumed'
  | 'operation_requested'
  | 'operation_confirmed'
  | 'operation_cancelled'
  | 'operation_reconciliation_resumed'
  | 'operation_completed'
  | 'operation_failed';

async function appendOperationAudit(
  client: PoolClient,
  context: {
    organizationId: string;
    cloudTargetId: string;
    applicationId: string | null;
    environmentId: string | null;
  },
  actor: string,
  action: OperationAuditAction,
  outcome: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log
       (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      context.organizationId,
      context.applicationId,
      context.environmentId,
      context.cloudTargetId,
      actor,
      action,
      outcome,
      details,
    ],
  );
}

/**
 * The resolvers below take `scope`: the Organization id (the worker, which acts for no account) or
 * the signed-in actor. For an actor, a row of a project the account cannot reach ends exactly like
 * an id that names nothing (docs/adr/0006).
 */
type ResolverScope = string | ActorContext;
const organizationOf = (scope: ResolverScope) => (typeof scope === 'string' ? scope : scope.organizationId);

async function resolveResource(
  db: Pool | PoolClient,
  scope: ResolverScope,
  ownership: OperationOwnership,
  resourceId: string,
  expectedType: ResolvedResource['resourceType'],
  lock = false,
  /** Reads only: also resolve a resource another Soldeck install manages. Every change refuses one. */
  allowForeignInstall = false,
): Promise<ResolvedResource> {
  const organizationId = organizationOf(scope);
  if (!isUuid(resourceId)) {
    throw new OperationNotFound(`Target ${expectedType} not found.`);
  }
  await refuseHidden(db, scope, resourceId,
    () => new OperationNotFound(`${ownership === 'managed' ? 'Managed' : 'External'} ${expectedType} not found.`));

  if (ownership === 'managed') {
    const { rows: [row] } = await db.query<{
      id: string;
      resourceType: ResolvedResource['resourceType'];
      name: string;
      cloudTargetId: string;
      projectId: string;
      region: string;
      disconnected: boolean;
      applicationId: string;
      environmentId: string;
      environmentName: string;
      protectionTier: Environment['protectionTier'];
    }>(
      `SELECT
         mr.id,
         mr.resource_type AS "resourceType",
         mr.name,
         e.cloud_target_id AS "cloudTargetId",
         ct.project_id AS "projectId",
         ct.default_region AS region,
         ct.disconnected_at IS NOT NULL AS disconnected,
         e.application_id AS "applicationId",
         e.id AS "environmentId",
         e.name AS "environmentName",
         e.protection_tier AS "protectionTier"
       FROM managed_resources mr
       JOIN environments e
         ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
       JOIN cloud_targets ct
         ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
       WHERE mr.organization_id = $1
         AND mr.id = $2
         AND mr.released_at IS NULL
         AND mr.resource_type = $3
         AND NOT (mr.applied_spec IS NULL AND ($3 = 'database' OR mr.status = 'healthy'))
       ${lock ? 'FOR SHARE OF mr, e, ct' : ''}`,
      [organizationId, resourceId, expectedType],
    );
    if (!row) {
      throw new OperationNotFound(`Managed ${expectedType} not found.`);
    }
    return { ...row, ownership: 'managed' };
  }

  const { rows: [row] } = await db.query<{
    id: string;
    resourceType: ResolvedResource['resourceType'];
    name: string;
    cloudTargetId: string;
    projectId: string;
    region: string;
    disconnected: boolean;
    foreignInstall: boolean;
  }>(
    `SELECT
       er.id,
       er.resource_type AS "resourceType",
       er.native_name AS name,
       er.cloud_target_id AS "cloudTargetId",
       ct.project_id AS "projectId",
       er.region,
       ${foreignInstallSql('er')} AS "foreignInstall",
       ct.disconnected_at IS NOT NULL AS disconnected
     FROM external_resources er
     JOIN cloud_targets ct
       ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
     WHERE er.organization_id = $1
       AND er.id = $2
       AND er.resource_type = $3
       AND ($3 <> 'service' OR NOT EXISTS (
         SELECT 1 FROM managed_resources mr WHERE mr.released_at IS NULL AND mr.adoption IS NOT NULL
           AND mr.adoption #>> '{identity,projectId}' = ct.project_id
           AND mr.adoption #>> '{identity,region}' = er.region
           AND mr.adoption #>> '{identity,nativeName}' = er.native_name
       ))
       AND ($3 <> 'database' OR (
         -- A database another Soldeck install manages is found here and refused below.
         NOT EXISTS (
           ${physicalOwnerSql("'database'", 'ARRAY[er.native_name]', 'ct.project_id', 'er.region')}
         )
       ))
     ${lock ? 'FOR SHARE OF er, ct' : ''}`,
    [organizationId, resourceId, expectedType],
  );
  if (!row) {
    throw new OperationNotFound(`External ${expectedType} not found.`);
  }
  const { foreignInstall, ...resource } = row;
  // The one place every external service, database and secret operation resolves its target,
  // at request time and again in the worker: another install's resource is never changed.
  if (foreignInstall && !allowForeignInstall) throw new InvalidOperationError(FOREIGN_INSTALL_REFUSAL);
  return {
    ...resource,
    ownership: 'external',
    applicationId: null,
    environmentId: null,
    environmentName: null,
    protectionTier: null,
  };
}

async function resolveTargetEnvironment(
  db: Pool | PoolClient,
  scope: ResolverScope,
  environmentId: string,
  lock: '' | 'FOR SHARE OF e, ct' | 'FOR UPDATE OF e' = '',
): Promise<TargetEnvironmentRow> {
  const organizationId = organizationOf(scope);
  if (!isUuid(environmentId)) {
    throw new OperationNotFound('Target Environment not found.');
  }
  await refuseHidden(db, scope, environmentId, () => new OperationNotFound('Target Environment not found.'));
  const { rows: [env] } = await db.query<TargetEnvironmentRow>(
    `SELECT
       e.id,
       e.organization_id AS "organizationId",
       e.application_id AS "applicationId",
       e.cloud_target_id AS "cloudTargetId",
       e.name,
       e.protection_tier AS "protectionTier",
       ct.project_id AS "projectId",
       ct.default_region AS region,
       ct.disconnected_at IS NOT NULL AS disconnected
     FROM environments e
     JOIN cloud_targets ct
       ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE e.organization_id = $1 AND e.id = $2 ${lock}`,
    [organizationId, environmentId],
  );
  if (!env) {
    throw new OperationNotFound('Target Environment not found.');
  }
  return env;
}

async function enqueueOperation(
  client: PoolClient,
  boss: PgBoss,
  organizationId: string,
  operationId: string,
  startAfter?: Date,
  reconcileDelaySeconds?: number,
): Promise<void> {
  const payload: Day2OperationJobPayload = { organizationId, operationId, reconcileDelaySeconds };
  const jobId = await boss.send(DAY2_OPERATION_QUEUE, payload, {
    ...(startAfter ? { startAfter } : {}),
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!jobId) {
    throw new Error('Day-2 Operation could not be queued.');
  }
}

/** Reads a project's state location and admits the "Move state to this project" operation. */
export function getStateLocations(pool: Pool, boss: PgBoss, actor: ActorContext) {
  return stateLocations(pool, boss, actor, async (client, queue, organizationId, operationId, startAfter) => {
    await ensureOperationsQueue(queue);
    await enqueueOperation(client, queue, organizationId, operationId, startAfter);
  });
}

/**
 * Deleting a resource Soldeck did not create (any kind discovery lists): `preview` is what the
 * dialog shows before asking, `request` admits the tracked deletion.
 */
export function getExternalResourceDeletion(pool: Pool, boss: PgBoss, actor: ActorContext, bucketsPort: BucketsPort) {
  const deletion = externalResourceDeletion(pool, boss, actor, bucketsPort, enqueueOperation);
  return {
    preview: (resourceId: string): Promise<ExternalResourceDeletePreview> => deletion.preview(resourceId),
    async request(resourceId: string, input: unknown): Promise<ExternalResourceDeleteAccepted> {
      await ensureOperationsQueue(boss);
      const id = await deletion.request(resourceId, input);
      return { operation: await day2Operations(pool, boss, actor).getOperation(id) };
    },
  };
}

type DatabaseLockTarget = Pick<ResolvedResource, 'environmentId' | 'projectId' | 'name'>;

function activeDatabaseConflict(): OperationConfirmationError {
  return new OperationConfirmationError(
    'This Database or Environment already has an active operation. Wait for it to finish.',
    'invalid_state',
  );
}

async function lockDatabaseTargets(client: PoolClient, organizationId: string, targets: DatabaseLockTarget[]) {
  const environmentIds = targets.flatMap(target => target.environmentId ? [target.environmentId] : []);
  await client.query(
    'SELECT id FROM environments WHERE organization_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
    [organizationId, [...new Set(environmentIds)]],
  );
  const keys = new Set(targets.map(target => `database-admin/${target.projectId}/${target.name}`));
  for (const key of [...keys].sort()) {
    const { rows: [lock] } = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
    );
    if (!lock.acquired) throw activeDatabaseConflict();
  }
}

/**
 * Who checks the copied-database warning of an operation:
 * - a request (`confirmed`: the codes it accepted; `operationId` when it confirms an existing
 *   operation): asks first with HTTP 409 `confirmation_required` unless `copied_database` was
 *   accepted now or when the operation was requested;
 * - the worker (`operationId` only): refuses unless the operation recorded the accepted warning.
 */
type CopiedDatabaseGate = { confirmed: ReadonlySet<string>; operationId?: string } | { operationId: string; confirmed?: undefined };

async function operationConfirmedOverrides(db: Pool | PoolClient, organizationId: string, operationId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM operations WHERE organization_id = $1 AND id = $2`, [organizationId, operationId]);
  return row?.confirmedOverrides ?? [];
}

async function gateCopiedDatabase(
  client: PoolClient, organizationId: string, environmentIds: readonly (string | null | undefined)[], gate: CopiedDatabaseGate,
) {
  const recorded = gate.operationId ? await operationConfirmedOverrides(client, organizationId, gate.operationId) : [];
  if (!gate.confirmed) {
    for (const environmentId of new Set(environmentIds)) {
      const conflict = environmentId ? await unconfirmedInstallConflict(client, organizationId, environmentId, recorded) : null;
      if (conflict) throw installConflictAs(conflict, new InvalidOperationError(conflict.reason));
    }
    return;
  }
  const accepted = await assertEnvironmentsNotInConflict(client, organizationId, environmentIds, new Set([...gate.confirmed, ...recorded]));
  if (gate.operationId && accepted.length && !recorded.includes('copied_database')) {
    // Confirmed on an operation requested before the conflict appeared: the worker honours it from now on.
    await client.query(`UPDATE operations SET confirmed_overrides = array_append(confirmed_overrides, 'copied_database')
      WHERE organization_id = $1 AND id = $2`, [organizationId, gate.operationId]);
  }
}

async function checkDatabaseAvailable(
  client: PoolClient, organizationId: string, database: DatabaseLockTarget, gate: CopiedDatabaseGate,
) {
  const operationId = gate.operationId;
  // Request time, confirmation and again in the worker: no database operation on (or into) an
  // environment from a copy of another install's database, unless the user accepted the warning.
  await gateCopiedDatabase(client, organizationId, [database.environmentId], gate);
  if (database.environmentId) {
    await reconcileOrphanedRollbacks(client, organizationId, database.environmentId);
  }
  const { rowCount } = await client.query(`SELECT 1 FROM operations
    WHERE organization_id=$1 AND status IN ('awaiting_confirmation','queued','running')
      AND left(operation_type, 3) = 'db_' AND ($5::uuid IS NULL OR id <> $5)
      AND ((resource_name=$2 AND parameters->>'projectId'=$3)
        OR (COALESCE(parameters->>'sourceNativeName', parameters->>'sourceDatabaseName')=$2 AND parameters->>'sourceProjectId'=$3)
        OR (parameters->>'targetInstanceName'=$2 AND parameters->>'targetProjectId'=$3)
        OR environment_id=$4 OR parameters->>'sourceEnvironmentId'=$4::text)
    UNION ALL SELECT 1 FROM structural_changes
      WHERE organization_id=$1 AND environment_id=$4 AND status IN ('planning','awaiting_confirmation','applying','recovery_required')
    UNION ALL SELECT 1 FROM environment_teardowns WHERE organization_id=$1 AND environment_id=$4
      AND status IN ('planning','awaiting_confirmation','destroying','auditing','recovery_required')
    UNION ALL SELECT 1 FROM deployments WHERE organization_id=$1 AND environment_id=$4
      AND status IN ('queued','building','migrating','rolling_out')
    UNION ALL SELECT 1 FROM database_admin_mutations WHERE reservation_released_at IS NULL
      AND ((project_id=$3 AND instance_name=$2) OR (organization_id=$1 AND environment_id=$4))
    UNION ALL ${activeStateMoveSql('$1', '= $4::uuid')} LIMIT 1`,
  [organizationId, database.name, database.projectId, database.environmentId, operationId ?? null]);
  if (rowCount) throw activeDatabaseConflict();
}

async function assertDatabaseAvailable(
  client: PoolClient, organizationId: string, database: ResolvedResource, confirmed: ReadonlySet<string>,
) {
  await lockDatabaseTargets(client, organizationId, [database]);
  await checkDatabaseAvailable(client, organizationId, database, { confirmed });
}

async function assertReplicaIsExternal(db: Pool | PoolClient, database: ResolvedResource) {
  if (database.ownership !== 'external' || !await isExternalReplicaName(db, database.projectId, database.name)) {
    throw new InvalidOperationError('Soldeck Managed Databases cannot be promoted.');
  }
}

async function resolvePromotionEnvironment(
  db: Pool | PoolClient, organizationId: string, database: ResolvedResource, masterInstanceName: string,
): Promise<ResolvedResource> {
  const masterName = masterInstanceName.startsWith(database.projectId + ':')
    ? masterInstanceName.slice(database.projectId.length + 1) : masterInstanceName;
  const { rows: [environment] } = await db.query<Pick<ResolvedResource,
    'environmentId' | 'environmentName' | 'applicationId' | 'protectionTier'>>(`
    SELECT e.id AS "environmentId", e.name AS "environmentName",
      e.application_id AS "applicationId", e.protection_tier AS "protectionTier"
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id,e.id)=(mr.organization_id,mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
    WHERE mr.organization_id=$1 AND ct.project_id=$2 AND mr.resource_type='database'
      AND mr.name=$3 AND mr.applied_spec IS NOT NULL AND mr.status <> 'destroyed'
    ORDER BY (e.protection_tier = 'protected') DESC, e.id LIMIT 1`,
    [organizationId, database.projectId, masterName]);
  return { ...database, ...environment };
}

async function readCloneTargets(
  client: PoolClient, scope: ResolverScope, sourceOwnership: OperationOwnership,
  sourceId: string, targetEnvironmentId: string, targetInstanceName: string,
) {
  const source = await resolveResource(client, scope, sourceOwnership, sourceId, 'database');
  const target = await resolveTargetEnvironment(client, scope, targetEnvironmentId);
  return { source, target, destination: { environmentId: target.id, projectId: target.projectId, name: targetInstanceName } };
}

/**
 * The clone's source as the cost scan reads a Cloud SQL instance (tier, availability, disk): a managed
 * database from its applied settings, an existing one from what the last scan of its project recorded.
 */
async function cloneSourceForCost(
  client: PoolClient, organizationId: string, ownership: OperationOwnership, source: { id: string; region: string },
): Promise<ScannedCostInput> {
  if (ownership === 'managed') {
    const { rows: [row] } = await client.query<{ spec: Record<string, unknown> | null }>(
      `SELECT COALESCE(applied_spec, spec) AS spec FROM managed_resources WHERE organization_id = $1 AND id = $2`,
      [organizationId, source.id],
    );
    const spec = row?.spec ?? {};
    const preset = typeof spec.tierPreset === 'string' && spec.tierPreset in DATABASE_MACHINES
      ? DATABASE_MACHINES[spec.tierPreset as keyof typeof DATABASE_MACHINES] : DATABASE_MACHINES.micro;
    return {
      resourceType: 'database', region: source.region,
      metadata: { tier: preset.machineType, availabilityType: spec.availabilityType, diskSizeGb: spec.storageGb },
    };
  }
  const { rows: [row] } = await client.query<{ metadata: Record<string, unknown> | null }>(
    `SELECT metadata FROM external_resources WHERE organization_id = $1 AND id = $2`, [organizationId, source.id],
  );
  const metadata = row?.metadata ?? {};
  return {
    resourceType: 'database', region: source.region,
    metadata: { tier: metadata.tier, availabilityType: metadata.availabilityType, diskSizeGb: metadata.diskSizeGb },
  };
}

async function validateCloneTargets(
  client: PoolClient, organizationId: string, targets: Awaited<ReturnType<typeof readCloneTargets>>,
  gate: CopiedDatabaseGate,
) {
  const { source, target, destination } = targets;
  if (source.disconnected || target.disconnected) {
    throw new InvalidOperationError('Connect both projects before cloning a Database.');
  }
  if (source.region !== target.region) throw new InvalidOperationError('A Database clone must remain in the source region.');
  if (source.projectId === target.projectId && source.name === destination.name) {
    throw new InvalidOperationError('Cannot clone a Database onto itself.');
  }
  await checkDatabaseAvailable(client, organizationId, source, gate);
  await checkDatabaseAvailable(client, organizationId, destination, gate);
  const tracked = await client.query(
    `SELECT 1 FROM managed_resources mr
     JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE ct.project_id = $2
       AND mr.resource_type = 'database' AND mr.status <> 'destroyed'
       AND ${databaseNameMatchesSql('ARRAY[$3::text]')}
     UNION ALL SELECT 1 FROM external_resources er
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
     WHERE er.organization_id = $1 AND ct.project_id = $2
       AND er.resource_type = 'database' AND er.native_name = $3 LIMIT 1`,
    [organizationId, destination.projectId, destination.name],
  );
  if (tracked.rowCount) throw new InvalidOperationError('Choose a different name for the new Cloud SQL instance.');
}

function assertSameCloneTargets(
  targets: Awaited<ReturnType<typeof readCloneTargets>>, params: Record<string, unknown>,
) {
  if (targets.source.projectId !== params.sourceProjectId || targets.source.name !== params.sourceDatabaseName ||
      targets.source.environmentId !== (params.sourceEnvironmentId ?? null) ||
      targets.target.projectId !== params.targetProjectId || targets.source.region !== params.sourceRegion ||
      targets.target.region !== params.targetRegion) {
    throw new InvalidOperationError('The source Database or target project changed before cloning.');
  }
}

/** `actor`: whoever confirms the clone (none for the worker); a source or target it cannot reach is not found. */
function readOperationCloneTargets(client: PoolClient, op: Pick<OperationRecord, 'organizationId' | 'environmentId' | 'parameters' | 'resourceName'>,
  actor?: ActorContext) {
  return readCloneTargets(client, actor ?? op.organizationId, parseOperationOwnership(op.parameters.sourceOwnership),
    String(op.parameters.sourceDatabaseId ?? ''), op.environmentId ?? '',
    parseDatabaseInstanceName(op.parameters.targetInstanceName ?? op.resourceName));
}

export async function ensureOperationsQueue(boss: PgBoss): Promise<void> {
  await boss.createQueue(DAY2_OPERATION_QUEUE, { expireInSeconds: 3600 });
}

const MISSING_BACKUP_PROVENANCE = 'The recorded backup has no source provenance. Refresh the source database backup list and select the live backup.';

/**
 * A recorded backup by id, or null. For an actor, a backup of a project the account cannot reach is
 * null as well, so the caller answers it exactly like an id that names nothing and asks Google nothing about it.
 */
async function findRecordedBackup(db: Pool | PoolClient, scope: ResolverScope, backupId: string) {
  if (!isUuid(backupId)) return null;
  if (await isHiddenFrom(db, scope, backupId)) return null;
  const { rows: [backup] } = await db.query<BackupRow>(
    `SELECT ${BACKUP_COLUMNS} FROM database_backups WHERE organization_id = $1 AND id = $2`,
    [organizationOf(scope), backupId],
  );
  return backup ?? null;
}

async function recordLiveBackup(
  client: PoolClient,
  organizationId: string,
  source: ResolvedResource,
  backup: LiveDatabaseBackup,
): Promise<BackupRow> {
  const { rows: [existing] } = await client.query<BackupRow>(
    `SELECT ${BACKUP_COLUMNS}
     FROM database_backups
     WHERE organization_id = $1 AND source_project_id = $2 AND database_name = $3 AND external_backup_id = $4
     ORDER BY (status = 'succeeded') DESC, created_at DESC, id DESC
     LIMIT 1 FOR UPDATE`,
    [organizationId, source.projectId, source.name, backup.externalBackupId],
  );
  if (existing) {
    if (existing.status === 'succeeded') return existing;
    const { rows: [verified] } = await client.query<BackupRow>(
      `UPDATE database_backups SET status = 'succeeded', completed_at = COALESCE($3, clock_timestamp())
       WHERE organization_id = $1 AND id = $2 RETURNING ${BACKUP_COLUMNS}`,
      [organizationId, existing.id, backup.endTime ?? null],
    );
    return verified;
  }

  const { rows: [inserted] } = await client.query<BackupRow>(
    `INSERT INTO database_backups (
       organization_id, ownership, database_id, database_name, source_project_id, cloud_target_id,
       environment_id, operation_id, external_backup_id, status, size_bytes, created_at, completed_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, 'succeeded', NULL,
       COALESCE($9, clock_timestamp()), COALESCE($10, clock_timestamp()))
     RETURNING ${BACKUP_COLUMNS}`,
    [organizationId, source.ownership, source.id, source.name, source.projectId, source.cloudTargetId,
      source.environmentId, backup.externalBackupId, backup.startTime ?? null, backup.endTime ?? null],
  );
  return inserted;
}

function assertRestoreCloudTarget(sourceCloudTargetId: string, targetCloudTargetId: string) {
  if (sourceCloudTargetId !== targetCloudTargetId) {
    throw new InvalidOperationError('Choose a backup from the target Cloud Project.');
  }
}

type TrafficOperationType = ServiceTrafficExecutionInput['operationType'];
const trafficOperationTypes = "('service_traffic_update', 'service_rollback', 'external_revision_rollback')";
const activeTrafficStatuses = "('awaiting_confirmation', 'queued', 'running')";
const TRAFFIC_READ_FAILURE_LIMIT = 5;

function isTrafficOperation(type: OperationType): type is TrafficOperationType {
  return type === 'service_traffic_update' || type === 'service_rollback' || type === 'external_revision_rollback';
}

type ServiceIdentity = Pick<ResolvedResource, 'projectId' | 'region' | 'name'>;
const serviceKeys = (organizationId: string, service: ServiceIdentity) =>
  [organizationId, service.projectId, service.region, service.name];

const trafficControlColumns = `project_id AS "projectId", region, native_name AS "nativeName",
  external_writes_enabled AS "externalWritesEnabled", external_writes_updated_by AS "externalWritesUpdatedBy",
  external_writes_updated_at::text AS "externalWritesUpdatedAt", auto_promote_paused AS "autoPromotePaused",
  promotion_generation AS "promotionGeneration", paused_reason AS "pausedReason", paused_at::text AS "pausedAt",
  last_verified_traffic AS "lastVerifiedTraffic", previous_traffic AS "previousTraffic", last_operation_id AS "lastOperationId"`;

function formatTrafficControl(row: ServiceTrafficControlState): ServiceTrafficControlState {
  return { ...row,
    externalWritesUpdatedAt: row.externalWritesUpdatedAt && toIsoString(row.externalWritesUpdatedAt),
    pausedAt: row.pausedAt && toIsoString(row.pausedAt),
  };
}

async function readTrafficControl(db: Pool | PoolClient, organizationId: string, service: ServiceIdentity) {
  const { rows: [row] } = await db.query<ServiceTrafficControlState>(
    `SELECT ${trafficControlColumns} FROM service_traffic_controls
     WHERE (organization_id, project_id, region, native_name) = ($1, $2, $3, $4)`,
    serviceKeys(organizationId, service),
  );
  return row ? formatTrafficControl(row) : {
    projectId: service.projectId, region: service.region, nativeName: service.name,
    externalWritesEnabled: false, externalWritesUpdatedBy: null, externalWritesUpdatedAt: null,
    autoPromotePaused: false, promotionGeneration: 0, pausedReason: null, pausedAt: null,
    lastVerifiedTraffic: null, previousTraffic: null, lastOperationId: null,
  };
}

const serviceTrafficIdentity = `organization_id = $1 AND parameters->>'projectId' = $2 AND parameters->>'region' = $3
  AND resource_name = $4 AND operation_type IN ${trafficOperationTypes}`;

async function activeServiceTraffic(db: PoolClient, organizationId: string, service: ServiceIdentity, ignoreId?: string) {
  const { rows } = await db.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations
     WHERE ${serviceTrafficIdentity} AND status IN ${activeTrafficStatuses}
       AND ($5::uuid IS NULL OR id <> $5)`, [...serviceKeys(organizationId, service), ignoreId ?? null],
  );
  return rows.map(toOperationRecord);
}

async function readServiceTrafficOperations(db: Pool, organizationId: string, service: ServiceIdentity) {
  const { rows } = await db.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations
     WHERE ${serviceTrafficIdentity} AND status IN ${activeTrafficStatuses}
     UNION ALL
     (SELECT ${OPERATION_COLUMNS} FROM operations
      WHERE ${serviceTrafficIdentity} AND status IN ('succeeded', 'failed')
      ORDER BY completed_at DESC NULLS LAST, created_at DESC, id DESC LIMIT 10)
     ORDER BY "completedAt" DESC NULLS LAST, "createdAt" DESC, id DESC`,
    serviceKeys(organizationId, service),
  );
  const operations = rows.map(toOperationRecord);
  return {
    activeOperations: operations.filter(operation => operation.status !== 'succeeded' && operation.status !== 'failed'),
    recentOperations: operations.filter(operation => operation.status === 'succeeded' || operation.status === 'failed'),
  };
}

interface ProtectedEnvironmentRef {
  id: string;
  name: string;
  applicationId: string;
}

async function lockTrafficService(
  client: PoolClient, scope: ResolverScope, ownership: OperationOwnership, resourceId: string, allowDisconnected = false,
) {
  const organizationId = organizationOf(scope);
  const initial = await resolveResource(client, scope, ownership, resourceId, 'service');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`service-ownership/${initial.projectId}/${initial.region}/${initial.name}`]);
  const reserved = await client.query(`SELECT 1 FROM resource_ownership_changes
    WHERE project_id = $1 AND region = $2 AND native_name = $3 AND status IN ${activeOwnershipStatuses}
      AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp()) LIMIT 1`,
    [initial.projectId, initial.region, initial.name]);
  if (reserved.rowCount) throw new OperationConfirmationError('This Service has an active ownership change.', 'invalid_state');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`service-traffic/${serviceKeys(organizationId, initial).join('/')}`]);
  const { rows } = await client.query<{ id: string; name: string; protectionTier: string; applicationId: string }>(
    `SELECT e.id, e.name, e.protection_tier AS "protectionTier", e.application_id AS "applicationId"
     FROM environments e
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE e.organization_id = $1 AND (e.id = $5 OR (
       ct.project_id = $2 AND ct.default_region = $3 AND EXISTS (
         SELECT 1 FROM managed_resources mr
         WHERE mr.organization_id = e.organization_id AND mr.environment_id = e.id
           AND mr.resource_type = 'service' AND mr.name = $4 AND mr.released_at IS NULL
       )
     )) ORDER BY e.id FOR UPDATE OF e`,
    [...serviceKeys(organizationId, initial), initial.environmentId],
  );
  const service = await resolveResource(client, scope, ownership, resourceId, 'service', true);
  if (ownership === 'external' && await hasPhysicalOwner(client, service, organizationId)) {
    throw new OperationConfirmationError('Another organization manages this Service.', 'invalid_state');
  }
  if (service.disconnected && !allowDisconnected) throw new InvalidOperationError('Connect the project before changing Service traffic.');
  if (service.projectId !== initial.projectId || service.region !== initial.region ||
      service.name !== initial.name || service.environmentId !== initial.environmentId) {
    throw new InvalidOperationError('Service target changed. Refresh before retrying.');
  }
  const protectedRow = rows.find(row => row.protectionTier === 'protected');
  const protectedEnvironment: ProtectedEnvironmentRef | null = protectedRow
    ? { id: protectedRow.id, name: protectedRow.name, applicationId: protectedRow.applicationId }
    : null;
  return { service, environmentIds: rows.map(row => row.id), protectedEnvironment };
}

async function assertTrafficAvailable(
  client: PoolClient, organizationId: string, service: ResolvedResource, environmentIds: string[], gate: CopiedDatabaseGate,
) {
  const ignoreId = gate.operationId;
  const control = await readTrafficControl(client, organizationId, service);
  // A Service Soldeck did not create: an "Are you sure?" unless the user chose not to be asked for it.
  const notCreated = service.ownership === 'external' && !control.externalWritesEnabled
    ? externalServiceChangeWarning(service.name, 'traffic') : null;
  let acceptedOverrides: string[] = [];
  if (notCreated) {
    const recorded = gate.operationId ? await operationConfirmedOverrides(client, organizationId, gate.operationId) : [];
    if (gate.confirmed) {
      // Asked once, together with the copied-database warning when both apply.
      const copied = await copiedDatabaseCheck(client, organizationId, [service.environmentId, ...environmentIds]);
      requireOverrides(new Set([...gate.confirmed, ...recorded]), [notCreated, copied.warning]);
      acceptedOverrides = [notCreated.code];
      if (gate.operationId && !recorded.includes(notCreated.code)) {
        await client.query(`UPDATE operations SET confirmed_overrides = array_append(confirmed_overrides, $3)
          WHERE organization_id = $1 AND id = $2`, [organizationId, gate.operationId, notCreated.code]);
      }
    } else if (!recorded.includes(notCreated.code)) {
      // The worker: nobody to ask. Only a change whose request recorded the answer goes ahead.
      throw new OperationConfirmationError(`${notCreated.message} It was not confirmed, so Soldeck did not make the change. Start it again.`, 'invalid_state');
    }
  }
  await gateCopiedDatabase(client, organizationId, [service.environmentId, ...environmentIds], gate);
  if ((await activeServiceTraffic(client, organizationId, service, ignoreId)).length) {
    throw new InvalidOperationError('This Service already has an active traffic Operation.');
  }
  for (const environmentId of environmentIds) await reconcileOrphanedRollbacks(client, organizationId, environmentId);
  const { rowCount } = await client.query(
    `SELECT 1 FROM structural_changes WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
       AND status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
     UNION ALL SELECT 1 FROM resource_ownership_changes WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
       AND status IN ${activeOwnershipStatuses} AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
     UNION ALL SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
       AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')
     UNION ALL SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
       AND status IN ('queued', 'building', 'migrating', 'rolling_out')
     UNION ALL SELECT 1 FROM operations WHERE organization_id = $1
       AND status IN ('awaiting_confirmation', 'queued', 'running') AND left(operation_type, 3) = 'db_'
       AND (environment_id = ANY($2::uuid[]) OR parameters->>'sourceEnvironmentId' = ANY(($2::uuid[])::text[]))
     UNION ALL SELECT 1 FROM database_admin_mutations dam WHERE dam.reservation_released_at IS NULL AND (
       (dam.organization_id = $1 AND dam.environment_id = ANY($2::uuid[]))
       OR EXISTS (
         SELECT 1 FROM managed_resources mr
         JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
         JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
         WHERE mr.organization_id = $1 AND mr.environment_id = ANY($2::uuid[]) AND mr.resource_type = 'database'
           AND ct.project_id = dam.project_id AND mr.name = dam.instance_name
       )
     )
     UNION ALL ${activeStateMoveSql('$1', '= ANY($2::uuid[])')}
     LIMIT 1`, [organizationId, environmentIds],
  );
  if (rowCount) throw new InvalidOperationError('This Environment has an active structural change, teardown, deployment, or database operation.');
  return { control, acceptedOverrides };
}

interface TrafficBaselineInput {
  expectedTraffic?: unknown;
  expectedDesiredTraffic?: unknown;
  expectedEtag?: unknown;
}

interface TrafficRollbackInput extends TrafficBaselineInput {
  mode: 'restore_previous' | 'single_revision' | 'restore_deployment_baseline';
  deploymentId?: unknown;
  revisionName?: unknown;
  expectedPreviousTraffic?: unknown;
}

function describeTraffic(traffic: readonly { type: string; revision?: string; percent: number; tag?: string }[]) {
  return traffic.map(({ revision, type, percent, tag }) =>
    `${revision ?? type} (${percent}%${tag ? `, tag ${tag}` : ''})`).join(', ') || 'no recorded traffic';
}

function assertTrafficIdentity(
  op: Pick<OperationRecord, 'resourceName' | 'environmentId' | 'cloudTargetId'>,
  parameters: Record<string, unknown>,
  service: ResolvedResource,
  protectedEnvironment: ProtectedEnvironmentRef | null = null,
) {
  const expectedEnvironmentId = service.environmentId ?? protectedEnvironment?.id ?? null;
  if (op.resourceName !== service.name || op.cloudTargetId !== service.cloudTargetId ||
      (op.environmentId !== service.environmentId && op.environmentId !== expectedEnvironmentId) ||
      parameters.projectId !== service.projectId || parameters.region !== service.region) {
    throw new InvalidOperationError('The Service target changed after this Operation was requested.');
  }
}

export function day2Operations(pool: Pool, boss: PgBoss, actor: ActorContext, readPort?: Day2OperationsPort,
  /** The "Are you sure?" warnings this request accepted (`confirmOverrides`). */
  confirmOverrides: ReadonlySet<string> = new Set()) {
  const { organizationId } = actor;
  // Operations are requested through the API, so the signed-in operator started them.
  const startedBy = startedByOperator(actor);
  /** A record just inserted, before `operation_requested` stored who started it. */
  const requestedRecord = (row: OperationRow) => ({ ...toOperationRecord(row), startedBy });

  async function appendActorAudit(
    client: PoolClient, context: Parameters<typeof appendOperationAudit>[1],
    action: OperationAuditAction, outcome: string, details: { operationId: string } & Record<string, unknown>,
  ) {
    if (action === 'operation_requested') {
      // requested_role (nullable) is no longer written: Soldeck has no roles; requested_by is the Google account.
      await client.query(`UPDATE operations SET requested_by=$3, started_by_kind=$4, started_by_details=$5
        WHERE organization_id=$1 AND id=$2`,
      [organizationId, details.operationId, actor.actor, startedBy.kind, startedByDetails(startedBy)]);
    }
    await appendOperationAudit(client, context, actor.actor, action, outcome, details);
  }
  async function requestTraffic(
    operationType: TrafficOperationType, ownership: OperationOwnership, resourceId: string,
    input: TrafficBaselineInput,
    targets: (control: ServiceTrafficControlState, client: PoolClient) => ServiceTrafficTarget[] | Promise<ServiceTrafficTarget[]>,
    revisionName?: string, preserveUnrelatedTags = true,
  ) {
    if (input.expectedTraffic === undefined) {
      throw new InvalidOperationError('Provide the observed expectedTraffic baseline before changing Service traffic.');
    }
    const expectedTraffic = parseExpectedTrafficSnapshot(input.expectedTraffic);
    const expectedDesiredTraffic = input.expectedDesiredTraffic === undefined ? undefined
      : parseExpectedTrafficSnapshot(input.expectedDesiredTraffic);
    const beforeTraffic = expectedDesiredTraffic?.length && effectiveTrafficMatches(expectedDesiredTraffic, expectedTraffic)
      ? expectedDesiredTraffic : expectedTraffic;
    const expectedEtag = input.expectedEtag;
    if (expectedEtag !== undefined && (typeof expectedEtag !== 'string' || !expectedEtag.trim())) {
      throw new InvalidOperationError('Expected etag must be a non-empty string.');
    }
    await ensureOperationsQueue(boss);
    return transaction(pool, async client => {
      const { service, environmentIds, protectedEnvironment } = await lockTrafficService(client, actor, ownership, resourceId);
      const { control, acceptedOverrides } = await assertTrafficAvailable(client, organizationId, service, environmentIds, { confirmed: confirmOverrides });
      const desiredTraffic = await targets(control, client);
      const status = protectedEnvironment ? 'awaiting_confirmation' : 'queued';
      const targetEnvironmentId = service.environmentId ?? protectedEnvironment?.id ?? null;
      const targetEnvironmentName = service.environmentName ?? protectedEnvironment?.name ?? null;
      const targetApplicationId = service.applicationId ?? protectedEnvironment?.applicationId ?? null;
      if (expectedEtag && preserveUnrelatedTags && expectedTraffic.some(entry =>
        entry.tag && !entry.revision && !desiredTraffic.some(target => target.tag === entry.tag))) {
        throw new InvalidOperationError('The reviewed traffic must identify the revision for each preserved tag.');
      }
      const afterTraffic = parseServiceTrafficTargets(
        preserveUnrelatedTags ? mergePreservedTrafficTags(desiredTraffic, expectedTraffic) : desiredTraffic,
      );
      const preview = `Current traffic on "${service.name}" is ${describeTraffic(beforeTraffic)}. Proposed traffic is ${describeTraffic(afterTraffic)}. A rollback does not undo database migrations.`;
      const parameters = {
        projectId: service.projectId, region: service.region, desiredTraffic, expectedTraffic, expectedDesiredTraffic, beforeTraffic, expectedEtag,
        afterTraffic, revisionName, preserveUnrelatedTags, confirmationEnvironmentName: protectedEnvironment?.name,
      };
      const { rows: [row] } = await client.query<OperationRow>(
        `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name,
           cloud_target_id, application_id, environment_id, target_environment_name, status, preview_summary, parameters, confirmation_token,
           confirmed_overrides)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
           CASE WHEN $10 = 'awaiting_confirmation' THEN gen_random_uuid() END, $13::text[])
         RETURNING ${OPERATION_COLUMNS}`,
        // The accepted warnings stay with the Operation, so the worker honours them.
        [organizationId, operationType, ownership, resourceId, service.name, service.cloudTargetId,
          targetApplicationId, targetEnvironmentId, targetEnvironmentName, status, preview, JSON.stringify(parameters), acceptedOverrides],
      );
      if (status === 'queued') await enqueueOperation(client, boss, organizationId, row.id);
      await appendActorAudit(client, {
        organizationId,
        cloudTargetId: service.cloudTargetId,
        applicationId: targetApplicationId,
        environmentId: targetEnvironmentId,
      }, 'operation_requested', status, {
        operationId: row.id, operationType, ownership, resourceId, resourceName: service.name,
        desiredTraffic, beforeTraffic, afterTraffic, expectedEtag,
        ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
      });
      return requestedRecord(row);
    });
  }

  async function readLiveBackups(source: ResolvedResource): Promise<LiveDatabaseBackup[]> {
    if (!readPort) throw new Error('Live database backups require a configured Cloud SQL read adapter.');
    if (source.disconnected) {
      throw new InvalidOperationError('Connect the source project before reading live database backups.');
    }
    const backups = await readPort.listDatabaseBackups(source.projectId, source.name);
    return backups
      .filter(backup => typeof backup.id === 'string' && /^[1-9][0-9]*$/.test(backup.id))
      .map(({ id, status, type, description, startTime, endTime }) => ({
        sourceOwnership: source.ownership,
        sourceDatabaseId: source.id,
        externalBackupId: id,
        sourceProjectId: source.projectId,
        sourceNativeName: source.name,
        status,
        type,
        ...(description !== undefined ? { description } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        ...(endTime !== undefined ? { endTime } : {}),
      }));
  }

  async function assertRecordedBackupInCloudSql(backup: BackupRow): Promise<void> {
    if (!readPort) throw new Error('Live database backups require a configured Cloud SQL read adapter.');
    const source = `${backup.sourceProjectId}/${backup.databaseName}`;
    let live: CloudSqlBackupSummary[];
    try {
      live = await readPort.listDatabaseBackups(backup.sourceProjectId ?? '', backup.databaseName);
    } catch {
      throw new InvalidOperationError(
        `Cloud SQL backups on ${source} could not be read to confirm backup ${backup.externalBackupId} still exists. Try again once Cloud SQL can be reached.`,
      );
    }
    const matches = live.filter(candidate => candidate.id === backup.externalBackupId);
    if (matches.length === 0) {
      throw new InvalidOperationError(
        `Backup ${backup.externalBackupId} no longer exists in Cloud SQL on ${source}. It may have been deleted outside Soldeck. Refresh the backup list.`,
      );
    }
    if (matches.length !== 1 || matches[0].status !== 'SUCCESSFUL') {
      throw new InvalidOperationError('The selected backup is unavailable or unsuccessful. Refresh the source database backup list.');
    }
  }

  return {
    async triggerJobRun(
      _ownershipInput: unknown,
      _resourceId: string,
      _argsInput?: unknown,
    ): Promise<OperationRecord> {
      throw new JobError('legacy_job_run_disabled', 'Use the Job run endpoint to start an execution.', 409);
    },

    async triggerDatabaseBackup(
      ownershipInput: unknown,
      resourceId: string,
    ): Promise<OperationRecord> {
      const ownership = parseOperationOwnership(ownershipInput);
      await ensureOperationsQueue(boss);

      return transaction(pool, async client => {
        const db = await resolveResource(client, actor, ownership, resourceId, 'database');
        await assertDatabaseAvailable(client, organizationId, db, confirmOverrides);
        if (db.disconnected) {
          throw new InvalidOperationError('Connect the project before backing up a Database.');
        }

        const parameters = {
          projectId: db.projectId,
          region: db.region,
        };

        const { rows: [row] } = await client.query<OperationRow>(
          `INSERT INTO operations (
             organization_id, operation_type, ownership, resource_id, resource_name,
             cloud_target_id, application_id, environment_id, target_environment_name,
             status, parameters
           )
           VALUES ($1, 'db_backup', $2, $3, $4, $5, $6, $7, $8, 'queued', $9::jsonb)
           RETURNING ${OPERATION_COLUMNS}`,
          [
            organizationId,
            ownership,
            db.id,
            db.name,
            db.cloudTargetId,
            db.applicationId,
            db.environmentId,
            db.environmentName,
            JSON.stringify(parameters),
          ],
        );

        await enqueueOperation(client, boss, organizationId, row.id);
        await appendActorAudit(
          client,
          {
            organizationId,
            cloudTargetId: db.cloudTargetId,
            applicationId: db.applicationId,
            environmentId: db.environmentId,
          },
          'operation_requested',
          'queued',
          {
            operationId: row.id,
            operationType: 'db_backup',
            ownership,
            resourceId: db.id,
            resourceName: db.name,
          },
        );

        return requestedRecord(row);
      });
    },

    /**
     * Requests deletion of one on-demand Cloud SQL backup run of this Database. Gated exactly like
     * `triggerDatabaseBackup` (operator role); the backup type comes from the live Cloud SQL list,
     * never from the client. Protected Environments wait for a typed Environment-name confirmation.
     */
    async requestDatabaseBackupDelete(
      ownershipInput: unknown,
      resourceId: string,
      input: { externalBackupId: unknown; confirmation: unknown; environmentId?: unknown },
    ): Promise<OperationRecord> {
      const ownership = parseOperationOwnership(ownershipInput);
      const { externalBackupId, confirmation, environmentId } = input;
      if (typeof externalBackupId !== 'string' || !/^[1-9][0-9]*$/.test(externalBackupId)) {
        throw new InvalidOperationError('Select a valid Cloud SQL backup ID.');
      }
      if (confirmation !== externalBackupId) {
        throw new InvalidOperationError(`Type the backup ID "${externalBackupId}" to confirm deleting it.`);
      }
      if (environmentId !== undefined && (typeof environmentId !== 'string' || !isUuid(environmentId))) {
        throw new OperationNotFound('Target database not found.');
      }
      const assertScope = (db: ResolvedResource) => {
        if (environmentId !== undefined && db.environmentId !== environmentId) {
          throw new OperationNotFound('Target database not found.');
        }
      };
      const source = await resolveResource(pool, actor, ownership, resourceId, 'database');
      assertScope(source);
      if (source.disconnected) {
        throw new InvalidOperationError('Connect the project before deleting a backup.');
      }
      let liveBackups: LiveDatabaseBackup[];
      try {
        liveBackups = await readLiveBackups(source);
      } catch (error) {
        if (error instanceof InvalidOperationError || error instanceof OperationNotFound) throw error;
        throw new InvalidOperationError('Cloud SQL backups could not be read to confirm this backup. Try again once Cloud SQL can be reached.');
      }
      const matches = liveBackups.filter(backup => backup.externalBackupId === externalBackupId);
      if (matches.length === 0) {
        throw new InvalidOperationError(`Backup ${externalBackupId} no longer exists in Cloud SQL. Refresh the backup list.`);
      }
      if (matches.length !== 1 || !isDeletableBackupType(matches[0].type)) {
        throw new InvalidOperationError('Only on-demand backups can be deleted. Automated backups are managed by Cloud SQL retention.');
      }
      await ensureOperationsQueue(boss);

      return transaction(pool, async client => {
        const database = await resolveResource(client, actor, ownership, resourceId, 'database');
        assertScope(database);
        if (database.disconnected || database.projectId !== source.projectId || database.name !== source.name ||
            database.cloudTargetId !== source.cloudTargetId || database.environmentId !== source.environmentId) {
          throw new InvalidOperationError('The Database changed. Refresh the backup list.');
        }
        await assertDatabaseAvailable(client, organizationId, database, confirmOverrides);
        const awaitingConfirmation = database.protectionTier === 'protected';
        const status = awaitingConfirmation ? 'awaiting_confirmation' : 'queued';
        const previewSummary = buildDatabaseBackupDeletePreview(
          database.name, database.projectId, externalBackupId, database.environmentName,
        );
        const parameters = {
          projectId: database.projectId,
          region: database.region,
          externalBackupId,
          backupType: matches[0].type,
        };
        const { rows: [row] } = await client.query<OperationRow>(
          `INSERT INTO operations (
             organization_id, operation_type, ownership, resource_id, resource_name,
             cloud_target_id, application_id, environment_id, target_environment_name,
             status, preview_summary, parameters, confirmation_token
           )
           VALUES ($1, 'db_backup_delete', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb,
                   CASE WHEN $9 = 'awaiting_confirmation' THEN gen_random_uuid() ELSE NULL END)
           RETURNING ${OPERATION_COLUMNS}`,
          [
            organizationId, ownership, database.id, database.name, database.cloudTargetId,
            database.applicationId, database.environmentId, database.environmentName,
            status, previewSummary, JSON.stringify(parameters),
          ],
        );
        if (!awaitingConfirmation) await enqueueOperation(client, boss, organizationId, row.id);
        await appendActorAudit(
          client, { organizationId, ...database }, 'operation_requested', status,
          {
            operationId: row.id, operationType: 'db_backup_delete', ownership, resourceId: database.id,
            resourceName: database.name, externalBackupId, previewSummary,
          },
        );
        return requestedRecord(row);
      });
    },

    async requestDatabaseOperation(
      operationType: DatabaseOperationType,
      ownershipInput: unknown,
      resourceId: string,
      parameterInput: Record<string, unknown>,
    ): Promise<OperationRecord> {
      const ownership = parseOperationOwnership(ownershipInput);
      const transfer = operationType === 'db_export' || operationType === 'db_import'
        ? parseDatabaseTransferParameters(parameterInput)
        : {};
      let promotion: { projectId: string; name: string; masterInstanceName: string } | undefined;
      if (operationType === 'db_promote_replica') {
        if (ownership !== 'external') throw new InvalidOperationError('Soldeck Managed Databases cannot be promoted.');
        const database = await resolveResource(pool, actor, ownership, resourceId, 'database');
        if (database.disconnected) throw new InvalidOperationError('Connect the project before running this Operation.');
        await assertReplicaIsExternal(pool, database);
        if (!readPort) throw new InvalidOperationError('Configure a Cloud SQL adapter before promoting a replica.');
        const masterInstanceName = await readPort.inspectExternalReplica(database.projectId, database.name);
        promotion = { projectId: database.projectId, name: database.name, masterInstanceName };
      }
      await ensureOperationsQueue(boss);

      return transaction(pool, async client => {
        let database = await resolveResource(client, actor, ownership, resourceId, 'database');
        if (promotion) {
          if (database.projectId !== promotion.projectId || database.name !== promotion.name) {
            throw new InvalidOperationError('The Database or its project changed before reservation.');
          }
          database = await resolvePromotionEnvironment(client, organizationId, database, promotion.masterInstanceName);
        }
        await assertDatabaseAvailable(client, organizationId, database, confirmOverrides);
        if (promotion) {
          await assertReplicaIsExternal(client, database);
          const current = await resolvePromotionEnvironment(client, organizationId, database, promotion.masterInstanceName);
          if (current.environmentId !== database.environmentId || current.protectionTier !== database.protectionTier) {
            throw new InvalidOperationError('The primary Environment changed before reservation.');
          }
          database = current;
        }
        if (database.disconnected) {
          throw new InvalidOperationError('Connect the project before running this Operation.');
        }

        const awaitingConfirmation =
          database.protectionTier === 'protected' && requiresDatabaseConfirmation(operationType);
        const status = awaitingConfirmation ? 'awaiting_confirmation' : 'queued';
        const action = promotion ? 'promote read replica' : operationType.slice(3);
        const lines = [`${action[0].toUpperCase()}${action.slice(1)} Cloud SQL instance "${database.name}".`];
        if (database.environmentName) lines.push(`Environment: ${database.environmentName}`);
        if (promotion) lines.push('Promotion permanently detaches the replica from "' + promotion.masterInstanceName +
          '" and makes it writable. Replication lag can leave recent writes on the primary absent from the promoted instance.');
        if ('gsUri' in transfer) lines.push(`Storage object: ${transfer.gsUri}`);
        if (operationType === 'db_import') lines.push('Import can modify existing database data.');
        if (operationType === 'db_stop' || operationType === 'db_restart' || operationType === 'db_failover') {
          lines.push('This operation interrupts database connections.');
        }
        const previewSummary = lines.join('\n');
        const parameters = { projectId: database.projectId, region: database.region, ...transfer,
          ...(promotion ? { masterInstanceName: promotion.masterInstanceName } : {}) };

        const { rows: [row] } = await client.query<OperationRow>(
          `INSERT INTO operations (
             organization_id, operation_type, ownership, resource_id, resource_name,
             cloud_target_id, application_id, environment_id, target_environment_name,
             status, preview_summary, parameters, confirmation_token
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb,
                   CASE WHEN $10 = 'awaiting_confirmation' THEN gen_random_uuid() ELSE NULL END)
           RETURNING ${OPERATION_COLUMNS}`,
          [
            organizationId, operationType, ownership, database.id, database.name,
            database.cloudTargetId, database.applicationId, database.environmentId,
            database.environmentName, status, previewSummary, JSON.stringify(parameters),
          ],
        );
        if (!awaitingConfirmation) await enqueueOperation(client, boss, organizationId, row.id);
        await appendActorAudit(
          client, { organizationId, ...database }, 'operation_requested', status,
          { operationId: row.id, operationType, ownership, resourceId: database.id, resourceName: database.name, previewSummary },
        );
        return requestedRecord(row);
      });
    },

    async listDatabaseBackups(
      ownershipInput: unknown,
      resourceId: string,
    ): Promise<DatabaseBackupRecord[]> {
      const ownership = parseOperationOwnership(ownershipInput);
      await resolveResource(pool, actor, ownership, resourceId, 'database', false, true);

      const { rows } = await pool.query<BackupRow>(
        `SELECT ${BACKUP_COLUMNS}
         FROM database_backups
         WHERE organization_id = $1 AND ownership = $2 AND database_id = $3
         ORDER BY created_at DESC, id DESC`,
        [organizationId, ownership, resourceId],
      );
      return rows.map(toBackupRecord);
    },

    async listLiveDatabaseBackups(ownershipInput: unknown, resourceId: string): Promise<LiveDatabaseBackup[]> {
      const ownership = parseOperationOwnership(ownershipInput);
      const source = await resolveResource(pool, actor, ownership, resourceId, 'database', false, true);
      return readLiveBackups(source);
    },

    async requestDatabaseRestore(
      targetEnvironmentId: string,
      targetDatabaseId: string,
      backup: string | LiveDatabaseBackupSelector,
    ): Promise<OperationRecord> {
      const recordedBackupId = typeof backup === 'string' ? backup : null;
      let liveSelection: { source: ResolvedResource; target: ResolvedResource; backup: LiveDatabaseBackup } | undefined;
      if (typeof backup !== 'string') {
        if (!backup || typeof backup.externalBackupId !== 'string' || !/^[1-9][0-9]*$/.test(backup.externalBackupId)) {
          throw new InvalidOperationError('Select a valid Cloud SQL backup ID.');
        }
        const sourceOwnership = parseOperationOwnership(backup.sourceOwnership);
        const source = await resolveResource(pool, actor, sourceOwnership, backup.sourceDatabaseId, 'database');
        const { targetEnv, targetDb } = await resolveRestoreDestination(pool);
        assertRestoreCloudTarget(source.cloudTargetId, targetEnv.cloudTargetId);
        const liveBackups = await readLiveBackups(source);
        const matches = liveBackups.filter(candidate => candidate.externalBackupId === backup.externalBackupId);
        if (matches.length !== 1 || matches[0].status !== 'SUCCESSFUL') {
          throw new InvalidOperationError('The selected backup is unavailable or unsuccessful. Refresh the source database backup list.');
        }
        liveSelection = { source, target: targetDb, backup: matches[0] };
      } else if (!isUuid(backup)) {
        throw new OperationNotFound('Database backup not found.');
      }
      // A recorded backup can be deleted in Cloud SQL outside Soldeck. Re-check Cloud SQL before accepting the restore
      // so a stale history row fails with a clear message instead of queueing a restore that cannot run.
      const verifiedRecorded = recordedBackupId ? await findRecordedBackup(pool, actor, recordedBackupId) : null;
      if (verifiedRecorded?.status === 'succeeded' && verifiedRecorded.sourceProjectId?.trim() && verifiedRecorded.databaseName.trim()) {
        await assertRecordedBackupInCloudSql(verifiedRecorded);
      }
      await ensureOperationsQueue(boss);

      async function resolveRestoreDestination(db: Pool | PoolClient, lock = false) {
        const targetEnv = await resolveTargetEnvironment(db, actor, targetEnvironmentId, lock ? 'FOR SHARE OF e, ct' : '');
        if (targetEnv.disconnected) {
          throw new InvalidOperationError('Connect the project before restoring a Database.');
        }
        const targetDb = await resolveResource(db, actor, 'managed', targetDatabaseId, 'database', lock);
        if (targetDb.environmentId !== targetEnv.id || targetDb.cloudTargetId !== targetEnv.cloudTargetId) {
          throw new OperationNotFound('Target Managed Database not found in the specified Environment.');
        }
        return { targetEnv, targetDb };
      }

      return transaction(pool, async client => {
        const initialTarget = await resolveRestoreDestination(client);
        await lockDatabaseTargets(client, organizationId,
          liveSelection ? [initialTarget.targetDb, liveSelection.source] : [initialTarget.targetDb]);
        const { targetEnv, targetDb } = await resolveRestoreDestination(client, true);
        if (targetDb.projectId !== initialTarget.targetDb.projectId || targetDb.name !== initialTarget.targetDb.name) {
          throw new InvalidOperationError('The target Database changed. Reopen the restore request.');
        }
        await checkDatabaseAvailable(client, organizationId, targetDb, { confirmed: confirmOverrides });

        let recorded: BackupRow;
        if (liveSelection) {
          const previousTarget = liveSelection.target;
          if (targetDb.projectId !== previousTarget.projectId || targetDb.name !== previousTarget.name ||
              targetDb.cloudTargetId !== previousTarget.cloudTargetId) {
            throw new InvalidOperationError('The target Database changed. Reopen the restore request.');
          }
          const expected = liveSelection.source;
          const source = await resolveResource(client, actor, expected.ownership, expected.id, 'database', true);
          if (source.disconnected || source.projectId !== expected.projectId || source.name !== expected.name ||
              source.cloudTargetId !== expected.cloudTargetId || source.environmentId !== expected.environmentId) {
            throw new InvalidOperationError('The source Database changed. Refresh the source database backup list.');
          }
          assertRestoreCloudTarget(source.cloudTargetId, targetEnv.cloudTargetId);
          if (source.id !== targetDb.id || source.ownership !== targetDb.ownership) {
            await checkDatabaseAvailable(client, organizationId, source, { confirmed: confirmOverrides });
          }
          recorded = await recordLiveBackup(client, organizationId, source, liveSelection.backup);
        } else {
          const existing = await findRecordedBackup(client, actor, recordedBackupId ?? '');
          if (!existing) throw new OperationNotFound('Database backup not found.');
          if (existing.status === 'succeeded' && (!verifiedRecorded || verifiedRecorded.status !== 'succeeded' ||
              existing.externalBackupId !== verifiedRecorded.externalBackupId ||
              existing.sourceProjectId !== verifiedRecorded.sourceProjectId || existing.databaseName !== verifiedRecorded.databaseName)) {
            throw new InvalidOperationError('The selected backup changed. Refresh the backup list.');
          }
          recorded = existing;
          assertRestoreCloudTarget(recorded.cloudTargetId, targetEnv.cloudTargetId);
          if (recorded.status !== 'succeeded') {
            throw new InvalidOperationError('Only succeeded backups can be restored.');
          }
        }
        if (!recorded.sourceProjectId?.trim() || !recorded.databaseName.trim()) {
          throw new InvalidOperationError(MISSING_BACKUP_PROVENANCE);
        }
        const sourceProjectId = recorded.sourceProjectId;
        const sourceNativeName = recorded.databaseName;

        const previewSummary = buildDatabaseRestorePreview(
          targetEnv.name,
          targetDb.name,
          recorded.id,
          recorded.externalBackupId,
          { projectId: sourceProjectId, nativeName: sourceNativeName },
          targetEnv.projectId,
        );
        const isProtected = targetEnv.protectionTier === 'protected';
        const initialStatus: OperationRecord['status'] = isProtected ? 'awaiting_confirmation' : 'queued';

        const parameters = {
          backupId: recorded.id,
          externalBackupId: recorded.externalBackupId,
          sourceProjectId,
          sourceNativeName,
          projectId: targetEnv.projectId,
          region: targetEnv.region,
          protectionTier: targetEnv.protectionTier,
        };

        const { rows: [row] } = await client.query<OperationRow>(
          `INSERT INTO operations (
             organization_id, operation_type, ownership, resource_id, resource_name,
             cloud_target_id, application_id, environment_id, target_environment_name,
             status, preview_summary, parameters, confirmation_token
           )
           VALUES (
             $1, 'db_restore', 'managed', $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
             CASE WHEN $8 = 'awaiting_confirmation' THEN gen_random_uuid() ELSE NULL END
           )
           RETURNING ${OPERATION_COLUMNS}`,
          [
            organizationId,
            targetDb.id,
            targetDb.name,
            targetEnv.cloudTargetId,
            targetEnv.applicationId,
            targetEnv.id,
            targetEnv.name,
            initialStatus,
            previewSummary,
            JSON.stringify(parameters),
          ],
        );

        if (!isProtected) {
          await enqueueOperation(client, boss, organizationId, row.id);
        }

        await appendActorAudit(
          client,
          {
            organizationId,
            cloudTargetId: targetEnv.cloudTargetId,
            applicationId: targetEnv.applicationId,
            environmentId: targetEnv.id,
          },
          'operation_requested',
          initialStatus,
          {
            operationId: row.id,
            operationType: 'db_restore',
            ownership: 'managed',
            resourceId: targetDb.id,
            resourceName: targetDb.name,
            backupId: recorded.id,
            externalBackupId: recorded.externalBackupId,
            sourceProjectId,
            sourceNativeName,
            protectionTier: targetEnv.protectionTier,
            previewSummary,
          },
        );

        return requestedRecord(row);
      });
    },

    async requestDatabaseClone(
      sourceOwnershipInput: unknown,
      sourceDatabaseId: string,
      targetEnvironmentId: string,
      targetInstanceNameInput: unknown,
      pointInTimeInput?: unknown,
      storageGrowthLimitInput?: unknown,
    ): Promise<OperationRecord> {
      const sourceOwnership = parseOperationOwnership(sourceOwnershipInput);
      const targetInstanceName = parseDatabaseInstanceName(targetInstanceNameInput);
      const pointInTime = parseDatabasePointInTime(pointInTimeInput);
      const storageGrowthLimitGb = parseCloneStorageGrowthLimit(storageGrowthLimitInput);
      await ensureOperationsQueue(boss);

      return transaction(pool, async client => {
        const initial = await readCloneTargets(client, actor, sourceOwnership, sourceDatabaseId, targetEnvironmentId, targetInstanceName);
        await lockDatabaseTargets(client, organizationId, [initial.source, initial.destination]);
        const locked = await readCloneTargets(client, actor, sourceOwnership, sourceDatabaseId, targetEnvironmentId, targetInstanceName);
        assertSameCloneTargets(locked, {
          sourceProjectId: initial.source.projectId,
          sourceDatabaseName: initial.source.name,
          sourceEnvironmentId: initial.source.environmentId,
          sourceRegion: initial.source.region,
          targetProjectId: initial.target.projectId,
          targetRegion: initial.target.region,
        });
        await validateCloneTargets(client, organizationId, locked, { confirmed: confirmOverrides });
        const { source: sourceDb, target: targetEnv } = locked;
        const sourceEnv = sourceDb.environmentId
          ? await resolveTargetEnvironment(client, actor, sourceDb.environmentId)
          : null;
        const confirmationEnv = sourceEnv?.protectionTier === 'protected' ? sourceEnv : targetEnv;
        const costSource = await cloneSourceForCost(client, organizationId, sourceOwnership, sourceDb);
        const sourceDisk = Number(costSource.metadata.diskSizeGb);
        const cloneCostLine = describeCloneCost(costSource, storageGrowthLimitGb
          ?? (Number.isFinite(sourceDisk) && sourceDisk > 0 ? defaultDiskGrowthLimitGb(sourceDisk) : undefined));
        const previewSummary = buildDatabaseClonePreview(
          sourceDb.name,
          sourceOwnership,
          targetEnv.name,
          targetInstanceName,
          storageGrowthLimitGb,
        ) + '\n' + cloneCostLine + (pointInTime ? '\nRecover source data at ' + pointInTime + '.' : '') +
          '\nCloning may restart the source instance and disconnect its clients.';
        const isProtected = targetEnv.protectionTier === 'protected' || sourceEnv?.protectionTier === 'protected';
        const initialStatus: OperationRecord['status'] = isProtected ? 'awaiting_confirmation' : 'queued';

        const parameters = {
          pointInTime,
          sourceOwnership,
          sourceDatabaseId: sourceDb.id,
          sourceDatabaseName: sourceDb.name,
          sourceProjectId: sourceDb.projectId,
          sourceRegion: sourceDb.region,
          sourceEnvironmentId: sourceDb.environmentId,
          confirmationEnvironmentId: confirmationEnv.id,
          confirmationEnvironmentName: confirmationEnv.name,
          targetInstanceName,
          targetProjectId: targetEnv.projectId,
          targetRegion: targetEnv.region,
          protectionTier: targetEnv.protectionTier,
          ...(storageGrowthLimitGb === undefined ? {} : { storageGrowthLimitGb }),
        };

        const { rows: [row] } = await client.query<OperationRow>(
          `INSERT INTO operations (
             organization_id, operation_type, ownership, resource_id, resource_name,
             cloud_target_id, application_id, environment_id, target_environment_name,
             status, preview_summary, parameters, confirmation_token
           )
           VALUES (
             $1, 'db_clone', $11, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
             CASE WHEN $8 = 'awaiting_confirmation' THEN gen_random_uuid() ELSE NULL END
           )
           RETURNING ${OPERATION_COLUMNS}`,
          [
            organizationId,
            sourceDb.id,
            sourceDb.name,
            targetEnv.cloudTargetId,
            targetEnv.applicationId,
            targetEnv.id,
            targetEnv.name,
            initialStatus,
            previewSummary,
            JSON.stringify(parameters),
            sourceOwnership,
          ],
        );

        if (!isProtected) {
          await enqueueOperation(client, boss, organizationId, row.id);
        }

        await appendActorAudit(
          client,
          {
            organizationId,
            cloudTargetId: targetEnv.cloudTargetId,
            applicationId: targetEnv.applicationId,
            environmentId: targetEnv.id,
          },
          'operation_requested',
          initialStatus,
          {
            operationId: row.id,
            operationType: 'db_clone',
            ownership: sourceOwnership,
            resourceId: sourceDb.id,
            resourceName: sourceDb.name,
            targetInstanceName,
            ...(pointInTime ? { pointInTime } : {}),
            sourceOwnership,
            sourceDatabaseId: sourceDb.id,
            sourceDatabaseName: sourceDb.name,
            protectionTier: targetEnv.protectionTier,
            previewSummary,
          },
        );

        return requestedRecord(row);
      });
    },

    async confirmOperation(operationId: string, confirmationText: unknown): Promise<OperationRecord> {
      if (!isUuid(operationId)) {
        throw new OperationNotFound('Operation not found.');
      }
      await refuseHidden(pool, actor, operationId, () => new OperationNotFound('Operation not found.'));
      await ensureOperationsQueue(boss);

      return transaction(pool, async client => {
        const { rows: [initial] } = await client.query<OperationRow>(
          `SELECT ${OPERATION_COLUMNS} FROM operations WHERE organization_id = $1 AND id = $2`,
          [organizationId, operationId],
        );
        if (!initial) throw new OperationNotFound('Operation not found.');
        let database: ResolvedResource | undefined;
        let trafficConfirmationEnvironment: ProtectedEnvironmentRef | null = null;
        if (initial.status === 'awaiting_confirmation') {
          if (isTrafficOperation(initial.operationType)) {
            const { service, environmentIds, protectedEnvironment } = await lockTrafficService(client, actor, initial.ownership, initial.resourceId);
            assertTrafficIdentity(initial, initial.parameters ?? {}, service, protectedEnvironment);
            trafficConfirmationEnvironment = protectedEnvironment;
            await assertTrafficAvailable(client, organizationId, service, environmentIds, { confirmed: confirmOverrides, operationId });
          } else if (initial.operationType === 'db_clone') {
            const targets = await readOperationCloneTargets(client, toOperationRecord(initial), actor);
            assertSameCloneTargets(targets, initial.parameters ?? {});
            await lockDatabaseTargets(client, organizationId, [targets.source, targets.destination]);
          } else if (requiresDatabaseConfirmation(initial.operationType)) {
            database = await resolveResource(client, actor, initial.ownership, initial.resourceId, 'database');
            if (initial.operationType === 'db_promote_replica') {
              database = await resolvePromotionEnvironment(client, organizationId, database,
                String(initial.parameters?.masterInstanceName ?? ''));
              if (database.environmentId !== initial.environmentId) {
                throw new InvalidOperationError('The primary Environment changed before confirmation.');
              }
            }
            await lockDatabaseTargets(client, organizationId, [database]);
            if (initial.operationType === 'db_promote_replica') await assertReplicaIsExternal(client, database);
          }
        }
        const { rows: [pending] } = await client.query<OperationRow>(
          `SELECT ${OPERATION_COLUMNS}, confirmation_token AS "confirmationToken"
           FROM operations
           WHERE organization_id = $1 AND id = $2
           FOR UPDATE`,
          [organizationId, operationId],
        );
        if (!pending) {
          throw new OperationNotFound('Operation not found.');
        }
        if (pending.status !== 'awaiting_confirmation' || !pending.confirmationToken) {
          throw new OperationConfirmationError(
            'This Operation is no longer awaiting confirmation.',
            'invalid_state',
          );
        }
        if (!pending.environmentId) {
          throw new OperationConfirmationError(
            'This Operation has no target Environment to confirm.',
            'invalid_state',
          );
        }
        if (pending.operationType === 'db_clone') {
          const targets = await readOperationCloneTargets(client, toOperationRecord(pending), actor);
          assertSameCloneTargets(targets, pending.parameters ?? {});
          await validateCloneTargets(client, organizationId, targets, { confirmed: confirmOverrides, operationId });
        } else if (database) {
          await checkDatabaseAvailable(client, organizationId, database, { confirmed: confirmOverrides, operationId });
        }

        const environment = await resolveTargetEnvironment(
          client,
          actor,
          pending.environmentId,
          'FOR SHARE OF e, ct',
        );
        if (environment.disconnected) {
          throw new InvalidOperationError('Connect the project before confirming this Operation.');
        }
        const cloneConfirmationEnvironmentId = pending.operationType === 'db_clone' &&
          typeof pending.parameters?.confirmationEnvironmentId === 'string' ? pending.parameters.confirmationEnvironmentId : null;
        const confirmationEnvironmentId = trafficConfirmationEnvironment?.id ?? cloneConfirmationEnvironmentId;
        const confirmationEnvironment = confirmationEnvironmentId && confirmationEnvironmentId !== environment.id
          ? await resolveTargetEnvironment(client, actor, confirmationEnvironmentId, 'FOR SHARE OF e, ct')
          : environment;
        if (confirmationEnvironment.disconnected) throw new InvalidOperationError('Connect the source project before confirming this Operation.');
        if (confirmationText !== confirmationEnvironment.name) {
          throw new OperationConfirmationError(
            `Enter the exact Environment name "${confirmationEnvironment.name}" to confirm this Operation.`,
            'mismatch',
          );
        }

        const { rows: [confirmed] } = await client.query<OperationRow>(
          `UPDATE operations
           SET status = 'queued', confirmed_at = clock_timestamp(), confirmed_by = $3, confirmation_token = NULL
           WHERE organization_id = $1 AND id = $2 AND status = 'awaiting_confirmation' AND confirmation_token IS NOT NULL
           RETURNING ${OPERATION_COLUMNS}`,
          [organizationId, operationId, actor.actor],
        );
        if (!confirmed) {
          throw new OperationConfirmationError(
            'This Operation is no longer awaiting confirmation.',
            'invalid_state',
          );
        }

        await enqueueOperation(client, boss, organizationId, confirmed.id);
        await appendActorAudit(
          client,
          {
            organizationId,
            cloudTargetId: environment.cloudTargetId,
            applicationId: environment.applicationId,
            environmentId: environment.id,
          },
          'operation_confirmed',
          'queued',
          {
            operationId: confirmed.id,
            operationType: confirmed.operationType,
            resourceId: confirmed.resourceId,
            resourceName: confirmed.resourceName,
            previewSummary: confirmed.previewSummary,
            ...(isTrafficOperation(confirmed.operationType) && {
              beforeTraffic: confirmed.parameters?.beforeTraffic ?? confirmed.parameters?.expectedTraffic,
              afterTraffic: confirmed.parameters?.afterTraffic ?? confirmed.parameters?.desiredTraffic,
              expectedEtag: confirmed.parameters?.expectedEtag,
            }),
          },
        );

        return toOperationRecord(confirmed);
      });
    },

    async cancelPendingTrafficOperation(ownership: OperationOwnership, resourceId: string, operationId: string) {
      if (!isUuid(operationId)) throw new OperationNotFound('Service traffic Operation not found.');
      return transaction(pool, async client => {
        const { service } = await lockTrafficService(client, actor, ownership, resourceId, true);
        await refuseHidden(client, actor, operationId, () => new OperationNotFound('Service traffic Operation not found.'));
        const keys = [...serviceKeys(organizationId, service), operationId];
        const { rows: [pending] } = await client.query<OperationRow>(
          `SELECT ${OPERATION_COLUMNS} FROM operations WHERE ${serviceTrafficIdentity} AND id = $5 FOR UPDATE`, keys,
        );
        if (!pending) throw new OperationNotFound('Service traffic Operation not found.');
        const message = 'Cancelled before submission to Cloud Run.';
        const { rows: [cancelled] } = await client.query<OperationRow>(
          `UPDATE operations SET status = 'failed', confirmation_token = NULL,
             completed_at = clock_timestamp(), result = '{"cancelled":true}',
             error_message = $6, logs = array_append(logs, $6)
           WHERE ${serviceTrafficIdentity} AND id = $5
             AND status = 'awaiting_confirmation' AND confirmation_token IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM operation_provider_steps WHERE organization_id = $1 AND operation_id = $5)
           RETURNING ${OPERATION_COLUMNS}`, [...keys, message],
        );
        if (!cancelled) {
          throw new OperationConfirmationError('This traffic Operation is no longer awaiting confirmation.', 'invalid_state');
        }
        await appendActorAudit(client, cancelled, 'operation_cancelled', 'cancelled', {
          operationId, operationType: cancelled.operationType, ownership: cancelled.ownership,
          resourceId: cancelled.resourceId, resourceName: cancelled.resourceName,
          beforeTraffic: cancelled.parameters?.beforeTraffic ?? cancelled.parameters?.expectedTraffic,
          afterTraffic: cancelled.parameters?.afterTraffic ?? cancelled.parameters?.desiredTraffic,
        });
        return toOperationRecord(cancelled);
      });
    },

    async getServiceTrafficControl(ownership: OperationOwnership, resourceId: string) {
      const service = await resolveResource(pool, actor, ownership, resourceId, 'service', false, true);
      const [control, operations, protectedEnv] = await Promise.all([
        readTrafficControl(pool, organizationId, service),
        readServiceTrafficOperations(pool, organizationId, service),
        pool.query<{ name: string }>(
          `SELECT e.name
           FROM environments e
           JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
           WHERE e.organization_id = $1 AND e.protection_tier = 'protected' AND (e.id = $5 OR (
             ct.project_id = $2 AND ct.default_region = $3 AND EXISTS (
               SELECT 1 FROM managed_resources mr
               WHERE mr.organization_id = e.organization_id AND mr.environment_id = e.id
                 AND mr.resource_type = 'service' AND mr.name = $4
             )
           )) ORDER BY e.id LIMIT 1`,
          [...serviceKeys(organizationId, service), service.environmentId],
        ),
      ]);
      const protectedEnvironmentName = protectedEnv.rows[0]?.name ?? null;
      return { control, ...operations, protectedEnvironmentName };
    },

    async setExternalServiceWritesEnabled(externalResourceId: string, enabled: boolean) {
      return transaction(pool, async client => {
        const { service } = await lockTrafficService(client, actor, 'external', externalResourceId);
        const { rows: [row] } = await client.query<ServiceTrafficControlState>(
          `INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name,
             external_writes_enabled, external_writes_updated_by, external_writes_updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
           ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE
             SET external_writes_enabled = EXCLUDED.external_writes_enabled,
                 external_writes_updated_by = EXCLUDED.external_writes_updated_by,
                 external_writes_updated_at = EXCLUDED.external_writes_updated_at, updated_at = clock_timestamp()
           RETURNING ${trafficControlColumns}`, [...serviceKeys(organizationId, service), enabled, actor.actor],
        );
        await appendOperationAudit(client, { ...service, organizationId }, actor.actor, 'external_service_writes_updated', 'succeeded',
          { resourceId: service.id, resourceName: service.name, enabled });
        return formatTrafficControl(row);
      });
    },

    async resumeServiceAutoPromotion(ownership: OperationOwnership, resourceId: string) {
      return transaction(pool, async client => {
        const { service, protectedEnvironment } = await lockTrafficService(client, actor, ownership, resourceId);
        const { rows: [row] } = await client.query<ServiceTrafficControlState>(
          `INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, promotion_generation)
           VALUES ($1, $2, $3, $4, 1)
           ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE
             SET auto_promote_paused = false, paused_reason = NULL, paused_at = NULL,
                 promotion_generation = service_traffic_controls.promotion_generation + 1, updated_at = clock_timestamp()
           RETURNING ${trafficControlColumns}`, serviceKeys(organizationId, service),
        );
        await appendOperationAudit(client, {
          organizationId,
          cloudTargetId: service.cloudTargetId,
          applicationId: service.applicationId ?? protectedEnvironment?.applicationId ?? null,
          environmentId: service.environmentId ?? protectedEnvironment?.id ?? null,
        }, actor.actor, 'service_auto_promotion_resumed', 'succeeded',
          { resourceId, resourceName: service.name, promotionGeneration: row.promotionGeneration });
        return formatTrafficControl(row);
      });
    },

    async resolveUnknownTrafficOperation(
      operationId: string,
      resolution: { mode: 'recheck' | 'mark_failed' | 'release_missing_handle'; confirmationText?: string; ownership?: OperationOwnership; resourceId?: string },
      portOverride?: Day2OperationsPort,
    ): Promise<OperationRecord> {
      if (!isUuid(operationId)) throw new OperationNotFound('Operation not found.');
      if (resolution.mode !== 'recheck' && resolution.mode !== 'mark_failed' && resolution.mode !== 'release_missing_handle') {
        throw new InvalidOperationError('Provide a valid traffic recovery mode.');
      }
      const releasingMissingHandle = resolution.mode === 'release_missing_handle';
      const opsPort = portOverride ?? readPort;
      await refuseHidden(pool, actor, operationId, () => new OperationNotFound('Service traffic Operation not found.'));
      return transaction(pool, async client => {
        const { rows: [initial] } = await client.query<OperationRow>(
          `SELECT ${OPERATION_COLUMNS} FROM operations WHERE organization_id = $1 AND id = $2`,
          [organizationId, operationId],
        );
        if (
          !initial ||
          !isTrafficOperation(initial.operationType) ||
          (resolution.ownership !== undefined && initial.ownership !== resolution.ownership) ||
          (resolution.resourceId !== undefined && initial.resourceId !== resolution.resourceId)
        ) {
          throw new OperationNotFound('Service traffic Operation not found.');
        }
        const { service, protectedEnvironment } = await lockTrafficService(
          client, actor, initial.ownership, initial.resourceId,
        );
        const approvalName = protectedEnvironment?.name ?? initial.parameters?.confirmationEnvironmentName;
        if (typeof approvalName === 'string') {
          if (resolution.mode === 'mark_failed' && resolution.confirmationText !== approvalName) {
            throw new OperationConfirmationError(
              `Enter the exact Environment name "${approvalName}" to abandon this uncertain traffic Operation.`,
              'mismatch',
            );
          }
        }
        if (releasingMissingHandle) {
          const confirmationName = typeof approvalName === 'string' ? approvalName : service.name;
          if (resolution.confirmationText !== confirmationName) {
            throw new OperationConfirmationError(`Enter "${confirmationName}" to release the missing Cloud Run operation.`, 'mismatch');
          }
        }
        const { rows: [locked] } = await client.query<OperationRow>(
          `SELECT ${OPERATION_COLUMNS} FROM operations WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, operationId],
        );
        if (!locked || locked.status !== 'running' || locked.reconciliation?.state !== 'submission_unknown') {
          throw new OperationConfirmationError(
            'This Operation is not awaiting submission_unknown recovery.',
            'invalid_state',
          );
        }
        const params = locked.parameters ?? {};
        const projectId = String(params.projectId ?? service.projectId);
        const region = String(params.region ?? service.region);
        if (service.name !== locked.resourceName || service.cloudTargetId !== locked.cloudTargetId ||
            service.projectId !== projectId || service.region !== region) {
          throw new InvalidOperationError('The Service target changed after this Operation was requested.');
        }
        const auditCtx = {
          organizationId,
          cloudTargetId: service.cloudTargetId,
          applicationId: locked.applicationId ?? protectedEnvironment?.applicationId ?? null,
          environmentId: locked.environmentId ?? protectedEnvironment?.id ?? null,
        };

        if (!opsPort?.readServiceTrafficState) {
          throw new InvalidOperationError('Cloud Run traffic inspection is not configured.');
        }
        const desiredTraffic = params.desiredTraffic === undefined && locked.operationType === 'external_revision_rollback'
          ? [{ type: 'revision' as const, revision: parseRevisionName(params.revisionName), percent: 100 }]
          : parseServiceTrafficTargets(params.desiredTraffic);
        const { rows: [stepRow] } = await client.query<{
          data?: { prepared?: PreparedTraffic }; projectId: string | null; operationName: string | null;
        }>(
          `SELECT terminal_snapshot AS data, provider_operation_project AS "projectId",
             provider_operation_name AS "operationName" FROM operation_provider_steps
           WHERE organization_id = $1 AND operation_id = $2 AND step_key = 'service-traffic'`,
          [organizationId, operationId],
        );
        const prepared = stepRow?.data?.prepared;
        const finalTraffic = prepared?.finalTraffic ?? parseServiceTrafficTargets(params.afterTraffic ?? desiredTraffic);
        const previousTraffic = prepared?.preMutationTraffic ?? (
          params.expectedTraffic !== undefined ? parseExpectedTrafficSnapshot(params.expectedTraffic) : []
        );
        const handle = stepRow?.projectId && stepRow.operationName
          ? { projectId: stepRow.projectId, operationName: stepRow.operationName }
          : locked.reconciliation.providerOperation;
        let providerStatus: Awaited<ReturnType<NonNullable<Day2OperationsPort['pollCloudRunOperation']>>> | undefined;
        let providerMissing = false;
        if (handle && opsPort.pollCloudRunOperation) {
          try {
            providerStatus = await opsPort.pollCloudRunOperation(handle);
          } catch (error) {
            providerMissing = error instanceof CloudRunOperationNotFoundError;
          }
        }
        if (providerStatus?.done === false) {
          const nextAttemptAt = new Date(Date.now() + 5_000);
          const message = 'Cloud Run is still processing the recorded operation. Soldeck resumed checking its status.';
          await client.query(
            `UPDATE operation_provider_steps SET state = 'submitted', updated_at = clock_timestamp()
             WHERE organization_id = $1 AND operation_id = $2 AND step_key = 'service-traffic'`,
            [organizationId, operationId],
          );
          const { rows: [resumed] } = await client.query<OperationRow>(
            `UPDATE operations SET reconciliation = $3::jsonb, reconcile_after = $4
             WHERE organization_id = $1 AND id = $2 RETURNING ${OPERATION_COLUMNS}`,
            [organizationId, operationId, JSON.stringify({ state: 'polling', nextAttemptAt, message, providerOperation: handle }), nextAttemptAt],
          );
          await enqueueOperation(client, boss, organizationId, operationId, nextAttemptAt, 5);
          await appendActorAudit(client, auditCtx, 'operation_reconciliation_resumed', 'polling', { operationId, providerOperation: handle });
          return toOperationRecord(resumed);
        }

        if (resolution.mode === 'recheck') {
          if (providerStatus?.error) {
            throw new InvalidOperationError('Cloud Run reported that the recorded operation failed. Use Mark failed to record that outcome.');
          }
          const live = await opsPort.readServiceTrafficState(projectId, region, service.name);
          if (!settledServiceTrafficMatches(finalTraffic, live)) {
            const summary = live.effectiveTraffic.map(item => `${item.revision ?? item.type}:${item.percent}%`).join(', ') || 'none';
            throw new InvalidOperationError(
              `Live Cloud Run traffic (${summary}) still does not match the requested allocation in a settled, pinned configuration.`,
            );
          }
          const pause = locked.operationType !== 'service_traffic_update';
          const { rows: [control] } = await client.query<{ autoPromotePaused: boolean }>(
            `INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name,
               previous_traffic, last_verified_traffic, last_operation_id, auto_promote_paused,
               promotion_generation, paused_reason, paused_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 THEN 1 ELSE 0 END,
               CASE WHEN $8 THEN 'Service traffic rollback' END, CASE WHEN $8 THEN clock_timestamp() END)
             ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE SET
               previous_traffic = EXCLUDED.previous_traffic, last_verified_traffic = EXCLUDED.last_verified_traffic,
               last_operation_id = EXCLUDED.last_operation_id, updated_at = clock_timestamp(),
               auto_promote_paused = service_traffic_controls.auto_promote_paused OR EXCLUDED.auto_promote_paused,
               promotion_generation = service_traffic_controls.promotion_generation + EXCLUDED.promotion_generation,
               paused_reason = COALESCE(EXCLUDED.paused_reason, service_traffic_controls.paused_reason),
               paused_at = COALESCE(EXCLUDED.paused_at, service_traffic_controls.paused_at)
             RETURNING auto_promote_paused AS "autoPromotePaused"`,
            [organizationId, projectId, region, service.name, JSON.stringify(previousTraffic),
              JSON.stringify(live.effectiveTraffic), locked.id, pause],
          );
          const opResult = {
            previousTraffic,
            effectiveTraffic: live.effectiveTraffic,
            desiredTraffic: live.desiredTraffic,
            autoPromotePaused: control.autoPromotePaused,
          };
          await client.query(
            `UPDATE operation_provider_steps SET state = 'succeeded', terminal_snapshot = $3, updated_at = clock_timestamp()
             WHERE organization_id = $1 AND operation_id = $2 AND step_key = 'service-traffic'`,
            [organizationId, locked.id, JSON.stringify({ prepared, snapshot: live })],
          );
          const { rows: [updated] } = await client.query<OperationRow>(
            `UPDATE operations
             SET status = 'succeeded', result = $3, reconciliation = NULL, reconcile_after = NULL,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL, completed_at = clock_timestamp(),
                 logs = array_append(logs, $4)
             WHERE organization_id = $1 AND id = $2 RETURNING ${OPERATION_COLUMNS}`,
            [organizationId, locked.id, JSON.stringify(opResult), `Verified live Cloud Run traffic matched requested allocation (${actor.actor}).`],
          );
          await appendOperationAudit(client, auditCtx, actor.actor, 'operation_completed', 'succeeded', {
            operationId: locked.id,
            operationType: locked.operationType,
            ownership: locked.ownership,
            resourceId: locked.resourceId,
            resourceName: locked.resourceName,
            resolvedSubmissionUnknown: true,
            providerOperation: handle,
            ...opResult,
          });
          return toOperationRecord(updated);
        }

        let evidence: Record<string, unknown> | undefined = providerStatus?.done && providerStatus.error
          ? { providerError: providerStatus.error } : undefined;
        let failureReason = providerStatus?.error;
        if (!handle || releasingMissingHandle) {
          if (releasingMissingHandle && (!handle || !providerMissing ||
              (locked.reconciliation.trafficHandleNotFoundCount ?? 0) < TRAFFIC_READ_FAILURE_LIMIT)) {
            throw new InvalidOperationError('Cloud Run must repeatedly report the recorded operation as missing before it can be released.');
          }
          const live = await opsPort.readServiceTrafficState(projectId, region, service.name);
          const priorEtag = prepared?.etag ?? params.expectedEtag;
          if (!priorEtag || priorEtag !== live.etag || live.reconciling ||
              (releasingMissingHandle && live.reconciling !== false) ||
              !previousTraffic.length || !effectiveTrafficMatches(previousTraffic, live.effectiveTraffic, live.latestReadyRevision) ||
              (prepared?.preMutationDesiredTraffic &&
                !desiredTrafficConfigurationsMatch(prepared.preMutationDesiredTraffic, live.desiredTraffic)) ||
              settledServiceTrafficMatches(finalTraffic, live)) {
            throw new InvalidOperationError('Cloud Run must show the unchanged, settled traffic baseline before this operation can be marked failed.');
          }
          failureReason = releasingMissingHandle
            ? 'Cloud Run repeatedly reported the operation missing and the Service still has its pre-submission etag and traffic.'
            : 'The Service still has the pre-submission etag and traffic.';
          evidence = { etag: live.etag, desiredTraffic: live.desiredTraffic, effectiveTraffic: live.effectiveTraffic,
            ...(releasingMissingHandle && { consecutiveNotFoundCount: locked.reconciliation.trafficHandleNotFoundCount }) };
        }
        if (!evidence) {
          throw new InvalidOperationError('Cloud Run must report a terminal failure for the recorded operation before it can be marked failed.');
        }
        if (releasingMissingHandle) {
          await client.query(
            `INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name,
                auto_promote_paused, promotion_generation, paused_reason, paused_at)
             VALUES ($1, $2, $3, $4, true, 1, 'Missing Cloud Run operation released after review', clock_timestamp())
             ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE SET
                auto_promote_paused = true, promotion_generation = service_traffic_controls.promotion_generation + 1,
                paused_reason = EXCLUDED.paused_reason, paused_at = EXCLUDED.paused_at, updated_at = clock_timestamp()`,
            serviceKeys(organizationId, service),
          );
        }
        const errorMessage = `Marked failed by ${actor.actor}. ${failureReason}`;
        await client.query(
          `UPDATE operation_provider_steps SET state = 'failed', updated_at = clock_timestamp()
           WHERE organization_id = $1 AND operation_id = $2 AND step_key = 'service-traffic'`,
          [organizationId, locked.id],
        );
        const { rows: [failed] } = await client.query<OperationRow>(
          `UPDATE operations
           SET status = 'failed', error_message = $3, reconciliation = NULL, reconcile_after = NULL,
               worker_lease_token = NULL, worker_lease_expires_at = NULL, completed_at = clock_timestamp(),
               logs = array_append(logs, $3)
           WHERE organization_id = $1 AND id = $2 RETURNING ${OPERATION_COLUMNS}`,
          [organizationId, locked.id, errorMessage],
        );
        await appendOperationAudit(client, auditCtx, actor.actor, 'operation_failed', 'failed', {
          operationId: locked.id,
          operationType: locked.operationType,
          ownership: locked.ownership,
          resourceId: locked.resourceId,
          resourceName: locked.resourceName,
          resolvedSubmissionUnknown: true,
          providerOperation: handle,
          releasedMissingHandle: releasingMissingHandle,
          autoPromotePaused: releasingMissingHandle || undefined,
          evidence,
          errorMessage,
        });
        return toOperationRecord(failed);
      });
    },

    requestCandidateHealthTag(resourceId: string, deploymentId: string, enabled: boolean, input: TrafficBaselineInput) {
      if (!isUuid(deploymentId) || typeof enabled !== 'boolean' ||
          typeof input.expectedEtag !== 'string' || !input.expectedEtag.trim() || input.expectedDesiredTraffic === undefined) {
        throw new InvalidOperationError('Review the candidate and current Service traffic before changing its testing tag.');
      }
      return requestTraffic('service_traffic_update', 'managed', resourceId, input, async (_control, client) => {
        const { rows: [deployment] } = await client.query<{ revision: string }>(
          `SELECT revision_name AS revision FROM deployments WHERE organization_id = $1 AND id = $2
            AND managed_resource_id = $3 AND status = 'succeeded' AND revision_name IS NOT NULL
            AND (rollout_outcome = 'staged' OR (rollout_outcome IS NULL AND rollout_mode = 'candidate'))`,
          [organizationId, deploymentId, resourceId],
        );
        if (!deployment) throw new InvalidOperationError('Choose a successfully staged Managed Service candidate.');
        const tag = candidateHealthTag(deploymentId);
        const desired = parseExpectedTrafficSnapshot(input.expectedDesiredTraffic);
        const effective = parseExpectedTrafficSnapshot(input.expectedTraffic);
        if (!desired.length || desired.some(entry => entry.type === 'latest')) {
          throw new InvalidOperationError('Candidate testing tags require explicitly pinned Service traffic. The configured routing follows LATEST.');
        }
        const pinned = parseServiceTrafficTargets(desired);
        if (!effectiveTrafficMatches(pinned, effective)) {
          throw new InvalidOperationError('The Service traffic does not match its reviewed configured routing.');
        }
        const existingTag = pinned.find(entry => entry.tag === tag);
        if (existingTag && (existingTag.revision !== deployment.revision || existingTag.percent !== 0)) {
          throw new InvalidOperationError('This candidate testing tag is already in use. Review the live Cloud Run configuration.');
        }
        return enabled
          ? [...pinned.filter(entry => entry.tag !== tag), { type: 'revision', revision: deployment.revision, tag, percent: 0 }]
          : pinned.filter(entry => entry.tag !== tag);
      }, undefined, false);
    },
    requestServiceTrafficUpdate(ownership: OperationOwnership, resourceId: string,
      input: TrafficBaselineInput & { desiredTraffic: unknown }) {
      return requestTraffic('service_traffic_update', ownership, resourceId, input, () => parseServiceTrafficTargets(input.desiredTraffic));
    },

    async requestServiceRollback(ownership: OperationOwnership, resourceId: string, input: TrafficRollbackInput) {
      if (input.mode === 'single_revision') {
        const revisionName = parseRevisionName(input.revisionName);
        return requestTraffic('service_rollback', ownership, resourceId, input,
          () => [{ type: 'revision', revision: revisionName, percent: 100 }], revisionName);
      }
      if (input.mode === 'restore_deployment_baseline') {
        const deploymentId = input.deploymentId;
        if (ownership !== 'managed' || typeof deploymentId !== 'string' || !isUuid(deploymentId)) {
          throw new InvalidOperationError('Choose a Managed Service deployment with a recorded traffic baseline.');
        }
        return requestTraffic('service_rollback', ownership, resourceId, input, async (_control, client) => {
          const { rows: [deployment] } = await client.query<{ baseline: unknown }>(
            `SELECT service_rollout->'baseline' AS baseline FROM deployments
             WHERE organization_id = $1 AND managed_resource_id = $2 AND id = $3 AND status = 'succeeded'`,
            [organizationId, resourceId, deploymentId],
          );
          if (!deployment?.baseline) throw new InvalidOperationError('No pinned baseline is recorded for this deployment.');
          return parseServiceTrafficTargets(deployment.baseline);
        }, undefined, false);
      }
      if (input.mode !== 'restore_previous') throw new InvalidOperationError('Invalid Service rollback mode.');
      return requestTraffic('service_rollback', ownership, resourceId, input, control => {
        const previous = control.previousTraffic;
        if (!previous?.length || previous.some(entry => entry.type !== 'revision' || !entry.revision)) {
          throw new InvalidOperationError('No pinned previous traffic baseline is recorded for this Service. Choose a specific revision instead.');
        }
        if (input.expectedPreviousTraffic === undefined) {
          throw new InvalidOperationError('Provide the reviewed expectedPreviousTraffic baseline before restoring previous traffic.');
        }
        const reviewed = parseServiceTrafficTargets(input.expectedPreviousTraffic);
        const pinned = parseServiceTrafficTargets(previous);
        if (!pinnedTrafficMapsMatch(reviewed, pinned)) {
          throw new InvalidOperationError('Previous traffic changed after review. Reload and review the rollback again.');
        }
        return pinned;
      });
    },

    async triggerExternalRevisionRollback(
      externalResourceId: string,
      revisionNameInput: unknown,
      baseline: TrafficBaselineInput = {},
    ): Promise<OperationRecord> {
      const revisionName = parseRevisionName(revisionNameInput);
      return requestTraffic('external_revision_rollback', 'external', externalResourceId, baseline,
        () => [{ type: 'revision', revision: revisionName, percent: 100 }], revisionName);
    },

    async rotateExternalSecret(
      externalResourceId: string,
      secretValueInput: unknown,
      opsPort: Day2OperationsPort,
    ): Promise<OperationRecord> {
      const secretValue = parseSecretRotationValue(secretValueInput);

      const secret = await resolveResource(
        pool,
        actor,
        'external',
        externalResourceId,
        'secret',
      );
      if (secret.disconnected) {
        throw new InvalidOperationError('Connect the project before rotating an External Secret.');
      }

      // Persist redacted operation intent BEFORE calling Secret Manager so crashes still leave an audit trail
      // and plaintext NEVER enters PostgreSQL or pg-boss.
      const auditContext = {
        organizationId,
        cloudTargetId: secret.cloudTargetId,
        applicationId: null,
        environmentId: null,
      };
      const pendingOp = await transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`secret-cleanup/${secret.projectId}/${secret.name}`]);
        const locked = await resolveResource(client, actor, 'external', externalResourceId, 'secret', true);
        if (locked.projectId !== secret.projectId || locked.name !== secret.name || locked.cloudTargetId !== secret.cloudTargetId) {
          throw new OperationConfirmationError('Secret target changed. Refresh before retrying.', 'invalid_state');
        }
        if (locked.disconnected) throw new InvalidOperationError('Connect the project before rotating an External Secret.');
        if (await hasPhysicalOwner(client, locked)) {
          throw new OperationConfirmationError('This Secret is managed by Soldeck.', 'invalid_state');
        }
        const { rows: [row] } = await client.query<OperationRow>(
          `INSERT INTO operations (
             organization_id, operation_type, ownership, resource_id, resource_name,
             cloud_target_id, status, parameters, logs
           )
           VALUES (
             $1, 'external_secret_rotate', 'external', $2, $3, $4, 'running',
             $5::jsonb, $6
           )
           RETURNING ${OPERATION_COLUMNS}`,
          [
            organizationId,
            secret.id,
            secret.name,
            secret.cloudTargetId,
            JSON.stringify({ redacted: true }),
            [`Rotating External Secret "${secret.name}" (${secret.projectId})...`],
          ],
        );
        await appendActorAudit(client, auditContext, 'operation_requested', 'running', {
          operationId: row.id,
          operationType: 'external_secret_rotate',
          ownership: 'external',
          resourceId: secret.id,
          resourceName: secret.name,
          redacted: true,
        });
        return row;
      });

      let version: string;
      try {
        const result = await opsPort.addExternalSecretVersion({
          organizationId,
          externalResourceId: secret.id,
          nativeName: secret.name,
          projectId: secret.projectId,
          secretValue,
        });
        if (!result || typeof result.version !== 'string' || !result.version.trim()) {
          throw new Error('Secret adapter did not return a valid version.');
        }
        version = result.version.trim();
      } catch {
        // Never persist raw adapter error text, which could echo escaped or multiline secret values.
        const safeErrorMessage = 'Failed to add new Secret version.';
        await transaction(pool, async client => {
          await client.query(
            `UPDATE operations
             SET status = 'failed',
                 logs = array_append(logs, $3),
                 error_message = $4,
                 completed_at = clock_timestamp()
             WHERE organization_id = $1 AND id = $2`,
            [
              organizationId,
              pendingOp.id,
              `Failed to add new Secret version to External Secret "${secret.name}".`,
              safeErrorMessage,
            ],
          );
          await appendActorAudit(client, auditContext, 'operation_failed', 'failed', {
            operationId: pendingOp.id,
            operationType: 'external_secret_rotate',
            ownership: 'external',
            resourceId: secret.id,
            resourceName: secret.name,
            errorMessage: safeErrorMessage,
          });
        });
        throw new InvalidOperationError(safeErrorMessage);
      }

      return transaction(pool, async client => {
        const redactedResult = { version };
        const logs = [
          `Added new Secret version "${version}" to External Secret "${secret.name}" (${secret.projectId}).`,
        ];

        const { rows: [row] } = await client.query<OperationRow>(
          `UPDATE operations
           SET status = 'succeeded',
               logs = $3,
               result = $4::jsonb,
               completed_at = clock_timestamp()
           WHERE organization_id = $1 AND id = $2
           RETURNING ${OPERATION_COLUMNS}`,
          [organizationId, pendingOp.id, logs, JSON.stringify(redactedResult)],
        );

        await appendActorAudit(
          client,
          auditContext,
          'operation_completed',
          'succeeded',
          {
            operationId: row.id,
            operationType: 'external_secret_rotate',
            ownership: 'external',
            resourceId: secret.id,
            resourceName: secret.name,
            version,
          },
        );

        return toOperationRecord(row);
      });
    },

    /**
     * `options.projectOfEnvironment`: only Operations in the project (Cloud Target) this Environment
     * belongs to, whatever their own Environment. Set by the workspace snapshot, never from a request
     * parameter; an Environment that names nothing gives an empty list.
     */
    async listOperations(rawFilters?: unknown, options: { projectOfEnvironment?: string } = {}): Promise<OperationRecord[]> {
      const filters = parseOperationFilters(
        (rawFilters as Record<string, unknown> | URLSearchParams | undefined) ?? {},
      );
      // Operations in projects the signed-in account cannot reach are left out (project-reach.ts).
      const conditions: string[] = ['organization_id = $1', 'NOT (cloud_target_id = ANY($2::uuid[]))'];
      const values: unknown[] = [organizationId, hiddenTargetsOf(actor)];

      if (options.projectOfEnvironment !== undefined) {
        if (!isUuid(options.projectOfEnvironment)) return [];
        values.push(options.projectOfEnvironment);
        conditions.push(`cloud_target_id = (SELECT e.cloud_target_id FROM environments e
          WHERE e.organization_id = $1 AND e.id = $${values.length})`);
      }

      if (filters.operationType) {
        values.push(filters.operationType);
        conditions.push(`operation_type = $${values.length}`);
      }
      if (filters.ownership) {
        values.push(filters.ownership);
        conditions.push(`ownership = $${values.length}`);
      }
      if (filters.resourceId) {
        values.push(filters.resourceId);
        conditions.push(`resource_id = $${values.length}`);
      }
      if (filters.environmentId) {
        values.push(filters.environmentId);
        conditions.push(`environment_id = $${values.length}`);
      }
      if (filters.status) {
        values.push(filters.status);
        conditions.push(`status = $${values.length}`);
      }

      const limit = filters.limit ?? 100;
      values.push(limit);

      const { rows } = await pool.query<OperationRow>(
        `SELECT ${OPERATION_COLUMNS}, ${TRANSFER_CLEANUP_COLUMN}
         FROM operations
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC, id DESC
         LIMIT $${values.length}`,
        values,
      );
      return rows.map(toOperationRecord);
    },

    async getOperation(operationId: string): Promise<OperationRecord> {
      if (!isUuid(operationId)) {
        throw new OperationNotFound('Operation not found.');
      }
      await refuseHidden(pool, actor, operationId, () => new OperationNotFound('Operation not found.'));
      const { rows: [row] } = await pool.query<OperationRow>(
        `SELECT ${OPERATION_COLUMNS}, ${TRANSFER_CLEANUP_COLUMN}
         FROM operations
         WHERE organization_id = $1 AND id = $2`,
        [organizationId, operationId],
      );
      if (!row) {
        throw new OperationNotFound('Operation not found.');
      }
      return toOperationRecord(row);
    },
  };
}

function errorMessageOf(error: unknown, fallback: string): string {
  // The install-conflict guard trigger's raw error reads "install_conflict": record the refusal sentence instead.
  const refusal = installConflictFromDatabaseError(error);
  if (refusal) return refusal.message;
  return error instanceof Error && error.message ? error.message : fallback;
}

type PreparedTraffic = Awaited<ReturnType<Parameters<DurableServiceTrafficExecutionContext['runCloudRunTrafficStep']>[1]['prepare']>>;

function createTrafficExecutionContext(
  pool: Pool, opsPort: Day2OperationsPort, operation: OperationRecord, leaseToken: string,
): DurableServiceTrafficExecutionContext {
  const { id, organizationId, ownership, resourceId } = operation;
  const fence = (client: PoolClient) => lockOperationLease(client, organizationId, id, leaseToken);
  const verifyAdmission = async (client: PoolClient) => {
    const { service, environmentIds, protectedEnvironment } = await lockTrafficService(client, organizationId, ownership, resourceId);
    assertTrafficIdentity(operation, operation.parameters, service, protectedEnvironment);
    await assertTrafficAvailable(client, organizationId, service, environmentIds, { operationId: id });
    return { service, protectedEnvironment };
  };

  return {
    async runCloudRunTrafficStep(stepKey, step) {
      const keys = [organizationId, id, stepKey];
      const { rows: [existing] } = await pool.query<{
        state: string;
        projectId: string | null;
        operationName: string | null;
        data: { prepared: PreparedTraffic; snapshot?: LiveServiceTrafficSnapshot; error?: string };
      }>(
        `SELECT state, provider_operation_project AS "projectId", provider_operation_name AS "operationName",
           terminal_snapshot AS data FROM operation_provider_steps
         WHERE (organization_id, operation_id, step_key) = ($1, $2, $3)`, keys,
      );
      const save = async (
        client: PoolClient, state: string, data: { prepared: PreparedTraffic; snapshot?: LiveServiceTrafficSnapshot; error?: string },
      ) => {
        await client.query(`UPDATE operation_provider_steps SET state = $4, terminal_snapshot = $5, updated_at = clock_timestamp()
          WHERE (organization_id, operation_id, step_key) = ($1, $2, $3)`, [...keys, state, JSON.stringify(data)]);
      };

      if (existing?.state === 'failed') throw new InvalidOperationError(existing.data.error ?? 'Cloud Run traffic operation failed.');
      if (existing?.state === 'succeeded' && existing.data.snapshot &&
          settledServiceTrafficMatches(existing.data.prepared.finalTraffic, existing.data.snapshot)) {
        return { previousTraffic: existing.data.prepared.preMutationTraffic, snapshot: existing.data.snapshot };
      }

      let prepared: PreparedTraffic;
      let handle: CloudRunOperationHandle | undefined;
      if (existing) {
        prepared = existing.data.prepared;
        if (existing.state === 'submission_unknown' && existing.data.error) {
          throw new OperationSubmissionUnknownError(existing.data.error);
        }
        if (existing.projectId && existing.operationName) {
          handle = { projectId: existing.projectId, operationName: existing.operationName };
        }
      } else {
        prepared = await transaction(pool, async client => {
          const { protectedEnvironment } = await verifyAdmission(client);
          await fence(client);
          if (protectedEnvironment && !operation.confirmedAt) {
            throw new InvalidOperationError('This Environment became protected after the request. Request the traffic Operation again to confirm it.');
          }
          const prepared = await step.prepare();
          if (operation.parameters.expectedEtag !== undefined && operation.parameters.afterTraffic !== undefined &&
              !pinnedTrafficMapsMatch(parseServiceTrafficTargets(operation.parameters.afterTraffic), prepared.finalTraffic)) {
            throw new InvalidOperationError('The proposed routing changed after review. Reload and review the traffic again.');
          }
          await client.query(`INSERT INTO operation_provider_steps
            (organization_id, operation_id, step_key, attempt_id, state, submission_started_at, terminal_snapshot)
            VALUES ($1, $2, $3, $4, 'submitting', clock_timestamp(), $5)`,
          [...keys, leaseToken, JSON.stringify({ prepared })]);
          return prepared;
        });

        const submission = await transaction(pool, async client => {
          // Hold the canonical lock through PATCH so opt-in changes serialize with submission.
          try {
            const { protectedEnvironment } = await verifyAdmission(client);
            if (protectedEnvironment && !operation.confirmedAt) {
              throw new InvalidOperationError('This Environment became protected after the request. Request the traffic Operation again to confirm it.');
            }
          } catch (error) {
            if (!(error instanceof InvalidOperationError || error instanceof AuthorizationError || error instanceof OperationNotFound)) throw error;
            await fence(client);
            await save(client, 'failed', { prepared, error: error.message });
            return { error };
          }
          await fence(client);
          let submitted: CloudRunOperationHandle;
          try {
            submitted = await step.submit(prepared);
          } catch (error) {
            if (error instanceof InvalidOperationError) {
              await save(client, 'failed', { prepared, error: error.message });
              return { error };
            }
            await save(client, 'submission_unknown', { prepared });
            return { error: new OperationDeferredError('Checking live traffic after an interrupted Cloud Run submission.', { state: 'postprocessing' }) };
          }
          await client.query(`UPDATE operation_provider_steps SET state = 'submitted', provider_operation_project = $4,
            provider_operation_name = $5, provider_submitted_at = clock_timestamp(), updated_at = clock_timestamp()
            WHERE (organization_id, operation_id, step_key) = ($1, $2, $3)`, [...keys, submitted.projectId, submitted.operationName]);
          return { handle: submitted };
        });
        if (submission.error) throw submission.error;
        handle = submission.handle;
      }

      const finishStep = (state: string, data: { snapshot?: LiveServiceTrafficSnapshot; error?: string }) =>
        transaction(pool, async client => {
          await fence(client);
          await save(client, state, { prepared, ...data });
        });
      if (handle) {
        let polled;
        try {
          polled = await opsPort.pollCloudRunOperation!(handle);
        } catch (error) {
          throw new OperationDeferredError('Cloud Run operation status could not be read.', {
            providerOperation: handle,
            trafficReadFailure: error instanceof CloudRunOperationNotFoundError ? 'not_found' : 'unavailable',
          });
        }
        if (!polled.done) throw new OperationDeferredError('Cloud Run operation is still running.', { providerOperation: handle });
        if (polled.error) {
          await finishStep('failed', { error: polled.error });
          throw new InvalidOperationError(polled.error);
        }
      }

      let snapshot: LiveServiceTrafficSnapshot;
      try {
        if (handle) {
          snapshot = await step.verifySettled(prepared);
        } else {
          snapshot = await opsPort.readServiceTrafficState!(
            String(operation.parameters.projectId), String(operation.parameters.region), operation.resourceName,
          );
        }
        if (snapshot.reconciling) {
          throw new OperationDeferredError('Cloud Run Service is still reconciling.', { state: 'postprocessing' });
        }
        if (!settledServiceTrafficMatches(prepared.finalTraffic, snapshot)) {
          throw new InvalidOperationError('Live traffic differs from the requested settled, pinned allocation.');
        }
      } catch (error) {
        if (error instanceof OperationDeferredError) {
          throw new OperationDeferredError(error.message, { state: 'postprocessing', providerOperation: handle });
        }
        if (!(error instanceof InvalidOperationError)) {
          throw new OperationDeferredError('Cloud Run traffic could not be read.', {
            state: 'postprocessing', providerOperation: handle, trafficReadFailure: 'unavailable',
          });
        }
        if (!handle) {
          const message = 'Cloud Run submission outcome is unknown. Live traffic differs from the requested allocation. Review traffic before retrying.';
          await finishStep('submission_unknown', { error: message });
          throw new OperationSubmissionUnknownError(message);
        }
        await finishStep('failed', { error: error.message });
        throw error;
      }
      await finishStep('succeeded', { snapshot });
      return { previousTraffic: prepared.preMutationTraffic, snapshot };
    },
  };
}

/**
 * True when operation `o` has a job that will still run: one waiting, or one running whose worker is
 * alive. An operation has one job at a time; the sweep adds one only where this is false.
 */
const operationHasLiveJob = `EXISTS (
  SELECT 1 FROM pgboss.job j WHERE j.name = $1
    AND j.data->>'organizationId' = o.organization_id::text AND j.data->>'operationId' = o.id::text
    AND (j.state IN ('created', 'retry') OR
      (j.state = 'active' AND j.started_on + j.expire_seconds * interval '1 second' > clock_timestamp()
        AND NOT (o.status = 'running' AND o.worker_lease_token IS NOT NULL
          AND o.worker_lease_expires_at <= clock_timestamp())))
)`;

export async function reconcileOperations(pool: Pool, boss: PgBoss): Promise<void> {
  await transaction(pool, async client => {
    const { rows } = await client.query<{
      organizationId: string; id: string; resourceName: string; parameters: Record<string, unknown>; liveJob: boolean;
    }>(`
      SELECT o.organization_id AS "organizationId", o.id, o.resource_name AS "resourceName", o.parameters,
        ${operationHasLiveJob} AS "liveJob"
      FROM operations o
      WHERE o.status IN ('queued', 'running')
        AND (o.worker_lease_token IS NULL OR o.worker_lease_expires_at <= clock_timestamp())
        AND (o.reconcile_after IS NULL OR o.reconcile_after <= clock_timestamp())
        AND (o.reconciliation->>'state' IS DISTINCT FROM 'submission_unknown' OR EXISTS (
          SELECT 1 FROM operation_provider_steps s
          WHERE s.organization_id = o.organization_id AND s.operation_id = o.id AND s.state = 'submitted'
        ))
        AND (EXISTS (
          SELECT 1 FROM operation_provider_steps s
          WHERE s.organization_id = o.organization_id AND s.operation_id = o.id
            AND s.state = 'submitting' AND s.provider_operation_name IS NULL
        ) OR NOT ${operationHasLiveJob})
      ORDER BY o.reconcile_after NULLS FIRST, o.created_at
      LIMIT 100 FOR UPDATE OF o SKIP LOCKED
    `, [DAY2_OPERATION_QUEUE]);
    for (const row of rows) {
      const { rows: [unknown] } = await client.query<{ startedAt: Date }>(`
        UPDATE operation_provider_steps SET state = 'submission_unknown', updated_at = clock_timestamp()
        WHERE organization_id = $1 AND operation_id = $2 AND state IN ('submitting', 'submission_unknown')
          AND provider_operation_name IS NULL
          AND EXISTS (SELECT 1 FROM operations o WHERE (o.organization_id, o.id) = ($1, $2)
            AND o.operation_type NOT IN ${trafficOperationTypes})
        RETURNING submission_started_at AS "startedAt"
      `, [row.organizationId, row.id]);
      if (unknown) {
        const message = operationSubmissionUnknownMessage(String(row.parameters?.targetInstanceName ?? row.resourceName),
          toIsoString(unknown.startedAt));
        await client.query(`
          UPDATE operations SET reconciliation = $3::jsonb, reconcile_after = NULL,
            worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2
        `, [row.organizationId, row.id, JSON.stringify({ state: 'submission_unknown', nextAttemptAt: null, message })]);
      } else if (!row.liveJob) {
        // A traffic change cut off mid-submission is resolved by its job; one that already has a
        // job waiting (the worker signed out, or the project out of reach) gets no second one.
        await enqueueOperation(client, boss, row.organizationId, row.id);
      }
    }
  });
}

export async function runOperationsWorker(
  pool: Pool,
  boss: PgBoss,
  opsPort: Day2OperationsPort,
  bucketsPort?: BucketsPort,
  stateStorage?: StateStoragePort,
  resourceDeletionPort?: GoogleResourceDeletionPort,
) {
  await ensureOperationsQueue(boss);

  await boss.createQueue(OPERATIONS_RECONCILIATION_QUEUE);
  await boss.schedule(OPERATIONS_RECONCILIATION_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, OPERATIONS_RECONCILIATION_QUEUE, async () => {
    await reconcileOperations(pool, boss);
    await cleanupTransferGrants(pool, opsPort);
  });

  return boss.work<Day2OperationJobPayload>(
    DAY2_OPERATION_QUEUE,
    { pollingIntervalSeconds: 1 },
    async ([job]) => {
      if (!job) return;
      const { organizationId, operationId } = job.data;
      const leaseToken = randomUUID();
      const lease = [organizationId, operationId, leaseToken];

      const claimed = await transaction(pool, async client => {
        // Take Environment locks before the Operation row when the confirmation gate can run.
        const { rows: [initial] } = await client.query<OperationRow & { hasSteps: boolean }>(
          `SELECT ${OPERATION_COLUMNS}, EXISTS (
             SELECT 1 FROM operation_provider_steps s WHERE s.organization_id = $1 AND s.operation_id = $2
           ) AS "hasSteps"
           FROM operations WHERE organization_id = $1 AND id = $2 AND status IN ('queued', 'running')`,
          [organizationId, operationId],
        );
        if (!initial) return null;
        const mayRequireConfirmation = requiresDatabaseConfirmation(initial.operationType) &&
          !initial.confirmedAt && !initial.hasSteps;
        if (mayRequireConfirmation) {
          const ids = [initial.environmentId, initial.parameters?.sourceEnvironmentId].filter(
            (id): id is string => typeof id === 'string',
          );
          await client.query(
            'SELECT id FROM environments WHERE organization_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
            [organizationId, [...new Set(ids)]],
          );
        }
        const { rows: [op] } = await client.query<OperationRow & { hasSteps: boolean }>(
          `SELECT ${OPERATION_COLUMNS}, EXISTS (
             SELECT 1 FROM operation_provider_steps s WHERE s.organization_id = $1 AND s.operation_id = $2
           ) AS "hasSteps"
           FROM operations o WHERE organization_id = $1 AND id = $2 AND status IN ('queued', 'running')
             AND (worker_lease_token IS NULL OR worker_lease_expires_at <= clock_timestamp())
             AND (reconcile_after IS NULL OR reconcile_after <= clock_timestamp())
             AND (reconciliation->>'state' IS DISTINCT FROM 'submission_unknown' OR EXISTS (
               SELECT 1 FROM operation_provider_steps s WHERE s.organization_id = $1 AND s.operation_id = $2
                 AND s.state = 'submitted'
             ))
           FOR UPDATE`,
          [organizationId, operationId],
        );
        if (!op) return null;

        if (mayRequireConfirmation && !op.confirmedAt && !op.hasSteps) {
          const ids = [op.environmentId, op.parameters?.sourceEnvironmentId].filter(
            (id): id is string => typeof id === 'string',
          );
          const { rows: [env] } = await client.query<{ id: string; name: string }>(
            `SELECT id, name FROM environments
             WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND protection_tier = 'protected'
             ORDER BY (id = $3::uuid), id`,
            [organizationId, ids, op.environmentId],
          );
          if (env) {
            await client.query(
              `UPDATE operations SET status = 'awaiting_confirmation', confirmation_token = gen_random_uuid(),
                 parameters = parameters || $3::jsonb, worker_lease_token = NULL,
                 worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
               WHERE organization_id = $1 AND id = $2`,
              [organizationId, operationId, JSON.stringify(op.operationType === 'db_clone'
                ? { confirmationEnvironmentId: env.id, confirmationEnvironmentName: env.name } : {})],
            );
            return null;
          }
        }

        const { rows: [running] } = await client.query<OperationRow>(
          `UPDATE operations SET status = 'running', worker_lease_token = $3,
             worker_lease_expires_at = clock_timestamp() + interval '120 seconds'
           WHERE organization_id = $1 AND id = $2
           RETURNING ${OPERATION_COLUMNS}`, lease,
        );
        return { ...toOperationRecord(running), hasSteps: op.hasSteps };
      });

      if (!claimed) return;
      // Worker-side gate for every external operation not yet submitted: a resource another Soldeck
      // install manages is never changed, whatever was admitted. Bucket operations check this (and
      // the live labels) themselves before each deletion.
      // Deleting one from Google is the user's call: it was asked about the other install when admitted.
      if (claimed.ownership === 'external' && !claimed.hasSteps && !isBucketOperation(claimed) &&
          !isExternalResourceDeleteOperation(claimed) &&
          !isStateMoveOperation(claimed) && await isForeignInstallExternal(pool, organizationId, claimed.resourceId)) {
        await transaction(pool, async client => {
          await lockOperationLease(client, organizationId, operationId, leaseToken);
          await client.query(`UPDATE operations SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
              worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
            WHERE organization_id = $1 AND id = $2`, [organizationId, operationId, FOREIGN_INSTALL_REFUSAL]);
          await appendOperationAudit(client, {
            organizationId, cloudTargetId: claimed.cloudTargetId, applicationId: claimed.applicationId,
            environmentId: claimed.environmentId,
          }, 'operations worker', 'operation_failed', 'failed', {
            operationId, operationType: claimed.operationType, ownership: claimed.ownership,
            resourceId: claimed.resourceId, resourceName: claimed.resourceName, errorMessage: FOREIGN_INSTALL_REFUSAL,
          });
        });
        return;
      }
      // Worker-side gate for every operation on an environment's resources: an environment from a
      // copy of another install's database is changed only when the user accepted that warning.
      const installConflict = !claimed.hasSteps && claimed.environmentId
        ? await unconfirmedInstallConflict(pool, organizationId, claimed.environmentId,
          await operationConfirmedOverrides(pool, organizationId, operationId)) : null;
      if (installConflict) {
        await transaction(pool, async client => {
          await lockOperationLease(client, organizationId, operationId, leaseToken);
          await client.query(`UPDATE operations SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
              worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
            WHERE organization_id = $1 AND id = $2`, [organizationId, operationId, installConflict.reason]);
          await appendOperationAudit(client, {
            organizationId, cloudTargetId: claimed.cloudTargetId, applicationId: claimed.applicationId,
            environmentId: claimed.environmentId,
          }, 'operations worker', 'operation_failed', 'failed', {
            operationId, operationType: claimed.operationType, ownership: claimed.ownership,
            resourceId: claimed.resourceId, resourceName: claimed.resourceName, errorMessage: installConflict.reason,
          });
        });
        return;
      }
      if (isBucketOperation(claimed)) {
        return runBucketOperation(pool, boss, bucketsPort, claimed, leaseToken, enqueueOperation);
      }
      if (isExternalResourceDeleteOperation(claimed)) {
        return runExternalResourceDeleteOperation(pool, resourceDeletionPort, claimed, leaseToken);
      }
      if (isStateMoveOperation(claimed)) {
        return runStateMoveOperation(pool, stateStorage, claimed, leaseToken);
      }

      const heartbeat = setInterval(() => {
        void pool.query(`UPDATE operations SET worker_lease_expires_at = clock_timestamp() + interval '120 seconds'
          WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
            AND worker_lease_expires_at > clock_timestamp() AND status = 'running'`, lease)
          .catch(() => {}); // The next fenced write detects an expired or replaced lease.
      }, 30_000);
      heartbeat.unref();

      const finalize = (run: (client: PoolClient) => Promise<void>) => transaction(pool, async client => {
        await lockOperationLease(client, organizationId, operationId, leaseToken);
        await run(client);
        await client.query(`UPDATE operations SET worker_lease_token = NULL, worker_lease_expires_at = NULL,
          reconciliation = CASE WHEN status = 'failed' AND reconciliation->>'state' = 'submission_unknown'
            THEN reconciliation END, reconcile_after = NULL
          WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, lease);
      });

      const context = createDurableDatabaseExecutionContext(
        pool, opsPort, organizationId, operationId, leaseToken,
        claimed.operationType === 'db_clone' ? async client => {
          const initial = await readOperationCloneTargets(client, claimed);
          await lockDatabaseTargets(client, organizationId, [initial.source, initial.destination]);
          return async () => {
            const targets = await readOperationCloneTargets(client, claimed);
            assertSameCloneTargets(initial, claimed.parameters);
            assertSameCloneTargets(targets, claimed.parameters);
            await validateCloneTargets(client, organizationId, targets, { operationId });
          };
        } : claimed.operationType === 'db_backup_delete' ? async client => {
          const initial = await resolveResource(client, organizationId, claimed.ownership, claimed.resourceId, 'database');
          await lockDatabaseTargets(client, organizationId, [initial]);
          return async () => {
            const current = await resolveResource(client, organizationId, claimed.ownership, claimed.resourceId, 'database');
            if (current.disconnected || current.name !== claimed.resourceName || current.projectId !== claimed.parameters.projectId ||
                current.environmentId !== claimed.environmentId ||
                (current.protectionTier === 'protected' && !claimed.confirmedAt)) {
              throw new InvalidOperationError('The Database or its project changed before the backup could be deleted.');
            }
            await checkDatabaseAvailable(client, organizationId, current, { operationId });
          };
        } : claimed.operationType === 'db_promote_replica' ? async client => {
          const target = await resolveResource(client, organizationId, claimed.ownership, claimed.resourceId, 'database');
          const master = String(claimed.parameters.masterInstanceName ?? '');
          const database = await resolvePromotionEnvironment(client, organizationId, target, master);
          await lockDatabaseTargets(client, organizationId, [database]);
          return async () => {
            const target = await resolveResource(client, organizationId, claimed.ownership, claimed.resourceId, 'database');
            await assertReplicaIsExternal(client, target);
            const current = await resolvePromotionEnvironment(client, organizationId, target, master);
            if (current.disconnected || current.name !== claimed.resourceName || current.projectId !== claimed.parameters.projectId ||
                current.environmentId !== claimed.environmentId ||
                (current.protectionTier === 'protected' && !claimed.confirmedAt)) {
              throw new InvalidOperationError('The Database or its project changed before promotion.');
            }
            await checkDatabaseAvailable(client, organizationId, current, { operationId });
          };
        } : undefined,
      );

      const auditContext = {
        organizationId: claimed.organizationId,
        cloudTargetId: claimed.cloudTargetId,
        applicationId: claimed.applicationId,
        environmentId: claimed.environmentId,
      };

      const params = claimed.parameters;

      try {
        if (claimed.operationType === 'job_run') {
          const result = await opsPort.runJob({
            operationId: claimed.id,
            organizationId: claimed.organizationId,
            ownership: claimed.ownership,
            resourceId: claimed.resourceId,
            nativeName: claimed.resourceName,
            projectId: String(params.projectId ?? ''),
            region: String(params.region ?? ''),
            args: Array.isArray(params.args) ? params.args.map(String) : [],
          });

          const succeeded = result.exitCode === 0;
          const errorMessage = succeeded
            ? null
            : `Job "${claimed.resourceName}" exited with status code ${result.exitCode}.`;

          await finalize(async client => {
            await client.query(
              `UPDATE operations
               SET status = $3,
                   logs = $4,
                   exit_code = $5,
                   result = $6::jsonb,
                   error_message = $7,
                   completed_at = clock_timestamp()
               WHERE organization_id = $1 AND id = $2`,
              [
                organizationId,
                claimed.id,
                succeeded ? 'succeeded' : 'failed',
                result.logs,
                result.exitCode,
                JSON.stringify({
                  exitCode: result.exitCode,
                  ...(result.executionName ? { executionName: result.executionName } : {}),
                }),
                errorMessage,
              ],
            );

            await appendOperationAudit(
              client,
              auditContext,
              'operations worker',
              succeeded ? 'operation_completed' : 'operation_failed',
              succeeded ? 'succeeded' : 'failed',
              {
                operationId: claimed.id,
                operationType: claimed.operationType,
                ownership: claimed.ownership,
                resourceId: claimed.resourceId,
                resourceName: claimed.resourceName,
                exitCode: result.exitCode,
                ...(result.executionName ? { executionName: result.executionName } : {}),
                ...(errorMessage ? { errorMessage } : {}),
              },
            );
          });
          return;
        }

        if (!claimed.hasSteps && claimed.operationType !== 'db_promote_replica' && (isDatabaseOperation(claimed.operationType) || claimed.operationType === 'db_backup' ||
            claimed.operationType === 'db_backup_delete' || claimed.operationType === 'db_restore')) {
          const database = await resolveResource(pool, organizationId, claimed.ownership, claimed.resourceId, 'database');
          if (database.disconnected || database.projectId !== params.projectId ||
              database.name !== claimed.resourceName || database.environmentId !== claimed.environmentId) {
            throw new InvalidOperationError('The Database or its project changed before execution.');
          }
          if (claimed.environmentId) {
            await reconcileOrphanedRollbacks(pool, organizationId, claimed.environmentId);
            const { rowCount: locked } = await pool.query(
              `SELECT 1 FROM structural_changes
                 WHERE organization_id = $1 AND environment_id = $2
                   AND status IN ('planning','awaiting_confirmation','applying','recovery_required')
               UNION ALL
               SELECT 1 FROM deployments
                 WHERE organization_id = $1 AND environment_id = $2
                   AND status IN ('queued','building','migrating','rolling_out')
               LIMIT 1`,
              [organizationId, claimed.environmentId],
            );
            if (locked) throw activeDatabaseConflict();
          }
        }

        if (isDatabaseOperation(claimed.operationType)) {
          const operationType = claimed.operationType;
          const action = operationType === 'db_import' || operationType === 'db_export'
            ? { operationType, ...parseDatabaseTransferParameters(params) }
            : operationType === 'db_promote_replica'
              ? { operationType, masterInstanceName: String(params.masterInstanceName ?? '') }
              : { operationType };
          const result = await opsPort.executeDatabaseOperation({
            operationId: claimed.id,
            organizationId: claimed.organizationId,
            ownership: claimed.ownership,
            databaseId: claimed.resourceId,
            nativeName: claimed.resourceName,
            projectId: String(params.projectId ?? ''),
            region: String(params.region ?? ''),
            ...action,
          }, context);

          await finalize(async client => {
            await client.query(
              `UPDATE operations
               SET status = 'succeeded', logs = $3, completed_at = clock_timestamp()
               WHERE organization_id = $1 AND id = $2`,
              [organizationId, claimed.id, result.logs],
            );
            await appendOperationAudit(client, auditContext, 'operations worker', 'operation_completed', 'succeeded', {
              operationId: claimed.id,
              operationType,
              ownership: claimed.ownership,
              resourceId: claimed.resourceId,
              resourceName: claimed.resourceName,
            });
          });
          return;
        }

        if (claimed.operationType === 'db_backup') {
          const result = await opsPort.createDatabaseBackup({
            operationId: claimed.id,
            organizationId: claimed.organizationId,
            ownership: claimed.ownership,
            databaseId: claimed.resourceId,
            nativeName: claimed.resourceName,
            projectId: String(params.projectId ?? ''),
            region: String(params.region ?? ''),
          }, context);

          await finalize(async client => {
            const { rows: [backupRow] } = await client.query<BackupRow>(
              `INSERT INTO database_backups (
                 organization_id, ownership, database_id, database_name,
                 cloud_target_id, environment_id, operation_id,
                 external_backup_id, status, size_bytes, completed_at, source_project_id
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'succeeded', $9, clock_timestamp(), $10)
               RETURNING ${BACKUP_COLUMNS}`,
              [
                organizationId,
                claimed.ownership,
                claimed.resourceId,
                claimed.resourceName,
                claimed.cloudTargetId,
                claimed.environmentId,
                claimed.id,
                result.externalBackupId,
                result.sizeBytes,
                params.projectId,
              ],
            );

            const opResult = {
              backupId: backupRow.id,
              externalBackupId: result.externalBackupId,
              sizeBytes: result.sizeBytes,
            };

            await client.query(
              `UPDATE operations
               SET status = 'succeeded',
                   logs = $3,
                   result = $4::jsonb,
                   completed_at = clock_timestamp()
               WHERE organization_id = $1 AND id = $2`,
              [organizationId, claimed.id, result.logs, JSON.stringify(opResult)],
            );

            await appendOperationAudit(
              client,
              auditContext,
              'operations worker',
              'operation_completed',
              'succeeded',
              {
                operationId: claimed.id,
                operationType: claimed.operationType,
                ownership: claimed.ownership,
                resourceId: claimed.resourceId,
                resourceName: claimed.resourceName,
                ...opResult,
              },
            );
          });
          return;
        }

        if (claimed.operationType === 'db_backup_delete') {
          const externalBackupId = String(params.externalBackupId ?? '');
          const projectId = String(params.projectId ?? '');
          if (!/^[1-9][0-9]*$/.test(externalBackupId)) {
            throw new InvalidOperationError('The backup delete Operation has no valid Cloud SQL backup ID.');
          }
          // The adapter reads the backup run right before DELETE and refuses anything that is not ON_DEMAND.
          const result = await opsPort.deleteDatabaseBackup({
            operationId: claimed.id,
            organizationId: claimed.organizationId,
            ownership: claimed.ownership,
            databaseId: claimed.resourceId,
            nativeName: claimed.resourceName,
            projectId,
            externalBackupId,
          }, context);

          await finalize(async client => {
            // Recorded history must not keep offering a backup that Cloud SQL no longer has.
            const removed = await client.query(
              `DELETE FROM database_backups
               WHERE organization_id = $1 AND external_backup_id = $2 AND database_name = $3
                 AND (source_project_id = $4 OR (source_project_id IS NULL AND cloud_target_id = $5))`,
              [organizationId, externalBackupId, claimed.resourceName, projectId, claimed.cloudTargetId],
            );
            const opResult = {
              externalBackupId,
              alreadyDeleted: result.alreadyDeleted,
              removedRecordedBackups: removed.rowCount ?? 0,
            };
            await client.query(
              `UPDATE operations
               SET status = 'succeeded', logs = $3, result = $4::jsonb, completed_at = clock_timestamp()
               WHERE organization_id = $1 AND id = $2`,
              [organizationId, claimed.id, result.logs, JSON.stringify(opResult)],
            );
            await appendOperationAudit(client, auditContext, 'operations worker', 'operation_completed', 'succeeded', {
              operationId: claimed.id,
              operationType: claimed.operationType,
              ownership: claimed.ownership,
              resourceId: claimed.resourceId,
              resourceName: claimed.resourceName,
              ...opResult,
            });
          });
          return;
        }

        if (claimed.operationType === 'db_restore') {
          const backupId = String(params.backupId ?? '');
          const externalBackupId = String(params.externalBackupId ?? '');
          let sourceProjectId = typeof params.sourceProjectId === 'string' ? params.sourceProjectId : '';
          let sourceNativeName = typeof params.sourceNativeName === 'string' ? params.sourceNativeName : '';
          if (!sourceProjectId.trim() || !sourceNativeName.trim()) {
            const backup = await findRecordedBackup(pool, organizationId, backupId);
            if (!backup?.sourceProjectId?.trim() || !backup.databaseName.trim() ||
                backup.status !== 'succeeded' || backup.cloudTargetId !== claimed.cloudTargetId ||
                backup.externalBackupId !== externalBackupId) {
              throw new InvalidOperationError(MISSING_BACKUP_PROVENANCE);
            }
            sourceProjectId = backup.sourceProjectId;
            sourceNativeName = backup.databaseName;
          }

          const result = await opsPort.restoreDatabaseBackup({
            operationId: claimed.id,
            organizationId: claimed.organizationId,
            targetEnvironmentId: claimed.environmentId ?? '',
            targetEnvironmentName: claimed.targetEnvironmentName ?? '',
            targetDatabaseId: claimed.resourceId,
            targetNativeName: claimed.resourceName,
            projectId: String(params.projectId ?? ''),
            region: String(params.region ?? ''),
            backupId,
            externalBackupId,
            sourceProjectId,
            sourceNativeName,
          }, context);

          const opResult = {
            backupId,
            externalBackupId,
            sourceProjectId,
            sourceNativeName,
            restoredAt: result.restoredAt ?? new Date().toISOString(),
          };

          await finalize(async client => {
            await client.query(
              `UPDATE operations
               SET status = 'succeeded',
                   logs = $3,
                   result = $4::jsonb,
                   completed_at = clock_timestamp()
               WHERE organization_id = $1 AND id = $2`,
              [organizationId, claimed.id, result.logs, JSON.stringify(opResult)],
            );

            await appendOperationAudit(
              client,
              auditContext,
              'operations worker',
              'operation_completed',
              'succeeded',
              {
                operationId: claimed.id,
                operationType: claimed.operationType,
                ownership: claimed.ownership,
                resourceId: claimed.resourceId,
                resourceName: claimed.resourceName,
                ...opResult,
              },
            );
          });
          return;
        }

        if (claimed.operationType === 'db_clone') {
          const sourceOwnership = parseOperationOwnership(params.sourceOwnership);
          const targetNativeName = parseDatabaseInstanceName(params.targetInstanceName ?? claimed.resourceName);
          const result = await opsPort.cloneDatabase({
            operationId: claimed.id,
            organizationId: claimed.organizationId,
            sourceOwnership,
            sourceDatabaseId: String(params.sourceDatabaseId ?? ''),
            sourceNativeName: String(params.sourceDatabaseName ?? ''),
            sourceProjectId: String(params.sourceProjectId ?? ''),
            sourceRegion: String(params.sourceRegion ?? ''),
            sourceEnvironmentId: typeof params.sourceEnvironmentId === 'string' ? params.sourceEnvironmentId : null,
            targetEnvironmentId: claimed.environmentId ?? '',
            targetEnvironmentName: claimed.targetEnvironmentName ?? '',
            targetDatabaseId: params.targetInstanceName ? undefined : claimed.resourceId,
            targetNativeName,
            ...(typeof params.pointInTime === 'string' ? { pointInTime: params.pointInTime } : {}),
            ...(typeof params.storageGrowthLimitGb === 'number' ? { storageGrowthLimitGb: params.storageGrowthLimitGb } : {}),
            targetProjectId: String(params.targetProjectId ?? ''),
            targetRegion: String(params.targetRegion ?? ''),
          }, context);

          const { logs: cloneLogs, ...cloneResult } = result;
          const opResult = {
            ...cloneResult,
            ...(params.pointInTime === undefined ? {} : { pointInTime: params.pointInTime }),
            sourceOwnership,
            sourceDatabaseId: String(params.sourceDatabaseId ?? ''),
            sourceDatabaseName: String(params.sourceDatabaseName ?? ''),
            sourceEnvironmentId: typeof params.sourceEnvironmentId === 'string' ? params.sourceEnvironmentId : null,
            targetEnvironmentId: claimed.environmentId,
            targetProjectId: String(params.targetProjectId ?? ''),
            targetInstanceName: targetNativeName,
          };

          await finalize(async client => {
            await client.query(
              `UPDATE operations
               SET status = 'succeeded',
                   logs = $3,
                   result = $4::jsonb,
                   completed_at = clock_timestamp()
               WHERE organization_id = $1 AND id = $2`,
              [organizationId, claimed.id, cloneLogs, JSON.stringify(opResult)],
            );

            await appendOperationAudit(
              client,
              auditContext,
              'operations worker',
              'operation_completed',
              'succeeded',
              {
                operationId: claimed.id,
                operationType: claimed.operationType,
                ownership: claimed.ownership,
                resourceId: claimed.resourceId,
                resourceName: claimed.resourceName,
                ...opResult,
              },
            );
          });
          return;
        }

        if (isTrafficOperation(claimed.operationType)) {
          if (!opsPort.updateServiceTraffic || !opsPort.pollCloudRunOperation || !opsPort.readServiceTrafficState) {
            throw new InvalidOperationError('Cloud Run traffic execution is not configured.');
          }
          const operationType = claimed.operationType;
          const desiredTraffic = params.desiredTraffic === undefined && operationType === 'external_revision_rollback'
            ? [{ type: 'revision' as const, revision: parseRevisionName(params.revisionName), percent: 100 }]
            : parseServiceTrafficTargets(params.desiredTraffic);
          const projectId = String(params.projectId ?? '');
          const region = String(params.region ?? '');
          const result = await opsPort.updateServiceTraffic({
            operationId: claimed.id, organizationId, ownership: claimed.ownership, operationType,
            resourceId: claimed.resourceId, nativeName: claimed.resourceName, projectId, region, desiredTraffic,
            expectedTraffic: params.expectedTraffic === undefined ? undefined : parseExpectedTrafficSnapshot(params.expectedTraffic),
            expectedDesiredTraffic: params.expectedDesiredTraffic === undefined ? undefined : parseExpectedTrafficSnapshot(params.expectedDesiredTraffic),
            expectedEtag: typeof params.expectedEtag === 'string' ? params.expectedEtag : undefined,
            preserveUnrelatedTags: params.preserveUnrelatedTags !== false,
          }, createTrafficExecutionContext(pool, opsPort, claimed, leaseToken));
          const pause = operationType !== 'service_traffic_update';
          await finalize(async client => {
            const { rows: [control] } = await client.query<{ autoPromotePaused: boolean }>(
              `INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name,
                 previous_traffic, last_verified_traffic, last_operation_id, auto_promote_paused,
                 promotion_generation, paused_reason, paused_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 THEN 1 ELSE 0 END,
                 CASE WHEN $8 THEN 'Service traffic rollback' END, CASE WHEN $8 THEN clock_timestamp() END)
               ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE SET
                 previous_traffic = EXCLUDED.previous_traffic, last_verified_traffic = EXCLUDED.last_verified_traffic,
                 last_operation_id = EXCLUDED.last_operation_id, updated_at = clock_timestamp(),
                 auto_promote_paused = service_traffic_controls.auto_promote_paused OR EXCLUDED.auto_promote_paused,
                 promotion_generation = service_traffic_controls.promotion_generation + EXCLUDED.promotion_generation,
                 paused_reason = COALESCE(EXCLUDED.paused_reason, service_traffic_controls.paused_reason),
                 paused_at = COALESCE(EXCLUDED.paused_at, service_traffic_controls.paused_at)
               RETURNING auto_promote_paused AS "autoPromotePaused"`,
              [organizationId, projectId, region, claimed.resourceName, JSON.stringify(result.previousTraffic),
                JSON.stringify(result.effectiveTraffic), claimed.id, pause],
            );
            const opResult = { previousTraffic: result.previousTraffic, effectiveTraffic: result.effectiveTraffic,
              desiredTraffic: result.desiredTraffic, autoPromotePaused: control.autoPromotePaused };
            await client.query(`UPDATE operations SET status = 'succeeded', logs = $3, result = $4,
                completed_at = clock_timestamp() WHERE organization_id = $1 AND id = $2`,
            [organizationId, claimed.id, result.logs, JSON.stringify(opResult)]);
            await appendOperationAudit(client, auditContext, 'operations worker', 'operation_completed', 'succeeded', {
              operationId: claimed.id, operationType, ownership: claimed.ownership, resourceId: claimed.resourceId,
              resourceName: claimed.resourceName, ...opResult,
            });
          });
          return;
        }
      } catch (error) {
        if (error instanceof OperationLeaseLostError) return;
        const trafficOperation = isTrafficOperation(claimed.operationType);
        if (trafficOperation && typeof error === 'object' && error && 'severity' in error && 'code' in error) throw error;
        if (trafficOperation && error instanceof OperationSubmissionUnknownError) {
          await transaction(pool, async client => {
            await lockOperationLease(client, organizationId, operationId, leaseToken);
            await client.query(`UPDATE operations
                SET reconciliation = $4::jsonb, reconcile_after = NULL,
                    worker_lease_token = NULL, worker_lease_expires_at = NULL
              WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [
              ...lease,
              JSON.stringify({ state: 'submission_unknown', nextAttemptAt: null, message: error.message,
                providerOperation: error.providerOperation }),
            ]);
          }).catch(writeError => {
            if (!(writeError instanceof OperationLeaseLostError)) throw writeError;
          });
          return;
        }
        if (trafficOperation && error instanceof OperationDeferredError) {
          await transaction(pool, async client => {
            await lockOperationLease(client, organizationId, operationId, leaseToken);
            const state = error.state ?? 'polling';
            const previousFailures = claimed.reconciliation?.state === state ? claimed.reconciliation.trafficReadFailures ?? 0 : 0;
            const trafficReadFailures = error.trafficReadFailure ? previousFailures + 1 : 0;
            const previousNotFound = claimed.reconciliation?.trafficHandleNotFoundCount ?? 0;
            const trafficHandleNotFoundCount = error.trafficReadFailure === 'not_found' ? previousNotFound + 1 : 0;
            if (trafficReadFailures >= TRAFFIC_READ_FAILURE_LIMIT) {
              const message = trafficHandleNotFoundCount >= TRAFFIC_READ_FAILURE_LIMIT
                ? 'Cloud Run repeatedly reported that the recorded operation is missing. You can verify the live routing in Google Cloud and release it.'
                : 'Cloud Run could not be read after repeated checks. Restore GCP read access or recheck using live traffic.';
              await client.query(`UPDATE operation_provider_steps SET state = 'submission_unknown', updated_at = clock_timestamp()
                WHERE organization_id = $1 AND operation_id = $2 AND step_key = 'service-traffic'`, lease.slice(0, 2));
              await client.query(`UPDATE operations SET reconciliation = $4, reconcile_after = NULL,
                  worker_lease_token = NULL, worker_lease_expires_at = NULL
                WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [...lease,
                JSON.stringify({ state: 'submission_unknown', nextAttemptAt: null, message, trafficReadFailures,
                  trafficHandleNotFoundCount,
                  providerOperation: error.providerOperation })]);
              return;
            }
            const delay = trafficReadFailures ? Math.min(60, 5 * 2 ** (trafficReadFailures - 1)) : 5;
            const nextAttemptAt = new Date(Date.now() + delay * 1000);
            await client.query(`UPDATE operations SET reconciliation = $4, reconcile_after = $5,
                worker_lease_token = NULL, worker_lease_expires_at = NULL
              WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [...lease,
              JSON.stringify({ state, nextAttemptAt, message: error.message,
                providerOperation: error.providerOperation, ...(trafficReadFailures > 0 && { trafficReadFailures }),
                ...(trafficHandleNotFoundCount > 0 && { trafficHandleNotFoundCount }) }), nextAttemptAt]);
            await enqueueOperation(client, boss, organizationId, operationId, nextAttemptAt, delay);
          }).catch(writeError => {
            if (!(writeError instanceof OperationLeaseLostError)) throw writeError;
          });
          return;
        }
        const databaseOperation = claimed.operationType.startsWith('db_');
        const definitive = error instanceof InvalidOperationError || error instanceof OperationConfirmationError ||
          error instanceof CloudSqlTerminalOperationError || error instanceof CloudSqlSubmissionRejectedError;
        if (databaseOperation && !definitive) {
          await transaction(pool, async client => {
            await lockOperationLease(client, organizationId, operationId, leaseToken);
            const unknown = error instanceof OperationSubmissionUnknownError;
            const delay = Math.max(5, Math.min(60, error instanceof OperationDeferredError && Number.isFinite(error.retryAfterSeconds)
              ? error.retryAfterSeconds! : (job.data.reconcileDelaySeconds ?? 2.5) * 2));
            const nextAttemptAt = unknown ? null : new Date(Date.now() + delay * 1000);
            const state = unknown ? 'submission_unknown' : error instanceof OperationDeferredError ? error.state ?? 'polling' : 'postprocessing';
            const { rows: [step] } = await client.query<{ startedAt: Date; projectId: string; operationName: string }>(
              `SELECT submission_started_at AS "startedAt", provider_operation_project AS "projectId",
                 provider_operation_name AS "operationName"
               FROM operation_provider_steps WHERE organization_id = $1 AND operation_id = $2
               ORDER BY submission_started_at DESC LIMIT 1`, [organizationId, operationId],
            );
            const reportedHandle = error instanceof OperationDeferredError || error instanceof OperationSubmissionUnknownError
              ? error.providerOperation : undefined;
            const knownHandle = validCloudSqlHandle(reportedHandle) ? reportedHandle : step;
            const providerOperation = validCloudSqlHandle(knownHandle)
              ? { projectId: knownHandle.projectId, operationName: knownHandle.operationName } : undefined;
            const message = unknown
              ? operationSubmissionUnknownMessage(String(params.targetInstanceName ?? claimed.resourceName),
                  step ? toIsoString(step.startedAt) : claimed.createdAt)
              : state === 'polling' ? 'Cloud SQL operation status will be checked again.'
                : 'Cloud SQL operation processing will resume on the next attempt.';
            await client.query(`UPDATE operations SET reconciliation = $4::jsonb, reconcile_after = $5,
                worker_lease_token = NULL, worker_lease_expires_at = NULL
              WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`,
            [...lease, JSON.stringify({ state, nextAttemptAt, message, providerOperation }), nextAttemptAt]);
            if (nextAttemptAt) await enqueueOperation(client, boss, organizationId, operationId, nextAttemptAt, delay);
          }).catch(writeError => {
            if (!(writeError instanceof OperationLeaseLostError)) throw writeError;
          });
          return;
        }
        const errorMessage = databaseOperation
          ? error instanceof InvalidOperationError || error instanceof OperationConfirmationError
            ? error.message
            : 'Cloud SQL Operation failed. Check the Cloud SQL operation history and project permissions.'
          : errorMessageOf(error, 'Day-2 Operation execution failed.');
        await finalize(async client => {
          await client.query(
            `UPDATE operations
             SET status = 'failed',
                 error_message = $3,
                 reconciliation = $4,
                 completed_at = clock_timestamp()
             WHERE organization_id = $1 AND id = $2`,
            [organizationId, claimed.id, errorMessage, trafficOperation && error instanceof OperationSubmissionUnknownError
              ? JSON.stringify({ state: 'submission_unknown', nextAttemptAt: null, message: errorMessage }) : null],
          );

          await appendOperationAudit(
            client,
            auditContext,
            'operations worker',
            'operation_failed',
            'failed',
            {
              operationId: claimed.id,
              operationType: claimed.operationType,
              ownership: claimed.ownership,
              resourceId: claimed.resourceId,
              resourceName: claimed.resourceName,
              errorMessage,
            },
          );
        }).catch(writeError => {
          if (!(writeError instanceof OperationLeaseLostError)) throw writeError;
        });
      } finally {
        clearInterval(heartbeat);
        if (claimed.operationType === 'db_import' || claimed.operationType === 'db_export') {
          await cleanupTransferGrants(pool, opsPort, { organizationId, operationId }).catch(() => {});
        }
      }
    },
  );
}
