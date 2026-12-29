/**
 * Structural change records, their queue, and the sweep that records changes whose job died.
 * Shared by structural change requests and the structural worker.
 */
import { isBlueprintMember } from '../blueprints';
import { forgetTopicWorkloads } from './topic-records';
import { refuseHidden } from '../project-reach';
import { currentJobState, liveJobCondition } from '../job-queue-store';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from '../change-queue';
import type { ActorContext } from '../../../core/src/actor';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS, LONG_JOB_EXPIRE_SECONDS } from '../queue-limits';
import { isUuid, type Environment } from '../../../core/src/applications';
import { parseStoredDeletionChoice, type CloudSqlInstanceDeletion } from '../../../core/src/database-deletion';
import {
  EnvironmentLockedError, ManagedResourceNotFound, type StructuralChange, type StructuralRecoveryCommand,
} from '../../../core/src/managed-resources';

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

export type StructuralJob = { organizationId: string; changeId: string } & (
  | { phase: 'plan' | 'apply'; /** Plans made again because Google was busy (structural-worker.ts). */ waitedForGoogle?: number }
  | { phase: 'reconcile'; recovery: StructuralRecoveryCommand }
);

export interface ChangeRow extends StructuralChange {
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

export interface TargetEnvironment extends Environment {
  projectId: string;
  region: string;
  disconnected: boolean;
}

/** `StructuralChange.firstImage`: the first image a set-up change carries, and what became of it. */
export const firstImageColumn = `CASE WHEN github_deploy->>'kind' = 'image' THEN jsonb_build_object(
    'image', github_deploy->>'image', 'promote', COALESCE((github_deploy->>'promote')::boolean, false),
    'outcome', CASE
      WHEN github_deploy ? 'firstDeploymentId' THEN 'deployed'
      WHEN status = 'discarded' OR github_deploy->>'ended' = 'discarded' THEN 'discarded'
      WHEN github_deploy->>'ended' = 'handed_on' THEN 'handed_on'
      WHEN github_deploy->>'ended' = 'setup_incomplete' THEN 'incomplete'
      WHEN github_deploy ? 'ended' THEN 'replaced'
      WHEN status = 'failed' THEN 'kept'
      ELSE 'waiting' END)
    -- The tag the user gave, when the image was asked for by tag.
    || CASE WHEN github_deploy ? 'imageReference' THEN jsonb_build_object('imageReference', github_deploy->>'imageReference')
      ELSE '{}'::jsonb END END AS "firstImage"`;

export const changeColumns = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  resource_id AS "resourceId", action, status, diff_summary AS "diffSummary", plan_output AS "planOutput",
  confirmed_at::text AS "confirmedAt", error_message AS "errorMessage",
  recovery_reason AS "recoveryReason",
  held_for_admin_mutation_id IS NOT NULL AS "heldForDatabaseCutover",
  (status = 'awaiting_confirmation' AND plan_ref IS NULL AND held_for_admin_mutation_id IS NULL) AS "awaitingSetup",
  CASE WHEN status = 'awaiting_confirmation' THEN confirmation_token::text END AS "previewToken",
  ${firstImageColumn},
  created_at::text AS "createdAt", completed_at::text AS "completedAt"`;
export const activeStatuses = "('planning', 'awaiting_confirmation', 'applying', 'recovery_required')";

/**
 * `queue`: a transaction started by a request. It answers `waiting_for_change` for that scope
 * instead of blocking on a row a running change holds (change-queue.ts). Never set by the worker.
 */
export async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>, queue?: ChangeQueueScope): Promise<T> {
  if (queue) {
    return queuedBehindChanges(pool, queue, () => transaction(pool, async client => {
      await waitBrieflyForLocks(client);
      return run(client);
    }));
  }
  const client = await pool.connect();
  let rollbackFailed = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      rollbackFailed = true;
    }
    if ((error as { constraint?: string }).constraint === 'structural_change_active_environment') {
      throw new EnvironmentLockedError('This Environment already has an active structural change.');
    }
    throw error;
  } finally {
    client.release(rollbackFailed);
  }
}

/**
 * The finders below take `scope`: the Organization id (the workers, which act for no account) or
 * the signed-in actor. For an actor, a row of a project the account cannot reach ends exactly like
 * an id that names nothing (docs/adr/0006).
 */
type FinderScope = string | ActorContext;
const organizationOf = (scope: FinderScope) => (typeof scope === 'string' ? scope : scope.organizationId);

export async function findEnvironment(db: Pool | PoolClient, scope: FinderScope, id: string, lock: '' | 'FOR UPDATE OF e' | 'FOR SHARE OF e, ct' | 'FOR UPDATE OF e FOR SHARE OF ct' = '') {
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

export async function findChange(db: Pool | PoolClient, scope: FinderScope, changeId: string, lock = '') {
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
export async function changeConfirmedOverrides(db: Pool | PoolClient, organizationId: string, changeId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM structural_changes WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
  return row?.confirmedOverrides ?? [];
}

type AuditAction = 'structural_plan_requested' | 'structural_change_confirmed' | 'structural_change_applied' |
  'structural_setup_required' | 'structural_setup_approved' | 'structural_outside_changes_held' |
  'structural_change_discarded' | 'structural_preview_outdated' |
  'structural_change_failed' | 'structural_change_recovery_requested' | 'structural_change_reconciled' | 'blueprint_launch' |
  'structural_service_traffic';

export async function appendAudit(client: PoolClient, environment: TargetEnvironment, change: StructuralChange,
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

export async function enqueue(client: PoolClient, boss: PgBoss, change: StructuralChange,
  job: 'plan' | 'apply' | StructuralRecoveryCommand) {
  const keys = { organizationId: change.organizationId, changeId: change.id };
  const payload: StructuralJob = typeof job === 'string' ? { ...keys, phase: job } :
    { ...keys, phase: 'reconcile', recovery: job };
  const id = await boss.send(STRUCTURAL_CHANGE_QUEUE, payload, {
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!id) throw new Error('Structural change could not be queued.');
}

export const activeJobStates = new Set(['created', 'retry', 'active']);
const terminalFailedStates = new Set(['failed', 'cancelled', 'expired']);

/**
 * Remembers what an apply that did not finish tried to set (`managed_resources.attempted_specs`,
 * migration 062): the spec of each resource the change applies (the resource and its blueprint's
 * members). It may have written some of it, so the planner counts those settings as Soldeck's.
 * Deleting a resource tries to set nothing new, so nothing is remembered for it.
 */
export async function rememberAttemptedApply(client: PoolClient,
  change: { organizationId: string; environmentId: string; resourceId: string; id: string; action: string }) {
  if (change.action === 'destroy') return;
  await client.query(`UPDATE managed_resources SET attempted_specs = attempted_specs || jsonb_build_array(spec)
    WHERE organization_id = $1 AND environment_id = $2 AND (id = $3 OR ${isBlueprintMember('$4')}) AND spec IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(attempted_specs) AS attempt(value) WHERE attempt.value = spec)`,
  [change.organizationId, change.environmentId, change.resourceId, change.id]);
}

/**
 * A successful apply planned every resource of the environment with the settings of unfinished
 * applies counted as Soldeck's, so whatever they wrote is now either applied or removed.
 */
export async function forgetAttemptedApplies(client: PoolClient, organizationId: string, environmentId: string) {
  await client.query(`UPDATE managed_resources SET attempted_specs = '[]'::jsonb
    WHERE organization_id = $1 AND environment_id = $2 AND attempted_specs <> '[]'::jsonb`, [organizationId, environmentId]);
}

/**
 * A run of the structural worker holds its change with a lease (migration 064) that it renews while
 * OpenTofu runs: a change whose lease has not run out is never taken from it here.
 */
const noLiveLease = '(worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())';

export async function reconcileStuckChanges(pool: Pool, organizationId: string, environmentId: string) {
  const { rows: active } = await pool.query<StructuralChange & { stale: boolean }>(
    `SELECT ${changeColumns}, greatest(created_at, confirmed_at, setup_approved_at) < clock_timestamp() - interval '5 minutes' AS stale FROM structural_changes
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ('planning', 'applying') AND ${noLiveLease}`,
    [organizationId, environmentId],
  );
  for (const change of active) {
    const jobState = await currentJobState(pool, STRUCTURAL_CHANGE_QUEUE, 'changeId', change.id);
    if (jobState && activeJobStates.has(jobState)) continue;
    if (!change.stale && !(jobState && terminalFailedStates.has(jobState))) continue;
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
               completed_at = NULL,
               worker_lease_token = NULL, worker_lease_expires_at = NULL
           WHERE organization_id = $1 AND id = $2 AND status = 'applying' AND ${noLiveLease}
             AND NOT ${liveJobCondition('$5', { changeId: '$2::text' })}
           RETURNING ${changeColumns}`,
          [organizationId, change.id, errorMessage, recoveryReason, STRUCTURAL_CHANGE_QUEUE],
        );
        if (!recovered) return;
        // The apply may have written some of its settings before its job stopped.
        await rememberAttemptedApply(client, recovered);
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
        `UPDATE structural_changes SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
           worker_lease_token = NULL, worker_lease_expires_at = NULL
         WHERE organization_id = $1 AND id = $2 AND status = 'planning' AND ${noLiveLease}
           AND NOT ${liveJobCondition('$4', { changeId: '$2::text' })}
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

export function recoveryAuditDetails({ request }: StructuralRecoveryCommand) {
  return request.action === 'abandon_for_replan'
    ? { recoveryAction: request.action, evidenceRef: request.evidenceRef, explanation: request.explanation }
    : { recoveryAction: request.action, ...(request.releaseLockId ? { releasedLockId: request.releaseLockId } : {}) };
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
    return choice ? [{ instanceName: name, backup: choice.backup,
      ...(choice.turnOffDeletionProtection ? { turnOffDeletionProtection: true as const } : {}) }] : [];
  });
}

/**
 * Removes services that are gone from every other service's "Services that may call it", in the
 * saved and the applied settings. Their permission already went with them (a plan names only the
 * services that exist), so the applied settings stay true; a new service that later takes the
 * name is not given a permission nobody asked for it.
 */
export async function forgetCallers(db: Pool | PoolClient, organizationId: string, environmentId: string, names: readonly string[]) {
  if (!names.length) return;
  // Nor does it publish to, get or fetch messages from any topic.
  await forgetTopicWorkloads(db, organizationId, environmentId, names);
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
