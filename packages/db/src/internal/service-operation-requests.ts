import { refuseHidden } from '../project-reach';
import { candidateHealthTag } from '../../../core/src/candidate-health';
import type { PoolClient } from 'pg';
import { isUuid } from '../../../core/src/applications';
import {
  CloudRunOperationNotFoundError, InvalidOperationError, OperationConfirmationError, OperationNotFound,
  parseRevisionName, parseExpectedTrafficSnapshot, parseServiceTrafficTargets, mergePreservedTrafficTags,
  settledServiceTrafficMatches, desiredTrafficConfigurationsMatch, effectiveTrafficMatches, pinnedTrafficMapsMatch,
  type ServiceTrafficControlState, type ServiceTrafficTarget, type Day2OperationsPort, type OperationOwnership,
  type OperationRecord,
} from '../../../core/src/operations';
import {
  type OperationRow, OPERATION_COLUMNS, toOperationRecord, transaction, appendOperationAudit, resolveResource,
  enqueueOperation, ensureOperationsQueue,
} from './operation-records';
import {
  type TrafficOperationType, TRAFFIC_READ_FAILURE_LIMIT, isTrafficOperation, serviceKeys, trafficControlColumns,
  formatTrafficControl, readTrafficControl, serviceTrafficIdentity, readServiceTrafficOperations, lockTrafficService,
  assertTrafficAvailable, type TrafficBaselineInput, type TrafficRollbackInput, describeTraffic, type PreparedTraffic,
} from './service-traffic-operations';
import type { OperationRequestContext } from './operation-request-context';

/** Service requests: traffic changes, rollbacks, automatic promotion and an external service's writes. */
export function serviceOperationRequests(context: OperationRequestContext) {
  const { pool, boss, actor, readPort, confirmOverrides, organizationId, requestedRecord, appendActorAudit } = context;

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

  return {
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
  };
}
