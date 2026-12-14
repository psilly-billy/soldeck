import { installInstanceScope } from './environment-records';
import { hasPhysicalCollision, isWebhookServiceName, physicalJobLockKey, webhookServiceNameWarning } from './physical-ownership';
import { createHash, randomUUID } from 'node:crypto';
import {
  BlueprintError, blueprintCost, blueprintHasPublicService, expandBlueprint, getBlueprintDefinition, parseBlueprintLaunchRequest, parseBlueprintPreviewRequest,
  type BlueprintLaunchResponse, type BlueprintPreviewResponse,
} from '../../core/src/blueprints';
import { checkBlueprintResources, isBlueprintMember, lockBlueprintResources } from './blueprints';
import { classifySystemResource, systemResourceWarning } from '../../core/src/system-resources';
import { requireOverrides, splitConfirmOverrides, type OverridableWarning } from '../../core/src/overrides';
import { bucketLockKey, hasActiveBucketOperationForEnvironment, hasActiveBucketOperation } from './buckets';
import { hiddenTargetsOf, refuseHidden } from './project-reach';
import { systemResourceConfig } from './state-location';
import { backgroundHiddenTargets, runBackgroundSweep } from './background-work';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from './change-queue';
import { activeOwnershipStatuses, assertOwnershipEnvironmentAvailable } from './ownership-reservations';
import { adoptionSummaryForReader } from './resource-adoption';
import {
  assertEnvironmentNotInConflict, getInstallIdentity, recordInstallConflict, unconfirmedInstallConflict,
} from './install-identity';
import { isInstallConflictError } from '../../core/src/install-identity';
import { resolveExternalDatabaseIdentities } from './external-database-bindings';
import { firstChangeAfterRecords, firstChangeAfterRecordsNote } from './records-rebuild';
import { isDeepStrictEqual } from 'node:util';
import {
  firstImagePreviewNote, hasActiveServiceTrafficOperation, queueProvisionedFirstDeployment, reconcileOrphanedRollbacks,
  type FirstDeployEnd, type FirstImageDeployIntent,
} from './deployments';
import { githubConnectionAccount, requireGitHubConnection } from './github-app-installations';
import { AuthorizationError, type ActorContext } from '../../core/src/actor';
import {
  DeploymentConflict, InvalidDeploymentConfig, isGitHubId, parseApprovedImageDigest, parseCommitSha, parseDeploymentSource,
  type DeploymentSourceConfig,
} from '../../core/src/deployments';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS, LONG_JOB_EXPIRE_SECONDS } from './queue-limits';
import { changesWaitForReview, isUuid, type Environment } from '../../core/src/applications';
import { databaseNameMatchesSql } from './database-targets';
import { ADMIN_RECOVERY_CODES } from '../../core/src/database-admin';
import { secretEnvClash, secretEnvVarName, type DatabaseSpec } from '../../core/src/managed-extras';
import {
  DatabaseDeleteRequestError, parseStoredDeletionChoice, type CloudSqlInstanceDeletion,
  type DatabaseDeletionBackup, type DatabaseDeletionChoice,
} from '../../core/src/database-deletion';
import { gcpConsoleUrl } from '../../core/src/external-resources';
import {
  ConfirmationRequiredError, EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, StalePreviewError,
  PreviewOutdatedError, PREVIEWED_AGAIN_NOTE, type ChangeApproval,
  StructuralApplyOutcomeUnknownError, StructuralApplyReconciliationError, StructuralRecoveryConflictError,
  ServiceRolloutIncompleteError, type ServiceRolloutResult,
  ManagedResourceNotFound, parseServiceSpec, serviceInvokers, authorizePublicAccess, exposureServiceFields, serviceExposure, withoutPlainEnv, withEnvNamesOnly, OUTSIDE_CHANGES_REVIEW_NOTE,
  DEFAULT_SERVICE_EXPOSURE, type ServiceExposure,
  type ManagedResource, type OpenTofuEnvironment, type OpenTofuExecutionPort, type OpenTofuPlan,
  type ManagedResourceType, type PlannedResource, type StructuralChange, type StructuralRecoveryAccepted,
  type StructuralRecoveryCommand, type StructuralRecoveryRequest, type StructuralRecoveryResult,
} from '../../core/src/managed-resources';

export const STRUCTURAL_CHANGE_QUEUE = 'structural-change';

/**
 * Added to the preview of a waiting change that also sets up the Service's first deploy from GitHub.
 * That set-up runs only when the change is applied, so approving the preview approves it.
 */
export const FIRST_GITHUB_DEPLOY_SETUP_NOTE = 'When you apply this change, Soldeck also gets the project ready to build images from GitHub, as you: ' +
  'it turns on any of artifactregistry, cloudbuild, cloudresourcemanager, iam, run and storage (each .googleapis.com) that are off, ' +
  'creates its Artifact Registry repository in this region if it is missing (with image cleanup rules that keep the newest images ' +
  'of each service and every image a revision uses, and delete unused images after the days set in Settings, Image cleanup), ' +
  'lets the Cloud Build account push images to it, ' +
  'and creates the private bucket for GitHub source archives if it is missing.';

/** `firstImage` of a new service (see `upsertService`), or undefined when the request has none. */
function parseFirstImageRequest(value: unknown): { image: string; confirmationText: unknown; promote: boolean } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidManagedResource('Send the first image as { image, confirmationText, promote }.');
  }
  const { image, confirmationText, promote = false } = value as Record<string, unknown>;
  if (typeof promote !== 'boolean') throw new InvalidManagedResource('Choose whether the new revision gets traffic.');
  try {
    return { image: parseApprovedImageDigest(image), confirmationText, promote };
  } catch {
    throw new InvalidManagedResource('Enter an Artifact Registry image digest with a sha256 digest.');
  }
}

type StructuralJob = { organizationId: string; changeId: string } & (
  | { phase: 'plan' | 'apply' }
  | { phase: 'reconcile'; recovery: StructuralRecoveryCommand }
);

interface ChangeRow extends StructuralChange {
  planRef: string | null;
  /** Someone approved the project setup this change needs before its preview (the records bucket). */
  setupApproved?: boolean;
  confirmationToken: string | null;
  heldForAdminMutationId?: string | null;
  recoveryPlanRef?: string | null;
  /** The change also sets up the first deploy of a new service from GitHub (build set-up, then a build). */
  hasGitHubDeploy?: boolean;
  /** The change carries the first deploy of a new service, from GitHub or a container image. */
  hasFirstDeploy?: boolean;
}

interface TargetEnvironment extends Environment {
  projectId: string;
  region: string;
  disconnected: boolean;
}

const resourceColumns = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  resource_type AS "resourceType", name, compute_driver AS "computeDriver", spec, status,
  console_url AS "consoleUrl", created_at::text AS "createdAt", updated_at::text AS "updatedAt"`;
type StoredResource = ManagedResource & { appliedSpec: ManagedResource['spec'] | null };

/** `StructuralChange.firstImage`: the first image a set-up change carries, and what became of it. */
const firstImageColumn = `CASE WHEN github_deploy->>'kind' = 'image' THEN jsonb_build_object(
    'image', github_deploy->>'image', 'promote', COALESCE((github_deploy->>'promote')::boolean, false),
    'outcome', CASE
      WHEN github_deploy ? 'firstDeploymentId' THEN 'deployed'
      WHEN status = 'discarded' OR github_deploy->>'ended' = 'discarded' THEN 'discarded'
      WHEN github_deploy->>'ended' = 'handed_on' THEN 'handed_on'
      WHEN github_deploy->>'ended' = 'setup_incomplete' THEN 'incomplete'
      WHEN github_deploy ? 'ended' THEN 'replaced'
      WHEN status = 'failed' THEN 'kept'
      ELSE 'waiting' END) END AS "firstImage"`;

const changeColumns = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  resource_id AS "resourceId", action, status, diff_summary AS "diffSummary", plan_output AS "planOutput",
  confirmed_at::text AS "confirmedAt", error_message AS "errorMessage",
  recovery_reason AS "recoveryReason",
  held_for_admin_mutation_id IS NOT NULL AS "heldForDatabaseCutover",
  (status = 'awaiting_confirmation' AND plan_ref IS NULL AND held_for_admin_mutation_id IS NULL) AS "awaitingSetup",
  CASE WHEN status = 'awaiting_confirmation' THEN confirmation_token::text END AS "previewToken",
  ${firstImageColumn},
  created_at::text AS "createdAt", completed_at::text AS "completedAt"`;
const activeStatuses = "('planning', 'awaiting_confirmation', 'applying', 'recovery_required')";

/**
 * `queue`: a transaction started by a request. It answers `waiting_for_change` for that scope
 * instead of blocking on a row a running change holds (change-queue.ts). Never set by the worker.
 */
async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>, queue?: ChangeQueueScope): Promise<T> {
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
    if ((error as { constraint?: string }).constraint === 'structural_change_active_environment') {
      throw new EnvironmentLockedError('This Environment already has an active structural change.');
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The finders below take `scope`: the Organization id (the workers, which act for no account) or
 * the signed-in actor. For an actor, a row of a project the account cannot reach ends exactly like
 * an id that names nothing (docs/adr/0006).
 */
type FinderScope = string | ActorContext;
const organizationOf = (scope: FinderScope) => (typeof scope === 'string' ? scope : scope.organizationId);

async function findEnvironment(db: Pool | PoolClient, scope: FinderScope, id: string, lock: '' | 'FOR UPDATE OF e' | 'FOR SHARE OF e, ct' | 'FOR UPDATE OF e FOR SHARE OF ct' = '') {
  const organizationId = organizationOf(scope);
  const missing = () => new ManagedResourceNotFound('Environment not found.');
  if (!isUuid(id)) throw missing();
  await refuseHidden(db, scope, id, missing);
  const { rows: [environment] } = await db.query<TargetEnvironment>(`SELECT e.id, e.name,
    e.organization_id AS "organizationId", e.application_id AS "applicationId",
    e.cloud_target_id AS "cloudTargetId", e.protection_tier AS "protectionTier", e.review_changes AS "reviewChanges",
    ct.project_id AS "projectId", ct.default_region AS region, ct.disconnected_at IS NOT NULL AS disconnected
    FROM environments e JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE e.organization_id = $1 AND e.id = $2 ${lock}`, [organizationId, id]);
  if (!environment) throw missing();
  return environment;
}

async function findChange(db: Pool | PoolClient, scope: FinderScope, changeId: string, lock = '') {
  const organizationId = organizationOf(scope);
  const missing = () => new ManagedResourceNotFound('Structural change not found.');
  if (!isUuid(changeId)) throw missing();
  await refuseHidden(db, scope, changeId, missing);
  const { rows: [change] } = await db.query<StructuralChange>(`SELECT ${changeColumns}
    FROM structural_changes WHERE organization_id = $1 AND id = $2 ${lock}`, [organizationId, changeId]);
  if (!change) throw missing();
  return change;
}

/** The warnings the user accepted for this structural change (migration 051). */
async function changeConfirmedOverrides(db: Pool | PoolClient, organizationId: string, changeId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM structural_changes WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
  return row?.confirmedOverrides ?? [];
}

async function assertUnlocked(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string,
  bypassAdminMutationId: string | undefined,
  reconcileRollbacks: boolean,
  /** The request's accepted warnings; `null` skips the copied-database warning (a preview). */
  confirmed: ReadonlySet<string> | null,
) {
  await assertOwnershipEnvironmentAvailable(db, organizationId, environmentId, confirmed);
  const databaseOperations = await db.query(`SELECT 1 FROM operations WHERE organization_id=$1
    AND status IN ('awaiting_confirmation','queued','running') AND left(operation_type, 3) = 'db_'
    AND (environment_id=$2 OR parameters->>'sourceEnvironmentId'=$2::text) LIMIT 1`, [organizationId, environmentId]);
  const adminReservations = await db.query(`SELECT 1 FROM database_admin_mutations dam
    WHERE dam.reservation_released_at IS NULL
      AND ($3::uuid IS NULL OR dam.id <> $3::uuid)
      AND (
      (dam.organization_id = $1 AND dam.environment_id = $2)
      OR EXISTS (
        SELECT 1 FROM managed_resources mr
        JOIN environments e ON (e.organization_id,e.id) = (mr.organization_id,mr.environment_id)
        JOIN cloud_targets ct ON (ct.organization_id,ct.id) = (e.organization_id,e.cloud_target_id)
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'database'
          AND ct.project_id = dam.project_id AND mr.name = dam.instance_name
      )
    ) LIMIT 1`, [organizationId, environmentId, bypassAdminMutationId ?? null]);
  if (adminReservations.rowCount) throw new EnvironmentLockedError('This Environment has an active database administration mutation.');
  if (databaseOperations.rowCount) throw new EnvironmentLockedError('This Environment has an active database operation.');
  if (await hasActiveServiceTrafficOperation(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('This Environment has an active Service traffic Operation.');
  }
  if (await hasActiveBucketOperationForEnvironment(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('This project has an active bucket deletion.');
  }
  const active = await db.query(`SELECT 1 FROM structural_changes WHERE organization_id = $1
    AND environment_id = $2 AND status IN ${activeStatuses}`, [organizationId, environmentId]);
  if (active.rowCount) throw new EnvironmentLockedError('This Environment already has an active structural change.');
  const activeTeardown = await db.query(
    `SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2
     AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')`,
    [organizationId, environmentId],
  );
  if (activeTeardown.rowCount) {
    throw new EnvironmentLockedError('This Environment has an active teardown Operation.');
  }
  if (reconcileRollbacks) await reconcileOrphanedRollbacks(db, organizationId, environmentId);
  const activeDeployment = await db.query(
    `SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = $2
     AND status IN ('queued', 'building', 'migrating', 'rolling_out') LIMIT 1`,
    [organizationId, environmentId],
  );
  if (activeDeployment.rowCount) {
    throw new EnvironmentLockedError('This Environment has an active deployment.');
  }
}

type AuditAction = 'structural_plan_requested' | 'structural_change_confirmed' | 'structural_change_applied' |
  'structural_setup_required' | 'structural_setup_approved' | 'structural_outside_changes_held' |
  'structural_change_discarded' | 'structural_preview_outdated' |
  'structural_change_failed' | 'structural_change_recovery_requested' | 'structural_change_reconciled' | 'blueprint_launch' |
  'structural_service_traffic';

async function appendAudit(client: PoolClient, environment: TargetEnvironment, change: StructuralChange,
  actor: string, action: AuditAction, outcome: string, details: object) {
  await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
    actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
  [environment.organizationId, environment.applicationId, environment.id, environment.cloudTargetId,
    actor, action, outcome, { changeId: change.id, resourceId: change.resourceId, ...details }]);
}

/**
 * One job runs a plan and often its apply right after: several OpenTofu commands of up to 90
 * minutes each, so an hour was not enough and pg-boss started the job again while it still ran.
 * The heartbeat notices a worker that stopped (queue-limits.ts).
 */
export const STRUCTURAL_CHANGE_QUEUE_OPTIONS = {
  expireInSeconds: LONG_JOB_EXPIRE_SECONDS, heartbeatSeconds: JOB_HEARTBEAT_SECONDS,
} as const;

export async function ensureStructuralQueue(boss: PgBoss) {
  await ensureQueueOptions(boss, STRUCTURAL_CHANGE_QUEUE, STRUCTURAL_CHANGE_QUEUE_OPTIONS);
}

async function enqueue(client: PoolClient, boss: PgBoss, change: StructuralChange,
  job: 'plan' | 'apply' | StructuralRecoveryCommand) {
  const keys = { organizationId: change.organizationId, changeId: change.id };
  const payload: StructuralJob = typeof job === 'string' ? { ...keys, phase: job } :
    { ...keys, phase: 'reconcile', recovery: job };
  const id = await boss.send(STRUCTURAL_CHANGE_QUEUE, payload, {
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!id) throw new Error('Structural change could not be queued.');
}

const activeJobStates = new Set(['created', 'retry', 'active']);
const terminalFailedStates = new Set(['failed', 'cancelled', 'expired']);

async function reconcileStuckChanges(pool: Pool, organizationId: string, environmentId: string) {
  const { rows: active } = await pool.query<StructuralChange & { stale: boolean }>(
    `SELECT ${changeColumns}, greatest(created_at, confirmed_at, setup_approved_at) < clock_timestamp() - interval '5 minutes' AS stale FROM structural_changes
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ('planning', 'applying')`,
    [organizationId, environmentId],
  );
  for (const change of active) {
    const { rows: [job] } = await pool.query<{ state: string }>(
      `SELECT state FROM pgboss.job WHERE name = $1 AND data->>'changeId' = $2 ORDER BY (state IN ('created', 'retry', 'active')) DESC, created_on DESC LIMIT 1`,
      [STRUCTURAL_CHANGE_QUEUE, change.id],
    );
    if (job && activeJobStates.has(job.state)) continue;
    if (!change.stale && !(job && terminalFailedStates.has(job.state))) continue;
    if (change.status === 'applying') {
      // Never unlock an environment after a terminated apply job without durable outcome verification.
      const errorMessage = 'Structural apply job terminated without a verified completion receipt; environment remains locked for inspected recovery.';
      const recoveryReason = 'apply_job_terminated_without_receipt';
      await transaction(pool, async client => {
        const environment = await findEnvironment(client, organizationId, environmentId);
        const { rows: [recovered] } = await client.query<StructuralChange>(
          `UPDATE structural_changes
           SET status = 'recovery_required',
               error_message = $3,
               recovery_reason = $4,
               recovery_plan_ref = COALESCE(recovery_plan_ref, plan_ref),
               completed_at = NULL
           WHERE organization_id = $1 AND id = $2 AND status = 'applying'
             AND NOT EXISTS (SELECT 1 FROM pgboss.job WHERE name = $5
               AND data->>'changeId' = $2::text AND state IN ('created', 'retry', 'active'))
           RETURNING ${changeColumns}`,
          [organizationId, change.id, errorMessage, recoveryReason, STRUCTURAL_CHANGE_QUEUE],
        );
        if (!recovered) return;
        await client.query(`UPDATE database_admin_mutations SET reconcile_after=clock_timestamp()
          WHERE organization_id=$1 AND (rollout_change_id=$2 OR cutover_plan_change_id=$2)`,
        [organizationId, change.id]);
        await appendAudit(client, environment, recovered, 'structural worker', 'structural_change_failed', 'recovery_required', {
          errorMessage,
          recoveryReason,
        });
      });
      continue;
    }
    const errorMessage = 'Structural change job failed after retries.';
    await transaction(pool, async client => {
      const environment = await findEnvironment(client, organizationId, environmentId);
      const { rows: [failed] } = await client.query<StructuralChange>(
        `UPDATE structural_changes SET status = 'failed', error_message = $3, completed_at = clock_timestamp()
         WHERE organization_id = $1 AND id = $2 AND status = 'planning'
           AND NOT EXISTS (SELECT 1 FROM pgboss.job WHERE name = $4
             AND data->>'changeId' = $2::text AND state IN ('created', 'retry', 'active'))
         RETURNING ${changeColumns}`,
        [organizationId, change.id, errorMessage, STRUCTURAL_CHANGE_QUEUE],
      );
      if (!failed) return;
      if (failed.resourceId) {
        await client.query(
          `UPDATE managed_resources SET status = 'failed', updated_at = clock_timestamp()
           WHERE organization_id = $1 AND environment_id = $2 AND (id = $3 OR ${isBlueprintMember('$4')})`,
          [organizationId, environmentId, failed.resourceId, failed.id],
        );
      }
      await appendAudit(client, environment, failed, 'structural worker', 'structural_change_failed', 'failed', {
        errorMessage,
      });
    });
  }
}

/** Every minute the worker records changes whose job died (`reconcileStuckChangesEverywhere`). */
const STRUCTURAL_RECONCILIATION_QUEUE = 'structural-change-reconciliation';

/**
 * The worker's sweep for changes whose background job died: a change still planning is recorded
 * as failed, one still applying needs recovery (`reconcileStuckChanges`). Pages and other reads
 * show changes as stored; this sweep, and the next request that changes the environment, record
 * the outcome. Projects the signed-in account cannot reach are left alone.
 */
export async function reconcileStuckChangesEverywhere(pool: Pool, hiddenCloudTargetIds: readonly string[] = []) {
  const { rows } = await pool.query<{ organizationId: string; environmentId: string }>(`SELECT DISTINCT
      c.organization_id AS "organizationId", c.environment_id AS "environmentId"
    FROM structural_changes c JOIN environments e ON (e.organization_id, e.id) = (c.organization_id, c.environment_id)
    WHERE c.status IN ('planning', 'applying') AND NOT (e.cloud_target_id = ANY($1::uuid[]))`, [[...hiddenCloudTargetIds]]);
  for (const { organizationId, environmentId } of rows) await reconcileStuckChanges(pool, organizationId, environmentId);
}

export interface UpsertResourceOptions {
  /** Only a linked database-admin cutover rollout may bypass its own admin reservation. */
  bypassAdminMutationId?: string;
  /** Hold the planned structural change before apply until explicitly released by cutover approval. */
  holdAfterPlan?: boolean;
  /** Marks a linked post-SQL retry rollout as already approved with the database password switch-over. */
  preApprovedBy?: string;
  /** Extra details recorded on the `structural_plan_requested` audit entry (for example a database backup choice). */
  auditDetails?: object;
  /** Accepted "Are you sure?" warnings of the request (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
  /** The first image of a new service, read after the spec was checked (`upsertService`). */
  firstImage?: () => FirstImageDeployIntent | undefined;
}

function parseRecoveryRequest(input: unknown): StructuralRecoveryRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidManagedResource('Send a JSON object for structural recovery.');
  }
  const body = input as Record<string, unknown>;
  const { action, confirmationText } = body;
  if (action !== 'abandon_for_replan' && action !== 'reverify_and_resume') {
    throw new InvalidManagedResource('Choose a structural recovery action.');
  }
  const keys = ['action', 'confirmationText'];
  if (action === 'abandon_for_replan') {
    keys.push('evidenceRef', 'explanation', 'backendLockConfirmedFree', 'acceptsReplanResponsibility');
  }
  if (Object.keys(body).some(key => !keys.includes(key))) {
    throw new InvalidManagedResource('The recovery request contains an unknown field.');
  }
  if (confirmationText !== undefined && typeof confirmationText !== 'string') {
    throw new InvalidConfirmationError('The Environment confirmation must be text.');
  }
  if (action === 'reverify_and_resume') return { action, confirmationText };

  const { evidenceRef, explanation, backendLockConfirmedFree, acceptsReplanResponsibility } = body;
  if (typeof evidenceRef !== 'string' || !evidenceRef.trim() || evidenceRef.length > 256) {
    throw new InvalidManagedResource('Say what you checked, in 1 to 256 characters.');
  }
  if (typeof explanation !== 'string' || explanation.trim().length < 10 || explanation.length > 1000) {
    throw new InvalidManagedResource('Say why you are discarding the change, in 10 to 1000 characters.');
  }
  if (backendLockConfirmedFree !== true || acceptsReplanResponsibility !== true) {
    throw new InvalidManagedResource('Confirm that no other run is changing this environment and that you will make a new change if one is still needed.');
  }
  return { action, confirmationText, evidenceRef, explanation, backendLockConfirmedFree, acceptsReplanResponsibility };
}

function notWaiting(change: StructuralChange) {
  return new StalePreviewError(change.status === 'discarded'
    ? 'This change was discarded. Nothing was applied.'
    : 'This change is no longer waiting for approval. Refresh the page to see where it is.');
}

/**
 * Locks a waiting change for an approval or a discard, and checks that the request answers the step
 * the change is at now, with the token that came with that step.
 */
async function lockWaitingChange(client: PoolClient, organizationId: string, changeId: string, approval: ChangeApproval) {
  const { rows: [waiting] } = await client.query<StructuralChange & { token: string | null; heldForAdminMutationId: string | null }>(
    `SELECT ${changeColumns}, confirmation_token::text AS token, held_for_admin_mutation_id AS "heldForAdminMutationId"
     FROM structural_changes WHERE organization_id = $1 AND id = $2 FOR UPDATE`, [organizationId, changeId]);
  if (!waiting || waiting.status !== 'awaiting_confirmation' || !waiting.token) throw notWaiting(waiting ?? { status: 'failed' } as StructuralChange);
  if (waiting.heldForAdminMutationId) {
    throw new InvalidConfirmationError(
      'This structural change is held for a prepared database password cutover and must be released via database cutover approval.',
    );
  }
  const step = waiting.awaitingSetup ? 'records_bucket' : 'change';
  if (approval?.step !== step || approval.previewToken !== waiting.token.toLowerCase()) {
    throw new StalePreviewError(step === 'records_bucket'
      ? 'This change is waiting for its records bucket step, not the one this page showed. Refresh the page and review it again.'
      : approval.step === 'records_bucket'
        ? 'The records bucket step was already approved. The change now has its own preview: refresh the page and review it.'
        : 'The preview changed since this page showed it. Refresh the page and review the new preview.');
  }
  return waiting;
}

function recoveryAuditDetails({ request }: StructuralRecoveryCommand) {
  return request.action === 'abandon_for_replan'
    ? { recoveryAction: request.action, evidenceRef: request.evidenceRef, explanation: request.explanation }
    : { recoveryAction: request.action };
}

export function managedResources(pool: Pool, boss: PgBoss, scope: string | ActorContext) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** Requests (a signed-in actor) answer `waiting_for_change`; internal callers (the workers) wait as before. */
  const requestQueue = (environmentId: string): ChangeQueueScope | undefined =>
    typeof scope === 'string' ? undefined : { organizationId, environmentId, hiddenCloudTargetIds: hiddenTargetsOf(scope) };
  async function withUnlockedEnvironment<T>(environmentId: string,
    run: (client: PoolClient, environment: TargetEnvironment) => Promise<T>,
    bypassAdminMutationId: string | undefined, confirmed: ReadonlySet<string> = new Set()) {
    // Reject an in-flight change before waiting for the Environment row lock.
    await findEnvironment(pool, scope, environmentId);
    await reconcileStuckChanges(pool, organizationId, environmentId);
    await assertUnlocked(pool, organizationId, environmentId, bypassAdminMutationId, true, confirmed);
    return transaction(pool, async client => {
      const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e');
      // Inside the transaction that inserts the change, so an accepted copied-database warning is recorded on it.
      await assertUnlocked(client, organizationId, environmentId, bypassAdminMutationId, true, confirmed);
      return run(client, environment);
    }, requestQueue(environmentId));
  }

  async function insertChange(client: PoolClient, environment: TargetEnvironment,
    resource: ManagedResource, action: StructuralChange['action'],
    heldForAdminMutationId?: string, preApprovedBy?: string) {
    const { rows: [change] } = await client.query<StructuralChange>(`INSERT INTO structural_changes
        (organization_id, environment_id, resource_id, action, status, held_for_admin_mutation_id, confirmed_at)
        VALUES ($1, $2, $3, $4, 'planning', $5, CASE WHEN $6::text IS NOT NULL THEN clock_timestamp() ELSE NULL END)
        RETURNING ${changeColumns}`, [organizationId, environment.id, resource.id, action, heldForAdminMutationId ?? null, preApprovedBy ?? null]);
    return change;
  }

  async function queueChange(client: PoolClient, environment: TargetEnvironment,
    resource: ManagedResource, action: StructuralChange['action'],
    heldForAdminMutationId?: string, preApprovedBy?: string, auditDetails?: object, firstImage?: FirstImageDeployIntent) {
    const change = await insertChange(client, environment, resource, action, heldForAdminMutationId, preApprovedBy);
    // The first deploy of a new service rides on its set-up change, and only the newest change of a
    // service that is not set up carries it: once the service is set up (also by a setup that failed
    // after it reached Google Cloud), a later change is an ordinary settings change and deploys nothing.
    let end: FirstDeployEnd = 'superseded';
    if (firstImage) {
      // A new request with its own image replaces one carried over from an earlier failed setup.
      await client.query(`UPDATE structural_changes SET github_deploy = $3 WHERE organization_id = $1 AND id = $2`,
        [organizationId, change.id, firstImage]);
      end = 'replaced';
    } else if (action === 'plan_apply' && resource.resourceType === 'service') {
      // Trying a failed setup again keeps its first deploy.
      const inherited = await client.query(`UPDATE structural_changes current SET github_deploy = previous.github_deploy - 'requestId'
        FROM (SELECT github_deploy, status, action FROM structural_changes
          WHERE organization_id = $1 AND resource_id = $2 AND id <> $3 ORDER BY created_at DESC, id DESC LIMIT 1) previous
        WHERE current.organization_id = $1 AND current.id = $3 AND previous.status = 'failed'
          AND previous.action = 'plan_apply' AND previous.github_deploy IS NOT NULL
          AND NOT (previous.github_deploy ? 'firstDeploymentId') AND NOT (previous.github_deploy ? 'ended')
          AND EXISTS (SELECT 1 FROM managed_resources r WHERE r.organization_id = $1 AND r.id = $2 AND r.applied_spec IS NULL)`,
      [organizationId, resource.id, change.id]);
      if (inherited.rowCount) end = 'handed_on';
    }
    // Earlier changes of the resource never deploy what they kept.
    await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('ended', $4::text)
      WHERE organization_id = $1 AND resource_id = $2 AND id <> $3 AND github_deploy IS NOT NULL
        AND NOT (github_deploy ? 'firstDeploymentId') AND NOT (github_deploy ? 'ended')`,
    [organizationId, resource.id, change.id, end]);
    const { rows: [carried] } = await client.query<{ firstImage: { image: string; promote: boolean } | null }>(
      `SELECT ${firstImageColumn} FROM structural_changes WHERE organization_id = $1 AND id = $2`, [organizationId, change.id]);
    await enqueue(client, boss, change, 'plan');
    await appendAudit(client, environment, change, actorName, 'structural_plan_requested', 'queued',
      action === 'destroy' ? { action, ...auditDetails } : {
        // Names of plain variables only: their values are configuration, not activity.
        spec: withEnvNamesOnly(resource.spec as Record<string, unknown>),
        ...auditDetails,
        // Applying this change also deploys this image (the preview says so too).
        ...(carried?.firstImage ? { firstImage: { image: carried.firstImage.image, promote: carried.firstImage.promote } } : {}),
        ...(heldForAdminMutationId ? { heldForAdminMutationId } : {}),
        ...(preApprovedBy ? { preApprovedBy } : {}),
      });
    return { resource, change };
  }

  function assertConnected(environment: TargetEnvironment) {
    if (environment.disconnected) throw new InvalidManagedResource('Connect the project before changing Managed Resources.');
  }

  function requestChange(environmentId: string, action: StructuralChange['action'],
    prepare: (client: PoolClient, environment: TargetEnvironment) => Promise<ManagedResource>,
    onQueued?: (client: PoolClient, change: StructuralChange) => Promise<void>,
    options?: UpsertResourceOptions) {
    return withUnlockedEnvironment(environmentId, async (client, environment) => {
      assertConnected(environment);
      const heldForMutation = options?.holdAfterPlan ? options.bypassAdminMutationId : undefined;
      const resource = await prepare(client, environment);
      const result = await queueChange(
        client,
        environment,
        resource,
        action,
        heldForMutation,
        options?.holdAfterPlan ? undefined : options?.preApprovedBy,
        options?.auditDetails,
        options?.firstImage?.(),
      );
      await onQueued?.(client, result.change);
      return result;
    }, options?.bypassAdminMutationId, options?.confirmOverrides);
  }

  function permanentDeleteWarning(resource: Pick<ManagedResource, 'resourceType' | 'name'>): OverridableWarning {
    const kind = resource.resourceType === 'secret' ? 'secret' : resource.resourceType === 'job' ? 'job' : resource.resourceType;
    return {
      code: 'permanent_delete',
      message: resource.resourceType === 'secret'
        ? `This deletes the secret ${resource.name} and every version of it from Google Cloud. It cannot be undone.`
        : `This deletes the ${kind} ${resource.name} from Google Cloud. It cannot be undone.`,
    };
  }

  async function findRemovableResource(client: PoolClient, environmentId: string, resourceId: string,
    accepts: (resource: ManagedResource) => boolean) {
    if (!isUuid(resourceId)) throw new ManagedResourceNotFound('Managed Resource not found.');
    const { rows: [resource] } = await client.query<StoredResource>(`SELECT ${resourceColumns}, adoption, applied_spec AS "appliedSpec"
      FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND id = $3
        AND released_at IS NULL AND (status <> 'healthy' OR applied_spec IS NOT NULL)`, [organizationId, environmentId, resourceId]);
    if (!resource || !accepts(resource)) throw new ManagedResourceNotFound('Managed Resource not found.');
    if (resource.adoption) throw new EnvironmentLockedError('Release the adopted Service first. It then shows as Existing in GCP, where you can delete it from Google Cloud.');
    return resource;
  }

  async function upsertResource(environmentId: string, resourceType: ManagedResourceType, name: string,
    computeDriver: ManagedResource['computeDriver'],
    /** `confirm` asks the request's "Are you sure?" for a warning only the spec builder can see, and records it. */
    prepareSpec: (environment: TargetEnvironment, existing: StoredResource | undefined,
      confirm: (warnings: readonly (OverridableWarning | null)[]) => void) => object | Promise<object>,
    onQueued?: (client: PoolClient, change: StructuralChange) => Promise<void>,
    options?: UpsertResourceOptions) {
    const auditDetails: { acceptedOverrides?: string[] } = { ...options?.auditDetails };
    const confirm = (warnings: readonly (OverridableWarning | null)[]) => {
      const accepted = requireOverrides(options?.confirmOverrides, warnings).map(warning => warning.code);
      if (accepted.length) auditDetails.acceptedOverrides = [...new Set([...(auditDetails.acceptedOverrides ?? []), ...accepted])];
    };
    return requestChange(environmentId, 'plan_apply', async (client, environment) => {
      const warnings: (OverridableWarning | null)[] = [];
      if (resourceType === 'bucket') {
        const system = classifySystemResource(
          { projectId: environment.projectId, kind: 'bucket', name },
          await systemResourceConfig(client, { hiddenCloudTargetIds: hiddenTargetsOf(scope) }),
        );
        if (system) warnings.push(systemResourceWarning(system, 'manage this bucket as a Managed Bucket', environment.name));
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [bucketLockKey(name)]);
        if (!lock.acquired || await hasActiveBucketOperation(client, name)) {
          throw new EnvironmentLockedError('This bucket has an active deletion.');
        }
      }
      if (resourceType === 'service') {
        // Deploying under the webhook receiver's name would replace it, in the project that hosts it.
        if (await isWebhookServiceName(client, environment.projectId, name)) warnings.push(webhookServiceNameWarning(name));
      }
      const accepted = requireOverrides(options?.confirmOverrides, warnings).map(warning => warning.code);
      if (accepted.length) auditDetails.acceptedOverrides = accepted;
      const keys = [organizationId, environmentId, resourceType, name];
      const { rows: [existing] } = await client.query<StoredResource>(`SELECT ${resourceColumns}, adoption, applied_spec AS "appliedSpec"
        FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = $3
          AND name = $4 AND (adoption IS NOT NULL OR status <> 'healthy' OR applied_spec IS NOT NULL)`, keys);
      if (existing?.adoption) throw new EnvironmentLockedError('This Service name belongs to an adopted Service.');
      if (resourceType === 'service') {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`github-deploy/${environment.projectId}/${environment.region}/${name}`]);
        const reservation = await client.query(`SELECT 1 FROM resource_ownership_changes
          WHERE project_id = $1 AND region = $2 AND native_name = $3 AND status IN ${activeOwnershipStatuses}
            AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
          UNION ALL SELECT 1 FROM managed_resources WHERE released_at IS NULL AND adoption IS NOT NULL
            AND adoption #>> '{identity,projectId}' = $1 AND adoption #>> '{identity,region}' = $2
            AND adoption #>> '{identity,nativeName}' = $3 LIMIT 1`,
        [environment.projectId, environment.region, name]);
        if (reservation.rowCount) throw new EnvironmentLockedError('This Service is adopted or has an active ownership change.');
      }
      const spec = await prepareSpec(environment, existing, confirm);
      const { boundWorkloads } = spec as { boundWorkloads?: string[] };
      if (boundWorkloads?.length) {
        const adopted = await client.query(`SELECT 1 FROM managed_resources
          WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NOT NULL AND released_at IS NULL
            AND name = ANY($3::text[]) LIMIT 1`, [organizationId, environmentId, boundWorkloads]);
        if (adopted.rowCount) throw new EnvironmentLockedError('Dependencies cannot be attached to adopted Services.');
      }
      if (resourceType === 'secret' || resourceType === 'service' || resourceType === 'job') {
        // Shared physical-secret exclusion across all organizations and environments in this GCP project.
        const referencedSecrets = new Set<string>();
        if (resourceType === 'secret') {
          referencedSecrets.add(name);
        } else {
          // Plain environment variables (`env`) hold names and values, never a Secret's id: a variable
          // named like a Secret must not take that Secret's lock or wait for its cleanup.
          const specObj = withoutPlainEnv(spec as Record<string, unknown>);
          for (const key of ['secrets', 'secretEnv'] as const) {
            const list = specObj[key];
            if (!Array.isArray(list)) continue;
            for (const item of list) {
              if (typeof item === 'string' && item.trim()) referencedSecrets.add(item.trim());
              else if (item && typeof item === 'object') {
                const entry = item as Record<string, unknown>;
                for (const field of ['secretId', 'name', 'secret', 'secretName'] as const) {
                  const v = entry[field];
                  if (typeof v === 'string' && v.trim()) referencedSecrets.add(v.trim());
                }
              }
            }
          }
          const { rows: activeCleanups } = await client.query<{ destination_secret_id: string }>(
            `SELECT DISTINCT destination_secret_id
             FROM database_admin_mutations
             WHERE project_id = $1
               AND destination_secret_id IS NOT NULL
               AND status = 'failed'
               AND cleanup_state IN ('pending', 'failed')
               AND reservation_released_at IS NULL
               AND (recovery_evidence->'destinationCandidateCleanup'->>'eligible') = 'true'`,
            [environment.projectId],
          );
          const serializedSpec = JSON.stringify(specObj);
          for (const row of activeCleanups) {
            if (serializedSpec.includes(`"${row.destination_secret_id}"`)) {
              referencedSecrets.add(row.destination_secret_id);
            }
          }
        }
        const sortedSecrets = [...referencedSecrets].sort();
        for (const secretId of sortedSecrets) {
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`secret-cleanup/${environment.projectId}/${secretId}`],
          );
        }
        if (sortedSecrets.length > 0) {
          const conflictingCleanup = await client.query(
            `SELECT 1 FROM database_admin_mutations
             WHERE project_id = $1
               AND destination_secret_id = ANY($2::text[])
               AND status = 'failed'
               AND cleanup_state IN ('pending', 'failed')
               AND reservation_released_at IS NULL
               AND (recovery_evidence->'destinationCandidateCleanup'->>'eligible') = 'true'
               AND ($3::uuid IS NULL OR id <> $3::uuid)
             LIMIT 1`,
            [environment.projectId, sortedSecrets, options?.bypassAdminMutationId ?? null],
          );
          if (conflictingCleanup.rowCount) {
            throw new EnvironmentLockedError(
              'A database password candidate cleanup for this Secret is in progress; retry once cleanup completes.',
            );
          }
        }
      }
      if (resourceType === 'service' || resourceType === 'job') {
        await resolveExternalDatabaseIdentities(client, organizationId, environmentId,
          (spec as { externalDatabaseIds?: string[] }).externalDatabaseIds ?? []);
      }
      if (resourceType === 'database') {
        const names = [name, ...((spec as DatabaseSpec).readReplicas ?? []).map(replica => replica.name)].sort();
        for (const instanceName of names) {
          const { rows: [lock] } = await client.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
            ['database-admin/' + environment.projectId + '/' + instanceName],
          );
          if (!lock.acquired) throw new EnvironmentLockedError('This Cloud SQL instance name is reserved by another change.');
        }
        const reserved = await client.query(`
          SELECT 1 FROM database_admin_mutations WHERE project_id=$1 AND instance_name=ANY($2::text[])
            AND reservation_released_at IS NULL
          UNION ALL SELECT 1 FROM operations
            WHERE operation_type='db_clone' AND status IN ('awaiting_confirmation','queued','running')
              AND parameters->>'targetProjectId'=$1 AND parameters->>'targetInstanceName'=ANY($2::text[])
          UNION ALL SELECT 1 FROM operations
            WHERE operation_type='db_promote_replica' AND status IN ('awaiting_confirmation','queued','running')
              AND parameters->>'projectId'=$1 AND resource_name=ANY($2::text[])
          LIMIT 1`, [environment.projectId, names]);
        if (reserved.rowCount) throw new EnvironmentLockedError('This Cloud SQL instance name has an active database operation or administration mutation.');
        const collision = await client.query(`
          SELECT 1 FROM managed_resources mr
          JOIN environments e ON (e.organization_id,e.id)=(mr.organization_id,mr.environment_id)
          JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
          WHERE ct.project_id=$1 AND mr.resource_type='database' AND mr.status <> 'destroyed'
            AND (mr.organization_id,mr.environment_id,mr.name) <> ($3::uuid,$4::uuid,$5::text)
            AND ${databaseNameMatchesSql('$2')}
          UNION ALL
          SELECT 1 FROM external_resources er
          JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(er.organization_id,er.cloud_target_id)
          WHERE ct.project_id=$1 AND ct.disconnected_at IS NULL
            AND er.resource_type='database' AND er.native_name=ANY($2::text[])
          LIMIT 1`,
          [environment.projectId, names, organizationId, environmentId, name]);
        if (collision.rowCount) throw new InvalidManagedResource('Cloud SQL instance names must be unique within the project.');
      }
      if (resourceType !== 'database') {
        if (resourceType === 'job') {
          const { rows: [lock] } = await client.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
            [physicalJobLockKey(environment.projectId, environment.region, name)]);
          if (!lock.acquired) throw new EnvironmentLockedError('This Job has an active mutation.');
        }
        if (await hasPhysicalCollision(client, environment, resourceType, name, true, existing?.appliedSpec == null)) {
          throw new InvalidManagedResource(`The name "${name}" is already in use for a ${resourceType}.`);
        }
      }
      const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'pending')
        ON CONFLICT (organization_id, environment_id, resource_type, name)
        DO UPDATE SET spec = EXCLUDED.spec, status = 'pending', deletion_choice = NULL, updated_at = clock_timestamp()
        RETURNING ${resourceColumns}`, [...keys, computeDriver, spec]);
      return resource;
    }, onQueued, { ...options, auditDetails });
  }

  async function releasePreparedCutoverChange(changeId: string, adminMutationId: string, approvedBy: string) {
    const pending = await findChange(pool, scope, changeId);
    if (pending.status !== 'awaiting_confirmation') {
      throw new InvalidConfirmationError('Prepared cutover change is no longer awaiting release.');
    }
    return transaction(pool, async client => {
      const environment = await findEnvironment(client, scope, pending.environmentId, 'FOR UPDATE OF e');
      const { rows: [change] } = await client.query<StructuralChange>(`UPDATE structural_changes
        SET status = 'applying', confirmed_at = clock_timestamp(), confirmation_token = NULL
        WHERE organization_id = $1 AND id = $2
          AND status = 'awaiting_confirmation'
          AND confirmation_token IS NOT NULL
          AND held_for_admin_mutation_id = $3
        RETURNING ${changeColumns}`, [organizationId, changeId, adminMutationId]);
      if (!change) {
        throw new InvalidConfirmationError('Prepared cutover change cannot be released for this mutation.');
      }
      await enqueue(client, boss, change, 'apply');
      await appendAudit(client, environment, change, approvedBy || actorName, 'structural_change_confirmed', 'queued', {
        diffSummary: change.diffSummary, planOutput: change.planOutput, approvedBy, adminMutationId,
      });
      return change;
    });
  }

  function assertBlueprintActor() {
    if (typeof scope === 'string') throw new AuthorizationError('Authentication is required.', 401);
  }

  return {
    async previewBlueprint(environmentId: string, input: unknown): Promise<BlueprintPreviewResponse> {
      const { blueprintId, params, requestId = randomUUID() } = parseBlueprintPreviewRequest(input);
      const blueprint = getBlueprintDefinition(blueprintId)!;
      // Named for the launch that will carry this requestId, so the preview shows the exact names.
      const resources = expandBlueprint(blueprintId, params, requestId);
      const environment = await findEnvironment(pool, scope, environmentId);
      const blockers: BlueprintPreviewResponse['blockers'] = [];
      try {
        assertBlueprintActor();
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        blockers.push({ error: error.message, code: 'launch_forbidden' });
      }
      if (environment.disconnected) {
        blockers.push({ error: 'Connect the project before launching a Blueprint.', code: 'target_disconnected' });
      }
      try {
        // A preview only: the copied-database warning is asked when the Blueprint is launched.
        await assertUnlocked(pool, organizationId, environmentId, undefined, false, null);
      } catch (error) {
        if (!(error instanceof EnvironmentLockedError)) throw error;
        blockers.push({ error: error.message, code: 'environment_locked' });
      }
      // Warnings (a service under the webhook receiver's name) are asked when the Blueprint is launched.
      for (const { message, code } of (await checkBlueprintResources(pool, environment, resources)).blockers) {
        blockers.push({ error: message, code });
      }
      return { blueprint, requestId, resources, canLaunch: blockers.length === 0, blockers, cost: blueprintCost(resources, environment.region) };
    },

    async launchBlueprint(environmentId: string, input: unknown): Promise<BlueprintLaunchResponse> {
      if (typeof scope === 'string') throw new AuthorizationError('Authentication is required.', 401);
      const { body, confirmed } = splitConfirmOverrides(input);
      const { blueprintId, params, requestId, confirmPublicAccess } = parseBlueprintLaunchRequest(body);
      const blueprint = getBlueprintDefinition(blueprintId)!;
      const expanded = expandBlueprint(blueprintId, params, requestId);
      // A new Public service needs the explicit confirmation, as for a Deploy.
      authorizePublicAccess({ wasPublic: false, isPublic: blueprintHasPublicService(expanded), confirmPublicAccess });
      const paramsHash = createHash('sha256').update(JSON.stringify({ blueprintId, version: blueprint.version, params })).digest('hex');
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e FOR SHARE OF ct');
        assertBlueprintActor();
        const { rows: [previous] } = await client.query<{ launchId: string; paramsHash: string; changeId: string }>(`
          SELECT id AS "launchId", params_hash AS "paramsHash", structural_change_id AS "changeId"
          FROM blueprint_launches WHERE organization_id = $1 AND environment_id = $2 AND request_id = $3`,
        [organizationId, environmentId, requestId]);
        if (previous) {
          if (previous.paramsHash !== paramsHash) {
            throw new BlueprintError('request_conflict', 'This requestId already belongs to a different Blueprint request.', 409);
          }
          const { rows: resources } = await client.query<ManagedResource>(`
            SELECT ${resourceColumns} FROM managed_resources
            WHERE organization_id = $1 AND environment_id = $2 AND id IN (
              SELECT managed_resource_id FROM blueprint_launch_resources WHERE organization_id = $1 AND environment_id = $2 AND launch_id = $3
            ) ORDER BY (SELECT ordinal FROM blueprint_launch_resources
              WHERE organization_id = $1 AND environment_id = $2 AND launch_id = $3 AND managed_resource_id = managed_resources.id)`,
          [organizationId, environmentId, previous.launchId]);
          return { launchId: previous.launchId, change: await findChange(client, scope, previous.changeId), resources, replayed: true };
        }
        if (environment.disconnected) {
          throw new BlueprintError('target_disconnected', 'Connect the project before launching a Blueprint.', 409);
        }
        await assertUnlocked(client, organizationId, environmentId, undefined, false, confirmed);
        await lockBlueprintResources(client, environment, expanded);
        const { blockers: [blocker], warnings } = await checkBlueprintResources(client, environment, expanded);
        if (blocker) throw blocker;
        const acceptedOverrides = requireOverrides(confirmed, warnings).map(warning => warning.code);

        const resources: ManagedResource[] = [];
        for (const { resourceType, spec } of expanded) {
          const driver = 'computeDriver' in spec ? spec.computeDriver : null;
          const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
            (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
            VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING ${resourceColumns}`,
          [organizationId, environmentId, resourceType, spec.name, driver, spec]);
          resources.push(resource);
        }
        const change = await insertChange(client, environment, resources[0], 'plan_apply');
        const { rows: [{ id: launchId }] } = await client.query<{ id: string }>(`
          INSERT INTO blueprint_launches
            (organization_id, environment_id, blueprint_id, blueprint_version, request_id, params_hash, structural_change_id, actor)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [organizationId, environmentId, blueprintId, blueprint.version, requestId, paramsHash, change.id, actorName]);
        for (const [ordinal, resource] of resources.entries()) {
          await client.query(`INSERT INTO blueprint_launch_resources
            (organization_id, environment_id, launch_id, managed_resource_id, resource_key, ordinal)
            VALUES ($1, $2, $3, $4, $5, $6)`, [organizationId, environmentId, launchId, resource.id, expanded[ordinal].key, ordinal]);
        }
        await enqueue(client, boss, change, 'plan');
        await appendAudit(client, environment, change, actorName, 'blueprint_launch', 'queued', {
          launchId, blueprintId, blueprintVersion: blueprint.version, requestId, resourceIds: resources.map(resource => resource.id),
          ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
        });
        return { launchId, change, resources, replayed: false };
      }, requestQueue(environmentId));
    },
    upsertResource,
    releasePreparedCutoverChange,

    async createServiceFromGitHub(environmentId: string, raw: unknown,
      resolveBranch: (installationId: string, repositoryId: string, repository: string, branch: string,
        strategy: DeploymentSourceConfig['buildStrategy'] | 'auto') => Promise<{ commitSha: string; buildStrategy: DeploymentSourceConfig['buildStrategy'] }>) {
      const { body: input, confirmed } = splitConfirmOverrides(raw);
      const body = input as Record<string, unknown> | null;
      const { requestId, name, repository, branch, installationId, repositoryId, buildStrategy, automaticDeploy, pushDetection, confirmationText, env } = body ?? {};
      if (typeof requestId !== 'string' || !isUuid(requestId) || !isGitHubId(installationId) || !isGitHubId(repositoryId) ||
          typeof automaticDeploy !== 'boolean') {
        throw new InvalidDeploymentConfig('Choose a connected GitHub repository and specify automatic deployment. A valid request ID is required.');
      }
      const id = requestId.toLowerCase();
      const selection = parseDeploymentSource({ sourceType: 'git_cloud_build', repo: repository, branch,
        buildStrategy: buildStrategy === 'auto' ? 'dockerfile' : buildStrategy, automaticDeploy, pushDetection,
        githubInstallationId: installationId, githubRepositoryId: repositoryId });
      const requestedStrategy = buildStrategy === 'auto' ? buildStrategy : selection.buildStrategy;
      // Who can reach the new service. Omitted means the Deploy flow's default, authenticated (all
      // ingress, IAM-checked callers). Public also grants allUsers the invoker role, which needs the
      // explicit `confirmPublicAccess: true` (a new service is never already Public).
      const exposure = body?.exposure === undefined ? DEFAULT_SERVICE_EXPOSURE : body.exposure;
      if (exposure !== 'internal' && exposure !== 'authenticated' && exposure !== 'public') {
        throw new InvalidDeploymentConfig('Choose who can reach the service: internal, authenticated or public.');
      }
      // Plain environment variables, with the same rules as Edit configuration (`parseServiceSpec`).
      const spec = parseServiceSpec({ name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
        minInstances: 0, maxInstances: 3, ...exposureServiceFields(exposure as ServiceExposure), ...(env === undefined ? {} : { env }) });
      // A repeated request must ask for the same variables. Only a digest is kept with the request.
      const envDigest = spec.env?.length ? createHash('sha256').update(JSON.stringify(spec.env)).digest('hex') : null;
      authorizePublicAccess({ wasPublic: false, isPublic: spec.allowUnauthenticated === true,
        confirmPublicAccess: body?.confirmPublicAccess });

      function confirmProtection(environment: TargetEnvironment) {
        if (environment.protectionTier !== 'protected') return null;
        if (confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact protected Environment name to authorize the Git source.');
        }
        return environment.name;
      }

      async function previousRequest(db: Pool | PoolClient) {
        const { rows: [previous] } = await db.query<{ resourceId: string; name: string; config: unknown; requestedStrategy: string;
          ingress: string | null; allowUnauthenticated: boolean; envDigest: string | null }>(`
          SELECT resource_id AS "resourceId", github_deploy->>'name' AS name, github_deploy->'config' AS config,
            github_deploy->>'envDigest' AS "envDigest",
            github_deploy->>'requestedStrategy' AS "requestedStrategy", github_deploy->>'ingress' AS ingress,
            COALESCE((github_deploy->>'allowUnauthenticated')::boolean, false) AS "allowUnauthenticated"
          FROM structural_changes WHERE organization_id = $1 AND environment_id = $2
            AND github_deploy IS NOT NULL AND github_deploy->>'requestId' = $3`, [organizationId, environmentId, id]);
        if (!previous) return undefined;
        const saved = parseDeploymentSource(previous.config);
        // An omitted detection mode replays the original default, including pre-polling requests.
        const replay = selection.automaticDeploy && !selection.pushDetection && saved.pushDetection === 'poll'
          ? { ...selection, pushDetection: 'poll' as const } : selection;
        if (previous.name !== spec.name || (previous.requestedStrategy ?? saved.buildStrategy) !== requestedStrategy ||
            (previous.ingress !== null && previous.ingress !== spec.ingress) ||
            previous.allowUnauthenticated !== (spec.allowUnauthenticated === true) || (previous.envDigest ?? null) !== envDigest ||
            !isDeepStrictEqual({ ...saved, buildStrategy: selection.buildStrategy }, replay)) {
          throw new DeploymentConflict('This request ID was already used for a different GitHub deployment.');
        }
        return { resourceId: previous.resourceId };
      }

      const initial = await findEnvironment(pool, scope, environmentId);
      confirmProtection(initial);
      // Before anything is answered and before GitHub is asked anything: the signed-in Google
      // account needs its own connection to the installation. One another account connected is
      // answered like one that does not exist, also when the request repeats an earlier one.
      await requireGitHubConnection(pool, organizationId, installationId, githubConnectionAccount(scope));
      const existing = await previousRequest(pool);
      if (existing) return existing;
      assertConnected(initial);
      const resolved = await resolveBranch(installationId, repositoryId, selection.repo, selection.branch, requestedStrategy);
      const commitSha = parseCommitSha(resolved.commitSha);
      const config = parseDeploymentSource({ ...selection,
        ...(selection.automaticDeploy && !selection.pushDetection ? { pushDetection: 'poll' } : {}),
        buildStrategy: requestedStrategy === 'auto' ? resolved.buildStrategy : requestedStrategy });

      await reconcileStuckChanges(pool, organizationId, environmentId);
      return transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`github-deploy-request/${organizationId}/${environmentId}/${id}`]);
        const previous = await previousRequest(client);
        if (previous) return previous;
        const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e');
        const protectedName = confirmProtection(environment);
        assertConnected(environment);
        await assertUnlocked(client, organizationId, environment.id, undefined, true, confirmed);
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`github-deploy/${environment.projectId}/${environment.region}/${spec.name}`]);
        const accepted = requireOverrides(confirmed, [
          await isWebhookServiceName(client, environment.projectId, spec.name) && webhookServiceNameWarning(spec.name),
        ]).map(warning => warning.code);
        const collision = await client.query(`
          SELECT 1 FROM managed_resources mr
          JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
          WHERE ct.project_id = $1 AND ct.default_region = $2 AND mr.resource_type = 'service' AND mr.name = $3
          UNION ALL
          SELECT 1 FROM external_resources er
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
          WHERE ct.project_id = $1 AND ct.disconnected_at IS NULL AND er.resource_type = 'service'
            AND er.region = $2 AND er.native_name = $3
          LIMIT 1`, [environment.projectId, environment.region, spec.name]);
        if (collision.rowCount) throw new DeploymentConflict('A Cloud Run Service with this name already exists in the target project and region.');
        await assertNoBoundSecretEnvClash(client, organizationId, environment.id, spec);

        const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
          (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
          VALUES ($1, $2, 'service', $3, $4, $5, 'pending')
          ON CONFLICT (organization_id, environment_id, resource_type, name) DO NOTHING
          RETURNING ${resourceColumns}`, [organizationId, environment.id, spec.name, spec.computeDriver, spec]);
        if (!resource) throw new DeploymentConflict('A Managed Service with this name already exists.');
        const { change } = await queueChange(client, environment, resource, 'plan_apply', undefined, undefined,
          accepted.length ? { acceptedOverrides: accepted } : undefined);
        await client.query(`UPDATE structural_changes SET github_deploy = $3 WHERE organization_id = $1 AND id = $2`,
          [organizationId, change.id, { requestId: id, name: spec.name, ingress: spec.ingress,
            ...(spec.allowUnauthenticated === true ? { allowUnauthenticated: true } : {}), ...(envDigest ? { envDigest } : {}),
            config, requestedStrategy, commitSha, actor: actorName, protectedName }]);
        return { resourceId: resource.id };
      }, requestQueue(environmentId));
    },

    /**
     * Creates or updates a Managed Service. A new service may carry `firstImage: { image,
     * confirmationText, promote }`: the image is then deployed by the worker as soon as the service
     * is set up, in the same transaction that records the setup (`queueProvisionedFirstDeployment`).
     * Nothing waits on the browser, so closing the Deploy page never leaves the service on Google's
     * placeholder. The image is checked here with the same rules as "Deploy image" on a service.
     */
    upsertService(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const spec = parseServiceSpec(input);
      const confirmPublicAccess = (input as { confirmPublicAccess?: unknown }).confirmPublicAccess;
      const firstImage = parseFirstImageRequest((input as { firstImage?: unknown }).firstImage);
      const isPublic = spec.allowUnauthenticated === true;
      let intent: FirstImageDeployIntent | undefined;
      return upsertResource(environmentId, 'service', spec.name, spec.computeDriver, async (environment, existing) => {
        // Keeping an already-Public service Public (any later edit) needs no new confirmation.
        authorizePublicAccess({ wasPublic: serviceExposure(existing?.spec) === 'public', isPublic, confirmPublicAccess });
        if (firstImage) {
          if (existing?.appliedSpec != null) {
            throw new InvalidManagedResource(`${spec.name} already exists. Deploy the image to it from Deploy instead.`);
          }
          const protectedName = environment.protectionTier === 'protected' ? environment.name : null;
          if (firstImage.confirmationText !== (protectedName ?? firstImage.image)) {
            throw new InvalidConfirmationError(protectedName
              ? 'Enter the exact protected Environment name to confirm the deploy.'
              : 'Enter the exact image digest reference to confirm the deploy.');
          }
          if (protectedName && firstImage.promote) {
            throw new InvalidManagedResource(
              `${protectedName} is a protected Environment: a new service's first image starts without traffic. Move traffic from the service's Deployments tab afterwards.`);
          }
          intent = { kind: 'image', image: firstImage.image, promote: firstImage.promote, actor: actorName, protectedName };
        }
        await assertNoBoundSecretEnvClash(pool, organizationId, environment.id, spec);
        await assertInvokersAreServices(pool, organizationId, environment.id, spec.invokers ?? [], serviceInvokers(existing?.spec));
        return spec;
      }, undefined, { confirmOverrides, firstImage: () => intent });
    },

    removeService(environmentId: string, serviceId: string, confirmOverrides?: ReadonlySet<string>) {
      return withUnlockedEnvironment(environmentId, async (client, environment) => {
        const { appliedSpec, ...resource } = await findRemovableResource(client, environmentId, serviceId,
          candidate => candidate.resourceType === 'service');
        if (appliedSpec !== null) {
          assertConnected(environment);
          // Nothing is deleted from Google Cloud by a bare request: the flag must be explicit.
          const accepted = requireOverrides(confirmOverrides, [permanentDeleteWarning(resource)]).map(warning => warning.code);
          return queueChange(client, environment, resource, 'destroy', undefined, undefined, { acceptedOverrides: accepted });
        }
        if (resource.status !== 'failed') throw new EnvironmentLockedError('This Managed Service is still being provisioned.');
        await client.query(`DELETE FROM managed_resources
          WHERE organization_id = $1 AND environment_id = $2 AND id = $3`, [organizationId, environmentId, serviceId]);
        await forgetCallers(client, organizationId, environmentId, [resource.name]);
        await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
          actor, action, outcome, details)
          VALUES ($1, $2, $3, $4, $5, 'managed_service_deleted', 'succeeded', $6)`,
        [organizationId, environment.applicationId, environmentId, environment.cloudTargetId,
          actorName, { resourceId: serviceId, name: resource.name }]);
        return { deleted: true as const };
      }, undefined, confirmOverrides);
    },

    /**
     * Stages the removal of one Managed Resource. A database is only removed with a confirmed backup
     * choice (`databaseBackup`), which is stored on its row for the worker and recorded in the audit
     * entry; the worker refuses to delete a Cloud SQL instance whose row carries no choice.
     */
    removeResource(environmentId: string, resourceId: string, accepts: (resource: ManagedResource) => boolean,
      databaseBackupFor?: (resource: ManagedResource) => DatabaseDeletionBackup, confirmOverrides?: ReadonlySet<string>) {
      const auditDetails: { databaseBackup?: DatabaseDeletionBackup; acceptedOverrides?: string[] } = {};
      return requestChange(environmentId, 'destroy', async client => {
        const { appliedSpec, ...resource } = await findRemovableResource(client, environmentId, resourceId, accepts);
        if (resource.resourceType === 'database' && appliedSpec?.deletionProtection === true) {
          throw new InvalidManagedResource('Apply database settings with deletion protection disabled before removing the database.');
        }
        if (resource.resourceType === 'database') {
          const backup = databaseBackupFor?.(resource);
          if (!backup) {
            throw new DatabaseDeleteRequestError('backup_choice_required',
              'Choose what happens to the data: keep a final backup (and for how many days), or delete without a final backup.');
          }
          // Deleting without a final backup is the user's choice, asked once more as a warning.
          const accepted = requireOverrides(confirmOverrides, [backup.mode === 'none' && {
            code: 'skip_safety_step',
            message: `${resource.name} is deleted without a final backup. Its data and all of its backups are gone for good.`,
          }]).map(warning => warning.code);
          if (accepted.length) auditDetails.acceptedOverrides = accepted;
          const choice: DatabaseDeletionChoice = { backup, confirmedBy: actorName, confirmedAt: new Date().toISOString() };
          await client.query(`UPDATE managed_resources SET deletion_choice = $4
            WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
          [organizationId, environmentId, resource.id, choice]);
          auditDetails.databaseBackup = backup;
        } else if (resource.resourceType !== 'bucket') {
          // A bucket and a database are confirmed by their typed name. Everything else needs the explicit flag.
          auditDetails.acceptedOverrides = requireOverrides(confirmOverrides, [permanentDeleteWarning(resource)])
            .map(warning => warning.code);
        }
        return resource;
      }, undefined, { auditDetails, confirmOverrides });
    },

    async listForEnvironment(environmentId: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<Omit<ManagedResource, 'adoption'> & { adoption: ManagedResource['adoption'] | null }>(
        `SELECT ${resourceColumns}, adoption,
        CASE WHEN resource_type='database' THEN applied_spec END AS "appliedSpec",
        CASE WHEN applied_spec IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'boundWorkloads', applied_spec->'boundWorkloads',
          'externalDatabaseIds', applied_spec->'externalDatabaseIds',
          'hasValue', applied_spec->'hasValue',
          'version', applied_spec->'version',
          'schedule', applied_spec->'schedule',
          'readReplicas', CASE WHEN resource_type='database' THEN applied_spec->'readReplicas' END
        )) END AS "appliedTopology" FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2 AND released_at IS NULL AND (status <> 'healthy' OR applied_spec IS NOT NULL)
        ORDER BY resource_type, name, id`, [organizationId, environmentId]);
      // A stored summary can name a dependency in a project this account cannot reach.
      const hidden = typeof scope === 'string' ? [] : hiddenTargetsOf(scope);
      for (const row of rows) row.adoption = await adoptionSummaryForReader(pool, organizationId, hidden, row.adoption);
      return rows.map(({ adoption, ...resource }): ManagedResource => adoption ? {
        ...resource,
        adoption,
        releasedAt: null,
        capabilities: {
          canEdit: false, canDeploy: false, canDestroy: false, canAttachDependencies: false, canRelease: true,
        },
      } : resource);
    },

    // Reads write nothing: a change whose job died is recorded by the worker's sweep
    // (`reconcileStuckChangesEverywhere`) and by the next request that changes its environment.
    async listChangesForEnvironment(environmentId: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<StructuralChange>(`SELECT ${changeColumns} FROM structural_changes
        WHERE organization_id = $1 AND environment_id = $2 ORDER BY created_at DESC, id`, [organizationId, environmentId]);
      return rows;
    },

    getChange(changeId: string) {
      return findChange(pool, scope, changeId);
    },

    async reconcileChange(changeId: string, input: unknown): Promise<StructuralRecoveryAccepted> {
      if (typeof scope === 'string') throw new AuthorizationError('Authentication required.', 401);
      const request = parseRecoveryRequest(input);
      const pending = await findChange(pool, scope, changeId);
      await reconcileStuckChanges(pool, organizationId, pending.environmentId);
      return transaction(pool, async client => {
        const change = await findChange(client, scope, changeId, 'FOR UPDATE');
        if (change.status !== 'recovery_required') {
          throw new StructuralRecoveryConflictError('This structural change is not awaiting recovery.');
        }
        const environment = await findEnvironment(client, scope, change.environmentId, 'FOR SHARE OF e, ct');
        if (environment.protectionTier === 'protected' && request.confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to confirm recovery.');
        }
        const pending = await client.query(`SELECT 1 FROM pgboss.job WHERE name = $1
          AND data->>'organizationId' = $2 AND data->>'changeId' = $3 AND data->>'phase' = 'reconcile'
          AND state IN ('created', 'retry', 'active') LIMIT 1`, [STRUCTURAL_CHANGE_QUEUE, organizationId, changeId]);
        if (pending.rowCount) throw new StructuralRecoveryConflictError('Recovery is already queued for this structural change.');
        const recovery = { request, actor: scope.actor };
        await appendAudit(client, environment, change, recovery.actor, 'structural_change_recovery_requested',
          'queued', recoveryAuditDetails(recovery));
        await enqueue(client, boss, change, recovery);
        return { change, recoveryAction: request.action };
      }, requestQueue(pending.environmentId));
    },

    /**
     * Approves the step of a waiting change that the page showed: `records_bucket` (create Soldeck's
     * records bucket, then preview) or `change` (apply the preview). The request carries the token
     * that came with that step; a repeated or stale request (a second tab, a page that still shows an
     * earlier step) is refused and changes nothing.
     */
    async confirmChange(changeId: string, approval: ChangeApproval, confirmOverrides: ReadonlySet<string> = new Set()) {
      const pending = await findChange(pool, scope, changeId);
      if (pending.status !== 'awaiting_confirmation') throw notWaiting(pending);
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, pending.environmentId, 'FOR UPDATE OF e');
        const waiting = await lockWaitingChange(client, organizationId, changeId, approval);
        // A change planned before this database was found to be a copy asks first; one requested
        // after the warning was accepted already carries it.
        const recorded = await changeConfirmedOverrides(client, organizationId, changeId);
        const copied = await assertEnvironmentNotInConflict(client, organizationId, environment.id,
          new Set([...confirmOverrides, ...recorded]));
        if (copied.length && !recorded.includes('copied_database')) {
          await client.query(`UPDATE structural_changes SET confirmed_overrides = array_append(confirmed_overrides, 'copied_database')
            WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
        }
        // A Protected Environment asks for its name; a Standard one that reviews its changes asks for a click.
        if (environment.protectionTier === 'protected' && approval.confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to confirm this change.');
        }
        if (waiting.awaitingSetup) {
          const { rows: [setup] } = await client.query<StructuralChange>(`UPDATE structural_changes
            SET status = 'planning', setup_approved_at = clock_timestamp(), confirmation_token = NULL,
                diff_summary = NULL, plan_output = NULL
            WHERE organization_id = $1 AND id = $2
            RETURNING ${changeColumns}`, [organizationId, changeId]);
          // Approving the setup approves the records bucket only. The change is previewed next and waits again.
          await enqueue(client, boss, setup, 'plan');
          await appendAudit(client, environment, setup, actorName, 'structural_setup_approved', 'queued', {
            planOutput: waiting.planOutput,
          });
          return setup;
        }
        const { rows: [change] } = await client.query<StructuralChange>(`UPDATE structural_changes
          SET status = 'applying', confirmed_at = clock_timestamp(), confirmation_token = NULL
          WHERE organization_id = $1 AND id = $2
          RETURNING ${changeColumns}`, [organizationId, changeId]);
        await enqueue(client, boss, change, 'apply');
        await appendAudit(client, environment, change, actorName, 'structural_change_confirmed', 'queued', {
          diffSummary: change.diffSummary, planOutput: change.planOutput,
        });
        return change;
      }, requestQueue(pending.environmentId));
    },

    /**
     * Discards a change that waits for approval: the preview is dropped, nothing reaches Google
     * Cloud, and the Environment is free again. The resource goes back to what Soldeck last applied;
     * a resource that was never applied (this change would have created it) is removed from Soldeck.
     * The page sends the token of the step it shows, as for approving.
     */
    async discardChange(changeId: string, approval: ChangeApproval) {
      const pending = await findChange(pool, scope, changeId);
      if (pending.status !== 'awaiting_confirmation') throw notWaiting(pending);
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, pending.environmentId, 'FOR UPDATE OF e');
        const waiting = await lockWaitingChange(client, organizationId, changeId, approval);
        const keys = [organizationId, environment.id];
        const { rows: changed } = await client.query<StoredResource & { applied: boolean }>(`SELECT ${resourceColumns},
            applied_spec AS "appliedSpec", applied_spec IS NOT NULL AS applied
          FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
            AND (id = $3 OR ${isBlueprintMember('$4')}) FOR UPDATE`, [...keys, waiting.resourceId, changeId]);
        const { rows: [{ earlier }] } = await client.query<{ earlier: boolean }>(`SELECT EXISTS (SELECT 1 FROM structural_changes
          WHERE organization_id = $1 AND environment_id = $2 AND resource_id = $3 AND id <> $4) AS earlier`,
        [...keys, waiting.resourceId, changeId]);
        const { rows: [{ failedBefore }] } = await client.query<{ failedBefore: boolean }>(`SELECT COALESCE((SELECT status = 'failed'
          FROM structural_changes WHERE organization_id = $1 AND environment_id = $2 AND resource_id = $3 AND id <> $4
          ORDER BY created_at DESC, id DESC LIMIT 1), false) AS "failedBefore"`, [...keys, waiting.resourceId, changeId]);
        // Record the decision first: removing a never-applied resource below also removes its change row.
        // A first image it carried is dropped with it (`firstImage.outcome` says `discarded`).
        const { rows: [discarded] } = await client.query<StructuralChange>(`UPDATE structural_changes
          SET status = 'discarded', confirmation_token = NULL, completed_at = clock_timestamp(),
            github_deploy = CASE WHEN github_deploy IS NULL OR github_deploy ? 'firstDeploymentId' OR github_deploy ? 'ended'
              THEN github_deploy ELSE github_deploy || jsonb_build_object('ended', 'discarded') END
          WHERE organization_id = $1 AND id = $2 RETURNING ${changeColumns}`, [organizationId, changeId]);
        const removed: StoredResource[] = [];
        for (const resource of changed) {
          if (!resource.applied && (resource.id !== waiting.resourceId || !earlier)) {
            // This change would have created it, and nothing else of it exists: Soldeck forgets it.
            removed.push(resource);
            continue;
          }
          // Back to what Soldeck last applied; a resource never applied keeps its spec and its earlier failure.
          await client.query(`UPDATE managed_resources SET spec = COALESCE(applied_spec, spec),
              status = CASE WHEN applied_spec IS NULL OR $4::boolean THEN 'failed' ELSE 'healthy' END,
              deletion_choice = NULL, updated_at = clock_timestamp()
            WHERE organization_id = $1 AND environment_id = $2 AND id = $3`, [...keys, resource.id, failedBefore]);
        }
        // A database password change waiting on this change's app update stops at its recovery step.
        await client.query(`UPDATE database_admin_mutations SET reconcile_after = clock_timestamp()
          WHERE organization_id = $1 AND (rollout_change_id = $2 OR cutover_plan_change_id = $2)`, [organizationId, changeId]);
        const removedFromSoldeck = removed.map(resource => resource.name);
        await appendAudit(client, environment, discarded, actorName, 'structural_change_discarded', 'discarded', {
          action: waiting.action, step: waiting.awaitingSetup ? 'records_bucket' : 'change',
          diffSummary: waiting.diffSummary, planOutput: waiting.planOutput,
          ...(removed.length ? { removedFromSoldeck } : {}),
        });
        if (removed.length) {
          await client.query(`DELETE FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
            AND id = ANY($3::uuid[])`, [...keys, removed.map(resource => resource.id)]);
          await forgetCallers(client, organizationId, waiting.environmentId,
            removed.filter(resource => resource.resourceType === 'service').map(resource => resource.name));
        }
        return { ...discarded, ...(removed.length ? { removedFromSoldeck } : {}) };
      }, requestQueue(pending.environmentId));
    },
  };
}

/**
 * The backup choice confirmed for each database of an environment, by Cloud SQL instance name.
 * Only these instances may be deleted by the runner; see `CloudSqlInstanceDeletion`.
 */
export async function confirmedDatabaseDeletions(db: Pool | PoolClient, organizationId: string, environmentId: string) {
  const { rows } = await db.query<{ name: string; deletionChoice: unknown }>(`SELECT name, deletion_choice AS "deletionChoice"
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'database'
      AND adoption IS NULL AND released_at IS NULL AND deletion_choice IS NOT NULL ORDER BY name, id`,
  [organizationId, environmentId]);
  return rows.flatMap(({ name, deletionChoice }): CloudSqlInstanceDeletion[] => {
    const choice = parseStoredDeletionChoice(deletionChoice);
    return choice ? [{ instanceName: name, backup: choice.backup }] : [];
  });
}

/** A Service's plain variable must not take the name a Secret bound to it is injected under. */
async function assertNoBoundSecretEnvClash(db: Pool | PoolClient, organizationId: string, environmentId: string,
  spec: { name: string; env?: { name: string }[] }) {
  if (!spec.env?.length) return;
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'secret' AND released_at IS NULL
      AND spec->'boundWorkloads' ? $3`, [organizationId, environmentId, spec.name]);
  const injected = new Map(rows.map(row => [secretEnvVarName(row.name), row.name]));
  const clash = spec.env.find(variable => injected.has(variable.name));
  if (clash) throw new InvalidManagedResource(secretEnvClash.variable(clash.name, injected.get(clash.name)!));
}

/**
 * Removes services that are gone from every other service's "Services that may call it", in the
 * saved and the applied settings. Their permission already went with them (a plan names only the
 * services that exist), so the applied settings stay true; a new service that later takes the
 * name is not given a permission nobody asked for it.
 */
async function forgetCallers(db: Pool | PoolClient, organizationId: string, environmentId: string, names: readonly string[]) {
  if (!names.length) return;
  for (const column of ['spec', 'applied_spec'] as const) {
    await db.query(`UPDATE managed_resources SET ${column} = CASE
        WHEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${column}->'invokers') AS caller(caller_name)
          WHERE caller.caller_name <> ALL($3::text[])) THEN ${column} - 'invokers'
        ELSE jsonb_set(${column}, '{invokers}', (SELECT jsonb_agg(caller.caller_name ORDER BY caller.caller_name)
          FROM jsonb_array_elements_text(${column}->'invokers') AS caller(caller_name)
          WHERE caller.caller_name <> ALL($3::text[]))) END
      WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'service'
        AND jsonb_typeof(${column}->'invokers') = 'array' AND ${column}->'invokers' ?| $3::text[]`,
    [organizationId, environmentId, names]);
  }
}

/**
 * Each service newly allowed to call a service must be a service Soldeck created in the same
 * Environment: the grant goes to its own service account, which only such a service has. Only new
 * names are checked, so a service whose caller was deleted since can still be edited.
 */
async function assertInvokersAreServices(db: Pool | PoolClient, organizationId: string, environmentId: string,
  invokers: readonly string[], previous: readonly string[]) {
  const added = invokers.filter(name => !previous.includes(name));
  if (!added.length) return;
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'service' AND name = ANY($3::text[])
      AND adoption IS NULL AND released_at IS NULL AND status <> 'destroyed'`, [organizationId, environmentId, added]);
  const found = new Set(rows.map(row => row.name));
  const missing = added.find(name => !found.has(name));
  if (missing) {
    throw new InvalidManagedResource(`${missing} is not a service Soldeck created in this environment. `
      + 'Choose services of this environment that may call this one.');
  }
}

async function loadDesiredResources(client: PoolClient, execution: OpenTofuEnvironment, plan = false) {
  const { rows: resources } = await client.query<PlannedResource>(`
    SELECT id, resource_type AS "resourceType", CASE WHEN changed THEN spec ELSE applied_spec END AS spec
    FROM (
      SELECT id, resource_type, spec, applied_spec, (id = $3 OR ${isBlueprintMember('$5')}) AS changed
      FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
        AND adoption IS NULL AND released_at IS NULL
    ) desired
    WHERE CASE WHEN changed THEN NOT $4::boolean ELSE applied_spec IS NOT NULL END ORDER BY id`,
  [execution.organizationId, execution.environmentId, execution.resourceId, execution.action === 'destroy', execution.changeId]);
  const ids = resources.flatMap(resource => resource.resourceType === 'service' || resource.resourceType === 'job'
    ? resource.spec.externalDatabaseIds ?? [] : []);
  execution.externalDatabaseIdentities = await resolveExternalDatabaseIdentities(
    client, execution.organizationId, execution.environmentId, ids,
  );
  if (plan) {
    const { rows } = await client.query<PlannedResource>(`
      SELECT id, resource_type AS "resourceType", applied_spec AS spec
      FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
        AND adoption IS NULL AND released_at IS NULL
        AND applied_spec IS NOT NULL AND resource_type IN ('database', 'service', 'job', 'secret')
      ORDER BY id`, [execution.organizationId, execution.environmentId]);
    execution.appliedDatabaseWorkloads = rows;
  }
  return resources;
}

async function finish(client: PoolClient, environment: TargetEnvironment, change: ChangeRow,
  result: { consoleUrl: string | null } | { errorMessage: string; structuralApplyCompleted?: boolean }, phase: StructuralJob['phase']) {
  const keys = [change.organizationId, change.id];
  const failed = 'errorMessage' in result;
  const outcome = failed ? 'failed' : 'succeeded';
  await client.query(`UPDATE structural_changes SET status = $3, completed_at = clock_timestamp(),
    error_message = $4 WHERE organization_id = $1 AND id = $2`,
  [...keys, outcome, failed ? result.errorMessage : null]);
  const resourceKeys = [change.organizationId, change.environmentId, change.resourceId];
  if (failed && result.structuralApplyCompleted) {
    // The setup reached Google Cloud, so the service counts as set up: the first deploy it kept is
    // never run by a later change (the Deploy page says so and offers to deploy to the service).
    await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('ended', 'setup_incomplete')
      WHERE organization_id = $1 AND id = $2 AND github_deploy IS NOT NULL
        AND NOT (github_deploy ? 'firstDeploymentId') AND NOT (github_deploy ? 'ended')`, keys);
  }
  if (failed) {
    await client.query(`UPDATE managed_resources SET status = 'failed',
      applied_spec = CASE WHEN NOT $4::boolean THEN applied_spec WHEN $5::boolean THEN NULL ELSE spec END,
      updated_at = clock_timestamp()
      WHERE organization_id = $1 AND environment_id = $2 AND (id = $3 OR ${isBlueprintMember('$6')})`,
    [...resourceKeys, result.structuralApplyCompleted === true, change.action === 'destroy', change.id]);
  } else {
    const { rows: [done] } = await client.query<{ name: string; resourceType: ManagedResourceType }>(`UPDATE managed_resources SET status = 'healthy',
      applied_spec = CASE WHEN $5::boolean THEN NULL ELSE spec END, console_url = $4,
      updated_at = clock_timestamp() WHERE organization_id = $1 AND environment_id = $2 AND id = $3
      RETURNING name, resource_type AS "resourceType"`,
    [...resourceKeys, result.consoleUrl, change.action === 'destroy']);
    // A deleted service is no longer anybody's caller: a service that later takes its name gets nothing.
    if (change.action === 'destroy' && done?.resourceType === 'service') {
      await forgetCallers(client, change.organizationId, change.environmentId, [done.name]);
    }
    const { rows: members } = await client.query<{ id: string; name: string; resourceType: ManagedResourceType }>(`
      SELECT id, name, resource_type AS "resourceType" FROM managed_resources
      WHERE organization_id = $1 AND environment_id = $2 AND id <> $3 AND ${isBlueprintMember('$4')}`,
    [...resourceKeys, change.id]);
    for (const member of members) {
      await client.query(`UPDATE managed_resources SET status = 'healthy', applied_spec = spec,
        console_url = $4, updated_at = clock_timestamp()
        WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
      [change.organizationId, change.environmentId, member.id,
        gcpConsoleUrl(environment.projectId, environment.region, member.resourceType, member.name)]);
    }
    await client.query(`UPDATE database_admin_mutations SET rollout_applied_at=clock_timestamp(), reconcile_after=clock_timestamp()
      WHERE organization_id=$1 AND rollout_change_id=$2`, keys);
  }
  if (failed) {
    await client.query(`UPDATE database_admin_mutations SET reconcile_after=clock_timestamp()
      WHERE organization_id=$1 AND (rollout_change_id=$2 OR cutover_plan_change_id=$2)`, keys);
  }
  await appendAudit(client, environment, change, 'structural worker',
    failed ? 'structural_change_failed' : 'structural_change_applied', outcome,
    { phase, diffSummary: change.diffSummary, planOutput: change.planOutput, ...result });
}

async function markRecoveryRequired(
  client: PoolClient,
  environment: TargetEnvironment,
  change: ChangeRow,
  error: StructuralApplyOutcomeUnknownError,
) {
  const errorMessage = executionError(error);
  const recoveryReason = error.recoveryReason ?? 'apply_outcome_unknown';
  const recoveryPlanRef = error.planRef ?? change.planRef;
  await client.query(`UPDATE structural_changes
    SET status = 'recovery_required',
        error_message = $3,
        recovery_reason = $4,
        recovery_plan_ref = $5,
        completed_at = NULL
    WHERE organization_id = $1 AND id = $2`,
  [change.organizationId, change.id, errorMessage, recoveryReason, recoveryPlanRef]);
  await client.query(`UPDATE database_admin_mutations SET reconcile_after=clock_timestamp()
    WHERE organization_id=$1 AND (rollout_change_id=$2 OR cutover_plan_change_id=$2)`,
  [change.organizationId, change.id]);
  await appendAudit(client, environment, change, 'structural worker', 'structural_change_failed', 'recovery_required', {
    phase: 'apply',
    diffSummary: change.diffSummary,
    planOutput: change.planOutput,
    errorMessage,
    recoveryReason,
  });
}

async function applyConsoleUrl(client: PoolClient, execution: OpenTofuEnvironment, change: ChangeRow, nativeName: string) {
  if (change.action === 'destroy') return null;
  const { rows: [target] } = await client.query<{ type: ManagedResourceType }>(`SELECT resource_type AS type
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
  [change.organizationId, change.environmentId, change.resourceId]);
  return gcpConsoleUrl(execution.projectId, execution.region, target.type, nativeName);
}

async function reconcileStructuralApply(
  client: PoolClient, boss: PgBoss, tofu: OpenTofuExecutionPort, execution: OpenTofuEnvironment, environment: TargetEnvironment,
  change: ChangeRow, command: StructuralRecoveryCommand,
) {
  const keys = [change.organizationId, change.id];
  const details = recoveryAuditDetails(command);
  let result: StructuralRecoveryResult;
  try {
    if (environment.disconnected) throw new StructuralRecoveryConflictError('The project is disconnected.');
    if (!tofu.reconcileEnvironment || !change.planRef) {
      throw new StructuralRecoveryConflictError('Recovery requires a saved plan and an OpenTofu recovery adapter.');
    }
    result = await tofu.reconcileEnvironment(execution, change.planRef, command);
  } catch (error) {
    const errorMessage = executionError(error);
    if (error instanceof ServiceRolloutIncompleteError) {
      // Applied, but a new revision did not become ready or its traffic did not move: final, with where traffic is.
      await client.query(`UPDATE structural_changes SET recovery_reason = NULL, recovery_plan_ref = NULL
        WHERE organization_id = $1 AND id = $2`, keys);
      await finish(client, environment, change, { errorMessage, structuralApplyCompleted: true }, 'apply');
      await recordServiceTraffic(client, environment, change, error.results);
      return;
    }
    await client.query(`UPDATE structural_changes SET error_message = $3 WHERE organization_id = $1 AND id = $2`,
      [...keys, errorMessage]);
    await appendAudit(client, environment, change, command.actor, 'structural_change_reconciled', 'recovery_required',
      { ...details, errorMessage });
    return;
  }

  if (result.outcome === 'resumed') {
    const consoleUrl = await applyConsoleUrl(client, execution, change, result.nativeName);
    await finish(client, environment, change, { consoleUrl }, 'apply');
    await recordServiceTraffic(client, environment, change, result.serviceRollouts ?? []);
    if (change.hasFirstDeploy) await queueProvisionedFirstDeployment(client, boss, change.organizationId, environment, change.id, change.resourceId);
    // Invalidate a polling lease that may have read the old, interrupted rollout status.
    await client.query(`UPDATE database_admin_mutations
      SET status = 'running', stage = 'rolling_out', recovery_code = NULL,
          worker_lease_token = NULL, worker_lease_expires_at = NULL,
          rollout_applied_at = COALESCE(rollout_applied_at, clock_timestamp()),
          reconcile_after = clock_timestamp(), updated_at = clock_timestamp()
      WHERE organization_id = $1 AND COALESCE(rollout_change_id, cutover_plan_change_id) = $2
        AND ((status = 'recovery_required' AND recovery_code = $3) OR (status = 'running' AND stage = 'rolling_out'))`,
    [...keys, ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED]);
  } else {
    await client.query(`UPDATE structural_changes SET status = 'failed', completed_at = clock_timestamp(),
      error_message = 'Saved OpenTofu plan was abandoned. Create a new plan.'
      WHERE organization_id = $1 AND id = $2`, keys);
    await client.query(`UPDATE managed_resources
      SET status = 'failed',
          updated_at = clock_timestamp()
      WHERE organization_id = $1 AND environment_id = $2 AND (id = $3 OR ${isBlueprintMember('$4')})`,
    [change.organizationId, change.environmentId, change.resourceId, change.id]);
    await client.query(`UPDATE database_admin_mutations SET reconcile_after = clock_timestamp()
      WHERE organization_id = $1 AND (rollout_change_id = $2 OR cutover_plan_change_id = $2)`, keys);
  }
  await client.query(`UPDATE structural_changes SET recovery_reason = NULL, recovery_plan_ref = NULL
    WHERE organization_id = $1 AND id = $2`, keys);
  await appendAudit(client, environment, change, command.actor, 'structural_change_reconciled', result.outcome,
    { ...details, state: result.state });
}

export async function runStructuralWorker(pool: Pool, boss: PgBoss, tofu: OpenTofuExecutionPort,
  prepareFirstDeployment?: (target: OpenTofuEnvironment) => Promise<void>) {
  await ensureStructuralQueue(boss);
  await boss.createQueue(STRUCTURAL_RECONCILIATION_QUEUE);
  await boss.schedule(STRUCTURAL_RECONCILIATION_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, STRUCTURAL_RECONCILIATION_QUEUE,
    async () => reconcileStuckChangesEverywhere(pool, await backgroundHiddenTargets(boss)));
  async function execute(job: StructuralJob, canRetry: boolean) {
    const { organizationId, changeId, phase } = job;
    return transaction(pool, async client => {
      const keys = [organizationId, changeId];
      const { rows: [change] } = await client.query<ChangeRow>(`SELECT ${changeColumns}, plan_ref AS "planRef",
        confirmation_token AS "confirmationToken",
        held_for_admin_mutation_id AS "heldForAdminMutationId",
        recovery_plan_ref AS "recoveryPlanRef",
        github_deploy IS NOT NULL AND github_deploy->>'kind' IS DISTINCT FROM 'image' AS "hasGitHubDeploy",
        github_deploy IS NOT NULL AS "hasFirstDeploy",
        setup_approved_at IS NOT NULL AS "setupApproved"
        FROM structural_changes
        WHERE organization_id = $1 AND id = $2 AND status = $3 FOR UPDATE`,
      [...keys, phase === 'plan' ? 'planning' : phase === 'apply' ? 'applying' : 'recovery_required']);
      if (!change) return;

      const environment = await findEnvironment(client, organizationId, change.environmentId, 'FOR SHARE OF e, ct');
      const execution: OpenTofuEnvironment = {
        changeId, organizationId, environmentId: environment.id, projectId: environment.projectId,
        region: environment.region, protectionTier: environment.protectionTier, cloudTargetId: environment.cloudTargetId,
        resourceId: change.resourceId, action: change.action,
      };
      const install = await getInstallIdentity(client);
      execution.installId = install.installId;
      execution.ownPreviousInstallIds = install.ownPreviousInstallIds;
      // Another running copy of this install (same id, another database) is refused by the runner.
      execution.instance = await installInstanceScope(client);
      execution.databaseDeletions = await confirmedDatabaseDeletions(client, organizationId, environment.id);
      // A service whose automatic promotion is paused keeps its traffic when its settings change.
      execution.pausedServices = await pausedServices(client, organizationId, environment.projectId, environment.region);
      // Worker-side gate: an environment from a copy of another install's database is never
      // planned, applied or reconciled here, unless the user accepted the warning for this change.
      const confirmedOverrides = await changeConfirmedOverrides(client, organizationId, changeId);
      execution.confirmedOverrides = confirmedOverrides;
      const conflict = await unconfirmedInstallConflict(client, organizationId, environment.id, confirmedOverrides);
      if (conflict) {
        if (job.phase === 'reconcile') {
          await client.query(`UPDATE structural_changes SET error_message = $3 WHERE organization_id = $1 AND id = $2`,
            [...keys, conflict.reason]);
          await appendAudit(client, environment, change, job.recovery.actor, 'structural_change_reconciled', 'recovery_required',
            { ...recoveryAuditDetails(job.recovery), errorMessage: conflict.reason });
        } else {
          await finish(client, environment, change, { errorMessage: conflict.reason }, phase);
        }
        return;
      }
      if (job.phase === 'reconcile') {
        await reconcileStructuralApply(client, boss, tofu, execution, environment, change, job.recovery);
        return;
      }
      if (environment.disconnected) {
        await finish(client, environment, change, { errorMessage: 'The project is disconnected.' }, phase);
        return;
      }

      if (phase === 'plan') {
        // A change that will wait for someone to apply it is only previewed here: the preview changes
        // nothing in Google Cloud. The APIs it needs are named in the preview and turned on when it is
        // applied; a missing records bucket is a setup step approved on its own (below). A change that
        // will not wait was approved when it was requested, so planning may prepare the project.
        // The first change after a rebuild from a records copy (or after this database's records
        // replaced a newer copy) always waits: the records may know less than the state (records-rebuild.ts).
        const afterRecords = await firstChangeAfterRecords(client, organizationId, environment.id);
        const holdForApproval = Boolean(change.heldForAdminMutationId) ||
          ((changesWaitForReview(environment) || afterRecords !== null) && !change.confirmedAt);
        execution.previewOnly = holdForApproval;
        execution.mayCreateRecordsBucket = !holdForApproval || change.setupApproved === true;
        let plan: OpenTofuPlan;
        try {
          plan = await tofu.planEnvironment(execution, await loadDesiredResources(client, execution, true));
        } catch (error) {
          await recordMarkerConflict(client, execution, error);
          await finish(client, environment, change, { errorMessage: executionError(error) }, phase);
          return;
        }
        if (plan.setupRequired) {
          // Nothing was planned: the project first needs Soldeck's records bucket. The change waits for
          // that setup to be approved; approving it makes the bucket and then the real preview.
          await client.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', diff_summary = $3,
            plan_output = $4, plan_ref = NULL, confirmation_token = gen_random_uuid()
            WHERE organization_id = $1 AND id = $2`, [...keys, plan.diffSummary, plan.planOutput]);
          await appendAudit(client, environment, change, 'structural worker', 'structural_setup_required', 'awaiting_confirmation',
            { planOutput: plan.planOutput });
          return false;
        }
        if (holdForApproval && change.hasGitHubDeploy) plan.planOutput += `\n${FIRST_GITHUB_DEPLOY_SETUP_NOTE}`;
        if (change.hasFirstDeploy && !change.hasGitHubDeploy) {
          // Approving this change also approves the first image deploy: the preview names it.
          const { rows: [carried] } = await client.query<{ intent: FirstImageDeployIntent }>(`SELECT github_deploy AS intent
            FROM structural_changes WHERE organization_id = $1 AND id = $2 AND github_deploy->>'kind' = 'image'
              AND NOT (github_deploy ? 'firstDeploymentId') AND NOT (github_deploy ? 'ended')`, keys);
          if (carried) plan.planOutput += `\n${await firstImagePreviewNote(client, organizationId, environment, change.resourceId, carried.intent)}`;
        }
        // Previewed again because Google Cloud changed after the earlier preview (or it was too old): say so.
        if (change.errorMessage) plan.planOutput = `${PREVIEWED_AGAIN_NOTE} ${change.errorMessage}\n${plan.planOutput}`;
        // A change that sets back or removes something changed outside Soldeck waits in every
        // environment: whoever asked for it could not have known. Its preview says why, first.
        const undoesOutside = Boolean(plan.outsideChanges?.length);
        if (undoesOutside) plan.planOutput = `${OUTSIDE_CHANGES_REVIEW_NOTE}\n${plan.planOutput}`;
        const recordsNote = afterRecords ? await firstChangeAfterRecordsNote(client, change, plan.planOutput) : null;
        if (recordsNote) plan.planOutput = `${recordsNote}\n${plan.planOutput}`;
        const waits = holdForApproval || undoesOutside;
        await client.query(`UPDATE structural_changes SET status = $3, diff_summary = $4, plan_output = $5, plan_ref = $6,
          confirmation_token = CASE WHEN $3 = 'awaiting_confirmation' THEN gen_random_uuid() ELSE NULL END,
          error_message = NULL
          WHERE organization_id = $1 AND id = $2`,
        [...keys, waits ? 'awaiting_confirmation' : 'applying', plan.diffSummary, plan.planOutput, plan.planRef]);
        if (undoesOutside && !holdForApproval) {
          await appendAudit(client, environment, change, 'structural worker', 'structural_outside_changes_held', 'awaiting_confirmation',
            { outsideChanges: plan.outsideChanges });
        }
        if (change.heldForAdminMutationId) {
          await client.query(`UPDATE database_admin_mutations SET reconcile_after=clock_timestamp()
            WHERE organization_id=$1 AND id=$2`, [organizationId, change.heldForAdminMutationId]);
        }
        if (!waits) await enqueue(client, boss, change, 'apply');
        return !waits;
      }

      if ((changesWaitForReview(environment) || await firstChangeAfterRecords(client, organizationId, environment.id)) &&
          !change.confirmedAt) {
        // Protection or review may have been turned on after the plan queued an automatic apply.
        await client.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', confirmation_token = gen_random_uuid()
          WHERE organization_id = $1 AND id = $2`, keys);
        return;
      }

      let nativeName: string;
      let serviceRollouts: ServiceRolloutResult[] | undefined;
      try {
        if (!change.planRef || change.confirmationToken) {
          throw new ConfirmationRequiredError('Apply requires a saved plan and completed confirmation.');
        }
        await loadDesiredResources(client, execution);
        if (change.hasGitHubDeploy) await prepareFirstDeployment?.(execution);
        ({ nativeName, serviceRollouts } = await tofu.applyEnvironment(execution, change.planRef));
      } catch (error) {
        if (error instanceof StructuralApplyOutcomeUnknownError) {
          await markRecoveryRequired(client, environment, change, error);
          return;
        }
        if (error instanceof PreviewOutdatedError) {
          await previewAgain(client, boss, environment, change, error.message);
          return;
        }
        if (error instanceof StructuralApplyReconciliationError && canRetry) throw error;
        await recordMarkerConflict(client, execution, error);
        await finish(client, environment, change, {
          errorMessage: executionError(error),
          structuralApplyCompleted: error instanceof StructuralApplyReconciliationError || error instanceof ServiceRolloutIncompleteError,
        }, phase);
        if (error instanceof ServiceRolloutIncompleteError) await recordServiceTraffic(client, environment, change, error.results);
        return;
      }
      const consoleUrl = await applyConsoleUrl(client, execution, change, nativeName);
      await finish(client, environment, change, { consoleUrl }, phase);
      await recordServiceTraffic(client, environment, change, serviceRollouts ?? []);
      if (change.hasFirstDeploy) await queueProvisionedFirstDeployment(client, boss, change.organizationId, environment, change.id, change.resourceId);
    });
  }

  const workerOptions = { pollingIntervalSeconds: 1, includeMetadata: true } as const;
  return boss.work<StructuralJob, void, typeof workerOptions>(STRUCTURAL_CHANGE_QUEUE, workerOptions, async ([job]) => {
    const applyNow = await execute(job.data, job.retryCount < job.retryLimit);
    // The queued apply can recover a Standard change if this worker stops after committing the plan.
    if (applyNow) {
      try {
        await execute({ ...job.data, phase: 'apply' }, true);
      } catch (error) {
        if (!(error instanceof StructuralApplyReconciliationError)) throw error;
      }
    }
  });
}

export { PREVIEWED_AGAIN_NOTE } from '../../core/src/managed-resources';

/** The services of a project and region whose automatic promotion is paused. */
async function pausedServices(client: PoolClient, organizationId: string, projectId: string, region: string) {
  const { rows } = await client.query<{ name: string }>(`SELECT native_name AS name FROM service_traffic_controls
    WHERE organization_id = $1 AND project_id = $2 AND region = $3 AND auto_promote_paused ORDER BY native_name`,
  [organizationId, projectId, region]);
  return rows.map(row => row.name);
}

/** One Activity entry per service whose settings change gave it a new revision: where its traffic went. */
async function recordServiceTraffic(client: PoolClient, environment: TargetEnvironment, change: ChangeRow,
  results: readonly ServiceRolloutResult[]) {
  for (const result of results) {
    if (result.outcome === 'unchanged') continue;
    await appendAudit(client, environment, change, 'structural worker', 'structural_service_traffic', result.outcome, {
      serviceName: result.service, ...(result.revision ? { revision: result.revision } : {}),
      ...(result.percent !== undefined ? { percent: result.percent } : {}), ...(result.from ? { from: result.from } : {}),
      summary: result.sentence,
    });
  }
}

/**
 * The saved preview no longer describes Google Cloud (something changed after it was made, or it is
 * too old). Nothing was applied. The change is previewed again and, as a new preview, asks for
 * approval again wherever changes wait. The reason is kept until the new preview says it.
 * A change held for a database password switch-over is failed instead: its switch-over decides.
 */
async function previewAgain(client: PoolClient, boss: PgBoss, environment: TargetEnvironment, change: ChangeRow, reason: string) {
  if (change.heldForAdminMutationId) {
    await finish(client, environment, change, { errorMessage: reason }, 'apply');
    return;
  }
  const { rows: [replanned] } = await client.query<StructuralChange>(`UPDATE structural_changes
    SET status = 'planning', plan_ref = NULL, confirmed_at = NULL, confirmation_token = NULL,
        diff_summary = NULL, plan_output = NULL, error_message = $3
    WHERE organization_id = $1 AND id = $2 RETURNING ${changeColumns}`, [change.organizationId, change.id, reason]);
  await enqueue(client, boss, replanned, 'plan');
  await appendAudit(client, environment, change, 'structural worker', 'structural_preview_outdated', 'planning', {
    reason, planOutput: change.planOutput,
  });
}

/** The runner found the environment's state marker naming another install: keep that evidence for the web app. */
async function recordMarkerConflict(client: PoolClient, execution: OpenTofuEnvironment, error: unknown) {
  if (!isInstallConflictError(error) || error.conflict.kind !== 'state_marker') return;
  await recordInstallConflict(client, {
    organizationId: execution.organizationId, environmentId: execution.environmentId, kind: 'state_marker',
    otherInstallId: error.conflict.otherInstallId, evidence: { source: 'structural_worker', changeId: execution.changeId },
    seenRunningAt: error.conflict.seenRunningAt ?? null,
  });
}

function executionError(error: unknown) {
  return error instanceof Error && error.message ? error.message : 'OpenTofu execution failed.';
}
