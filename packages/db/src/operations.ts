import { hasPhysicalOwner } from './physical-ownership';
import { hiddenTargetsOf, refuseHidden } from './project-reach';
import type { ExternalResourceDeleteAccepted, ExternalResourceDeletePreview } from '../../core/src/external-resources';
import { JobError } from '../../core/src/jobs';
import type { BucketsPort } from '../../core/src/buckets';
import { externalResourceDeletion } from './external-resource-deletion';
import { stateLocations } from './state-location';
import type { ActorContext } from '../../core/src/actor';
import { startedByDetails, startedByOperator } from '../../core/src/started-by';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { isUuid } from '../../core/src/applications';
import {
  InvalidOperationError, requiresDatabaseConfirmation, OperationConfirmationError, OperationNotFound,
  parseOperationFilters, parseSecretRotationValue, type Day2OperationsPort, type OperationRecord,
} from '../../core/src/operations';
import {
  lockDatabaseTargets, checkDatabaseAvailable, assertReplicaIsExternal, resolvePromotionEnvironment,
  validateCloneTargets, assertSameCloneTargets, readOperationCloneTargets,
} from './internal/database-operation-checks';
import {
  type OperationRow, type ResolvedResource, OPERATION_COLUMNS, TRANSFER_CLEANUP_COLUMN, toOperationRecord,
  transaction, resolveResource, resolveTargetEnvironment, enqueueOperation, ensureOperationsQueue,
  type OperationAuditAction, appendOperationAudit,
} from './internal/operation-records';
import {
  isTrafficOperation, type ProtectedEnvironmentRef, lockTrafficService, assertTrafficAvailable, assertTrafficIdentity,
} from './internal/service-traffic-operations';
import { databaseOperationRequests } from './internal/database-operation-requests';
import type { OperationRequestContext } from './internal/operation-request-context';
import { serviceOperationRequests } from './internal/service-operation-requests';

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
  const context: OperationRequestContext = {
    pool, boss, actor, readPort, confirmOverrides, organizationId, requestedRecord, appendActorAudit,
  };

  return {
    ...databaseOperationRequests(context),
    ...serviceOperationRequests(context),

    async triggerJobRun(
      _ownershipInput: unknown,
      _resourceId: string,
      _argsInput?: unknown,
    ): Promise<OperationRecord> {
      throw new JobError('legacy_job_run_disabled', 'Use the Job run endpoint to start an execution.', 409);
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

export { DAY2_OPERATION_QUEUE, ensureOperationsQueue } from './internal/operation-records';

export { reconcileOperations, runOperationsWorker } from './internal/operations-worker';
