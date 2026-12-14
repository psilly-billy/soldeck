/**
 * Checks before a database operation: one operation per database at a time, copied databases, clone
 * targets and recorded backups.
 */
import { isHiddenFrom } from '../project-reach';
import { DATABASE_MACHINES, type ScannedCostInput } from '../../../core/src/cost-estimate';
import { assertEnvironmentsNotInConflict, installConflictAs, unconfirmedInstallConflict } from '../install-identity';
import { activeStateMoveSql } from '../state-location';
import type { ActorContext } from '../../../core/src/actor';
import { isExternalReplicaName, databaseNameMatchesSql } from '../database-targets';
import { reconcileOrphanedRollbacks } from '../deployments';
import type { Pool, PoolClient } from 'pg';
import { isUuid } from '../../../core/src/applications';
import {
  InvalidOperationError, parseDatabaseInstanceName, OperationConfirmationError, parseOperationOwnership,
  type LiveDatabaseBackup, type OperationOwnership, type OperationRecord,
} from '../../../core/src/operations';
import {
  type BackupRow, type ResolvedResource, BACKUP_COLUMNS, type ResolverScope, organizationOf, resolveResource,
  resolveTargetEnvironment,
} from './operation-records';

type DatabaseLockTarget = Pick<ResolvedResource, 'environmentId' | 'projectId' | 'name'>;

export function activeDatabaseConflict(): OperationConfirmationError {
  return new OperationConfirmationError(
    'This Database or Environment already has an active operation. Wait for it to finish.',
    'invalid_state',
  );
}

export async function lockDatabaseTargets(client: PoolClient, organizationId: string, targets: DatabaseLockTarget[]) {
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
export type CopiedDatabaseGate = { confirmed: ReadonlySet<string>; operationId?: string } | { operationId: string; confirmed?: undefined };

export async function operationConfirmedOverrides(db: Pool | PoolClient, organizationId: string, operationId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM operations WHERE organization_id = $1 AND id = $2`, [organizationId, operationId]);
  return row?.confirmedOverrides ?? [];
}

export async function gateCopiedDatabase(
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

export async function checkDatabaseAvailable(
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

export async function assertDatabaseAvailable(
  client: PoolClient, organizationId: string, database: ResolvedResource, confirmed: ReadonlySet<string>,
) {
  await lockDatabaseTargets(client, organizationId, [database]);
  await checkDatabaseAvailable(client, organizationId, database, { confirmed });
}

export async function assertReplicaIsExternal(db: Pool | PoolClient, database: ResolvedResource) {
  if (database.ownership !== 'external' || !await isExternalReplicaName(db, database.projectId, database.name)) {
    throw new InvalidOperationError('Soldeck Managed Databases cannot be promoted.');
  }
}

export async function resolvePromotionEnvironment(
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

export async function readCloneTargets(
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
export async function cloneSourceForCost(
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

export async function validateCloneTargets(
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

export function assertSameCloneTargets(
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
export function readOperationCloneTargets(client: PoolClient, op: Pick<OperationRecord, 'organizationId' | 'environmentId' | 'parameters' | 'resourceName'>,
  actor?: ActorContext) {
  return readCloneTargets(client, actor ?? op.organizationId, parseOperationOwnership(op.parameters.sourceOwnership),
    String(op.parameters.sourceDatabaseId ?? ''), op.environmentId ?? '',
    parseDatabaseInstanceName(op.parameters.targetInstanceName ?? op.resourceName));
}

export const MISSING_BACKUP_PROVENANCE = 'The recorded backup has no source provenance. Refresh the source database backup list and select the live backup.';

/**
 * A recorded backup by id, or null. For an actor, a backup of a project the account cannot reach is
 * null as well, so the caller answers it exactly like an id that names nothing and asks Google nothing about it.
 */
export async function findRecordedBackup(db: Pool | PoolClient, scope: ResolverScope, backupId: string) {
  if (!isUuid(backupId)) return null;
  if (await isHiddenFrom(db, scope, backupId)) return null;
  const { rows: [backup] } = await db.query<BackupRow>(
    `SELECT ${BACKUP_COLUMNS} FROM database_backups WHERE organization_id = $1 AND id = $2`,
    [organizationOf(scope), backupId],
  );
  return backup ?? null;
}

export async function recordLiveBackup(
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

export function assertRestoreCloudTarget(sourceCloudTargetId: string, targetCloudTargetId: string) {
  if (sourceCloudTargetId !== targetCloudTargetId) {
    throw new InvalidOperationError('Choose a backup from the target Cloud Project.');
  }
}
