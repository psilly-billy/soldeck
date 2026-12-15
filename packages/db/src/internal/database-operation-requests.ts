import { describeCloneCost } from '../../../core/src/cost-estimate';
import { cloneCostConfirmationWarning } from '../../../core/src/cost-confirmation';
import { requireOverrides } from '../../../core/src/overrides';
import { readInstallSettings } from '../install-settings';
import { defaultDiskGrowthLimitGb } from '../../../core/src/managed-extras';
import { parseDatabasePointInTime } from '../../../core/src/database-recovery';
import type { Pool, PoolClient } from 'pg';
import { isUuid } from '../../../core/src/applications';
import { isGoogleRefusal } from '../../../core/src/gcp-permissions';
import {
  buildDatabaseClonePreview, buildDatabaseRestorePreview, parseCloneStorageGrowthLimit, InvalidOperationError,
  parseDatabaseInstanceName, parseDatabaseTransferParameters, requiresDatabaseConfirmation, OperationNotFound,
  parseOperationOwnership, type DatabaseBackupRecord, type DatabaseOperationType, type CloudSqlBackupSummary,
  type LiveDatabaseBackup, buildDatabaseBackupDeletePreview, isDeletableBackupType, type LiveDatabaseBackupSelector,
  type OperationRecord,
} from '../../../core/src/operations';
import {
  lockDatabaseTargets, checkDatabaseAvailable, assertDatabaseAvailable, assertReplicaIsExternal,
  resolvePromotionEnvironment, readCloneTargets, cloneSourceForCost, validateCloneTargets, assertSameCloneTargets,
  MISSING_BACKUP_PROVENANCE, findRecordedBackup, recordLiveBackup, assertRestoreCloudTarget,
} from './database-operation-checks';
import {
  type OperationRow, type BackupRow, type ResolvedResource, OPERATION_COLUMNS, BACKUP_COLUMNS, toBackupRecord,
  transaction, resolveResource, resolveTargetEnvironment, enqueueOperation, ensureOperationsQueue,
} from './operation-records';
import type { OperationRequestContext } from './operation-request-context';

/** Database requests: backups, restores, clones and the other Cloud SQL operations. */
export function databaseOperationRequests(context: OperationRequestContext) {
  const { pool, boss, actor, readPort, confirmOverrides, organizationId, requestedRecord, appendActorAudit } = context;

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
    } catch (error) {
      // A permission, an API that is off, a quota or the sign-in: Google's own reason says what to do.
      if (isGoogleRefusal(error)) throw error;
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
        const cloneGrowthLimitGb = storageGrowthLimitGb
          ?? (Number.isFinite(sourceDisk) && sourceDisk > 0 ? defaultDiskGrowthLimitGb(sourceDisk) : undefined);
        const cloneCostLine = describeCloneCost(costSource, cloneGrowthLimitGb);
        // A clone is a second database charged from the minute it exists: asked like any change that costs a lot.
        const { costConfirmationUsd } = await readInstallSettings(client);
        const acceptedCost = requireOverrides(confirmOverrides, [
          cloneCostConfirmationWarning(costSource, cloneGrowthLimitGb, costConfirmationUsd, targetInstanceName),
        ]).map(warning => warning.code);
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
            ...(acceptedCost.length ? { acceptedOverrides: acceptedCost } : {}),
          },
        );

        return requestedRecord(row);
      });
    },
  };
}
