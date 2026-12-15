/** The Day-2 operations worker, and the sweep that gives an operation whose job was lost a new one. */
import { isForeignInstallExternal } from '../physical-ownership';
import { installConflictFromDatabaseError } from '../../../core/src/install-identity';
import { FOREIGN_INSTALL_REFUSAL, type GoogleResourceDeletionPort } from '../../../core/src/external-resources';
import { unconfirmedInstallConflict } from '../install-identity';
import { isBucketOperation, runBucketOperation } from '../bucket-operations';
import type { BucketsPort } from '../../../core/src/buckets';
import { isExternalResourceDeleteOperation, runExternalResourceDeleteOperation } from '../external-resource-deletion';
import type { StateStoragePort } from '../../../core/src/state-location';
import { isStateMoveOperation, runStateMoveOperation } from '../state-location';
import { cleanupTransferGrants } from '../operation-transfer-grants';
import { runBackgroundSweep } from '../background-work';
import { reconcileOrphanedRollbacks } from '../deployments';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { jobStillRunsCondition } from '../job-queue-store';
import {
  CloudSqlSubmissionRejectedError, CloudSqlTerminalOperationError, InvalidOperationError, OperationDeferredError,
  OperationSubmissionUnknownError, isDatabaseOperation, parseDatabaseInstanceName, parseDatabaseTransferParameters,
  requiresDatabaseConfirmation, OperationConfirmationError, parseOperationOwnership, parseRevisionName,
  parseExpectedTrafficSnapshot, parseServiceTrafficTargets, type Day2OperationsPort,
} from '../../../core/src/operations';
import {
  createDurableDatabaseExecutionContext, lockOperationLease, OperationLeaseLostError,
  operationSubmissionUnknownMessage, validCloudSqlHandle,
} from '../operation-provider-steps';
import {
  activeDatabaseConflict, lockDatabaseTargets, operationConfirmedOverrides, checkDatabaseAvailable,
  assertReplicaIsExternal, resolvePromotionEnvironment, validateCloneTargets, assertSameCloneTargets,
  readOperationCloneTargets, MISSING_BACKUP_PROVENANCE, findRecordedBackup,
} from './database-operation-checks';
import {
  DAY2_OPERATION_QUEUE, type Day2OperationJobPayload, type OperationRow, type BackupRow, OPERATION_COLUMNS,
  BACKUP_COLUMNS, toIsoString, toOperationRecord, transaction, appendOperationAudit, resolveResource,
  enqueueOperation, ensureOperationsQueue,
} from './operation-records';
import {
  trafficOperationTypes, TRAFFIC_READ_FAILURE_LIMIT, isTrafficOperation, createTrafficExecutionContext, markServingDeployment,
} from './service-traffic-operations';

const OPERATIONS_RECONCILIATION_QUEUE = 'day2-operation-reconciliation';

function errorMessageOf(error: unknown, fallback: string): string {
  // The install-conflict guard trigger's raw error reads "install_conflict": record the refusal sentence instead.
  const refusal = installConflictFromDatabaseError(error);
  if (refusal) return refusal.message;
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * True when operation `o` has a job that will still run: one waiting, or one running whose worker is
 * alive. An operation has one job at a time; the sweep adds one only where this is false.
 */
const operationHasLiveJob = jobStillRunsCondition('$1',
  { organizationId: 'o.organization_id::text', operationId: 'o.id::text' },
  `o.status = 'running' AND o.worker_lease_token IS NOT NULL
          AND o.worker_lease_expires_at <= clock_timestamp()`);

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
            // The deployment history marks the deployment whose revision serves now (after a rollback: the older one).
            if (claimed.ownership === 'managed') await markServingDeployment(client, organizationId, claimed.resourceId, result.effectiveTraffic);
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
