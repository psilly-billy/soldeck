/** Service traffic operations: who may change a service's traffic now, and the durable steps that change it. */
import { hasPhysicalOwner } from '../physical-ownership';
import { externalServiceChangeWarning } from '../../../core/src/external-resources';
import { requireOverrides } from '../../../core/src/overrides';
import { copiedDatabaseCheck } from '../install-identity';
import { activeStateMoveSql } from '../state-location';
import { activeOwnershipStatuses } from '../ownership-reservations';
import { AuthorizationError } from '../../../core/src/actor';
import { reconcileOrphanedRollbacks } from '../deployments';
import type { Pool, PoolClient } from 'pg';
import {
  CloudRunOperationNotFoundError, InvalidOperationError, OperationDeferredError, OperationSubmissionUnknownError,
  OperationConfirmationError, OperationNotFound, parseServiceTrafficTargets, settledServiceTrafficMatches,
  pinnedTrafficMapsMatch, type CloudRunOperationHandle, type DurableServiceTrafficExecutionContext,
  type LiveServiceTrafficSnapshot, type ServiceTrafficControlState, type ServiceTrafficExecutionInput,
  type Day2OperationsPort, type OperationOwnership, type OperationRecord, type OperationType,
} from '../../../core/src/operations';
import { lockOperationLease } from '../operation-provider-steps';
import { type CopiedDatabaseGate, operationConfirmedOverrides, gateCopiedDatabase } from './database-operation-checks';
import {
  type OperationRow, type ResolvedResource, OPERATION_COLUMNS, toIsoString, toOperationRecord, transaction,
  type ResolverScope, organizationOf, resolveResource,
} from './operation-records';

export type TrafficOperationType = ServiceTrafficExecutionInput['operationType'];
export const trafficOperationTypes = "('service_traffic_update', 'service_rollback', 'external_revision_rollback')";
const activeTrafficStatuses = "('awaiting_confirmation', 'queued', 'running')";
export const TRAFFIC_READ_FAILURE_LIMIT = 5;

/**
 * After a traffic change of a managed Service (a rollback, a promotion, a split): marks as `active` the
 * deployment whose revision serves the largest share now (the newest on a tie), and no other, so the
 * deployment history says what serves. When the serving revisions are none of Soldeck's deployments,
 * none is active. Traffic that names no revision (it follows the latest one, unresolved) changes nothing:
 * Soldeck does not guess.
 */
export async function markServingDeployment(client: PoolClient, organizationId: string, resourceId: string,
  traffic: readonly { type: string; revision?: string; percent: number }[]): Promise<void> {
  const shares = new Map<string, number>();
  for (const entry of traffic) {
    if (entry.percent <= 0) continue;
    if (!entry.revision) return;
    shares.set(entry.revision, (shares.get(entry.revision) ?? 0) + entry.percent);
  }
  const { rows } = await client.query<{ id: string; revisionName: string }>(`SELECT id, revision_name AS "revisionName" FROM deployments
    WHERE organization_id = $1 AND managed_resource_id = $2 AND status = 'succeeded' AND revision_name = ANY($3::text[])
    ORDER BY created_at DESC, id DESC`, [organizationId, resourceId, [...shares.keys()]]);
  let serving: string | null = null;
  let best = 0;
  for (const row of rows) {
    const share = shares.get(row.revisionName) ?? 0;
    if (share > best) { best = share; serving = row.id; }
  }
  await client.query(`UPDATE deployments SET active = (id IS NOT DISTINCT FROM $3::uuid)
    WHERE organization_id = $1 AND managed_resource_id = $2 AND (active OR id IS NOT DISTINCT FROM $3::uuid)`,
  [organizationId, resourceId, serving]);
}

export function isTrafficOperation(type: OperationType): type is TrafficOperationType {
  return type === 'service_traffic_update' || type === 'service_rollback' || type === 'external_revision_rollback';
}

type ServiceIdentity = Pick<ResolvedResource, 'projectId' | 'region' | 'name'>;
export const serviceKeys = (organizationId: string, service: ServiceIdentity) =>
  [organizationId, service.projectId, service.region, service.name];

export const trafficControlColumns = `project_id AS "projectId", region, native_name AS "nativeName",
  external_writes_enabled AS "externalWritesEnabled", external_writes_updated_by AS "externalWritesUpdatedBy",
  external_writes_updated_at::text AS "externalWritesUpdatedAt", auto_promote_paused AS "autoPromotePaused",
  promotion_generation AS "promotionGeneration", paused_reason AS "pausedReason", paused_at::text AS "pausedAt",
  last_verified_traffic AS "lastVerifiedTraffic", previous_traffic AS "previousTraffic", last_operation_id AS "lastOperationId"`;

export function formatTrafficControl(row: ServiceTrafficControlState): ServiceTrafficControlState {
  return { ...row,
    externalWritesUpdatedAt: row.externalWritesUpdatedAt && toIsoString(row.externalWritesUpdatedAt),
    pausedAt: row.pausedAt && toIsoString(row.pausedAt),
  };
}

export async function readTrafficControl(db: Pool | PoolClient, organizationId: string, service: ServiceIdentity) {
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

export const serviceTrafficIdentity = `organization_id = $1 AND parameters->>'projectId' = $2 AND parameters->>'region' = $3
  AND resource_name = $4 AND operation_type IN ${trafficOperationTypes}`;

async function activeServiceTraffic(db: PoolClient, organizationId: string, service: ServiceIdentity, ignoreId?: string) {
  const { rows } = await db.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations
     WHERE ${serviceTrafficIdentity} AND status IN ${activeTrafficStatuses}
       AND ($5::uuid IS NULL OR id <> $5)`, [...serviceKeys(organizationId, service), ignoreId ?? null],
  );
  return rows.map(toOperationRecord);
}

export async function readServiceTrafficOperations(db: Pool, organizationId: string, service: ServiceIdentity) {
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

export interface ProtectedEnvironmentRef {
  id: string;
  name: string;
  applicationId: string;
}

export async function lockTrafficService(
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

export async function assertTrafficAvailable(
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

export interface TrafficBaselineInput {
  expectedTraffic?: unknown;
  expectedDesiredTraffic?: unknown;
  expectedEtag?: unknown;
}

export interface TrafficRollbackInput extends TrafficBaselineInput {
  mode: 'restore_previous' | 'single_revision' | 'restore_deployment_baseline';
  deploymentId?: unknown;
  revisionName?: unknown;
  expectedPreviousTraffic?: unknown;
}

export function describeTraffic(traffic: readonly { type: string; revision?: string; percent: number; tag?: string }[]) {
  return traffic.map(({ revision, type, percent, tag }) =>
    `${revision ?? type} (${percent}%${tag ? `, tag ${tag}` : ''})`).join(', ') || 'no recorded traffic';
}

export function assertTrafficIdentity(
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

export type PreparedTraffic = Awaited<ReturnType<Parameters<DurableServiceTrafficExecutionContext['runCloudRunTrafficStep']>[1]['prepare']>>;

export function createTrafficExecutionContext(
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
