/** Day-2 operation records, their queue and Activity entries, and how a request names the resource it acts on. */
import { foreignInstallSql, physicalOwnerSql } from '../physical-ownership';
import { refuseHidden } from '../project-reach';
import { FOREIGN_INSTALL_REFUSAL } from '../../../core/src/external-resources';
import type { ActorContext } from '../../../core/src/actor';
import { parseStartedBy } from '../../../core/src/started-by';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { isUuid, type Environment } from '../../../core/src/applications';
import {
  InvalidOperationError, OperationNotFound, type DatabaseBackupRecord, type OperationOwnership, type OperationRecord,
  type OperationType,
} from '../../../core/src/operations';

export const DAY2_OPERATION_QUEUE = 'day2-operation';

export interface Day2OperationJobPayload {
  organizationId: string;
  operationId: string;
  reconcileDelaySeconds?: number;
}

export interface OperationRow {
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

export interface BackupRow {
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

export interface ResolvedResource {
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

export const OPERATION_COLUMNS = `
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

export const TRANSFER_CLEANUP_COLUMN = `CASE WHEN operation_type IN ('db_import','db_export') THEN (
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

export const BACKUP_COLUMNS = `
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

export function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toOperationRecord(row: OperationRow): OperationRecord {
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

export function toBackupRecord(row: BackupRow): DatabaseBackupRecord {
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

export async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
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

export type OperationAuditAction =
  | 'external_service_writes_updated'
  | 'service_auto_promotion_resumed'
  | 'operation_requested'
  | 'operation_confirmed'
  | 'operation_cancelled'
  | 'operation_reconciliation_resumed'
  | 'operation_completed'
  | 'operation_failed';

export async function appendOperationAudit(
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
export type ResolverScope = string | ActorContext;
export const organizationOf = (scope: ResolverScope) => (typeof scope === 'string' ? scope : scope.organizationId);

export async function resolveResource(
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

export async function resolveTargetEnvironment(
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

export async function enqueueOperation(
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

export async function ensureOperationsQueue(boss: PgBoss): Promise<void> {
  await boss.createQueue(DAY2_OPERATION_QUEUE, { expireInSeconds: 3600 });
}
