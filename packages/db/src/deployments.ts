import { activeOwnershipStatuses } from './ownership-reservations';
import { backgroundHiddenTargets, backgroundWorkAllowed, runBackgroundSweep } from './background-work';
import { activeStateMoveSql } from './state-location';
import { refuseHidden } from './project-reach';
import {
  allowInstallConflictInTransaction, copiedDatabaseCheck, installConflictAs, unconfirmedInstallConflict,
} from './install-identity';
import { isDeepStrictEqual } from 'node:util';
import { candidateHealthTag, type CandidateHealthResult, type CandidateHealthTarget } from '../../core/src/candidate-health';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS, LONG_JOB_EXPIRE_SECONDS } from './queue-limits';
import type { ActorContext } from '../../core/src/actor';
import { requireOverrides } from '../../core/src/overrides';
import { startedByDetails, startedByOperator, type StartedBy } from '../../core/src/started-by';
import { isUuid } from '../../core/src/applications';
import { GitHubAppError } from '../../core/src/github-app';
import {
  githubConnectionAccount, githubConnectionExistsSql, hasGitHubConnection, requireGitHubConnection,
} from './github-app-installations';
import {
  BuildPending, BuildRejected, MigrationRejected, DeploymentConflict, DeploymentNotFound, GitHubConnectionRequired, GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE, InvalidDeploymentConfig,
  parseApprovedImageDigest, parseCommitSha, parseDeploymentSource, rolloutModeFor, ServiceRolloutPending, ServiceRolloutRejected,
  JobRolloutPending, JobRolloutRejected, type JobRolloutCheckpoint,
  type Deployment, type DeploymentMode, type RolloutReason, type DeploymentSource, type ServiceRolloutCheckpoint, type DeploymentExecution, type DeploymentExecutionPort, type DeploymentSourceConfig, type GitProviderPort,
  type GitBranchPoll, type GitDeploymentSourceSummary, type GitWebhookDelivery, type StagedBuildSource,
} from '../../core/src/deployments';

export const DEPLOYMENT_QUEUE = 'run-deployment';
/** Every minute the worker records rollbacks whose web process stopped (`reconcileOrphanedRollbacksEverywhere`). */
const ROLLBACK_RECONCILIATION_QUEUE = 'deployment-rollback-reconciliation';
const branchPollInterval = "interval '5 minutes'";

interface BranchPollClaim {
  organizationId: string;
  environmentId: string;
  resourceId: string;
  config: DeploymentSourceConfig;
  id: string;
}

interface DeploymentJob {
  organizationId: string;
  deploymentId: string;
}

interface DeploymentRow extends Deployment {
  source: DeploymentSource;
  checkpoint: ServiceRolloutCheckpoint | null;
  jobCheckpoint: JobRolloutCheckpoint | null;
  promotionGeneration: number | null;
  image: string | null;
  webhookDelivery: string | null;
  branchPollId: string | null;
  protectedGitAuthorized: boolean;
  stagedBuildSource: StagedBuildSource | null;
  migrationSubmittedAt: Date | null;
  migrationOperationName: string | null;
  migrationCorrelationId: string | null;
}

export interface EnvironmentTarget {
  id: string;
  name: string;
  protectionTier: string;
  applicationId: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  disconnected: boolean;
}

type Database = Pool | PoolClient;

/** Who started a Deployment, as stored; NULL for rows recorded before Soldeck stored it. */
export const DEPLOYMENT_STARTED_BY_SQL = `CASE WHEN started_by_kind IS NOT NULL
  THEN jsonb_build_object('kind', started_by_kind) || COALESCE(started_by_details, '{}'::jsonb) END`;

const summaryFields = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  managed_resource_id AS "managedResourceId", source_config->>'sourceType' AS "sourceType",
  commit_sha AS "commitSha", rollout_mode AS mode, rollout_outcome AS "rolloutOutcome", rollout_reason AS "rolloutReason", image,
  service_rollout->'baseline' AS "baselineTraffic",
  COALESCE(service_rollout->>'submitted' = 'true' OR job_rollout->>'submitted' = 'true', false) AS "rolloutSubmitted",
  actor, status, revision_name AS "revisionName", active,
  source_config->>'preDeployMigrationJobId' AS "migrationJobId",
  source_config->>'buildStrategy' AS "buildStrategy",
  migration_submitted_at IS NOT NULL AS "migrationSubmitted", migration_operation_name IS NOT NULL AS "migrationOperationKnown",
  build_submitted_at IS NOT NULL AS "buildSubmitted", build_id AS "buildId",
  error_message AS "errorMessage", created_at::text AS "createdAt", completed_at::text AS "completedAt",
  ${DEPLOYMENT_STARTED_BY_SQL} AS "startedBy",
  (SELECT mr.name FROM managed_resources mr WHERE mr.organization_id = deployments.organization_id
    AND mr.id = deployments.managed_resource_id) AS "resourceName"`;
const columns = `${summaryFields}, build_logs AS "buildLogs", migration_logs AS "migrationLogs", rollout_logs AS "rolloutLogs"`;
const summaryColumns = `${summaryFields}, '' AS "buildLogs", '' AS "migrationLogs", '' AS "rolloutLogs"`;

async function transaction<T>(client: PoolClient, run: () => Promise<T>) {
  await client.query('BEGIN');
  try {
    const result = await run();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function withClient<T>(pool: Pool, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try { return await run(client); } finally { client.release(); }
}

const resourceLockKey = (organizationId: string, resourceId: string) => `deployment/${organizationId}/${resourceId}`;

async function withResourceLock<T>(client: PoolClient, organizationId: string, resourceId: string, run: () => Promise<T>) {
  const key = resourceLockKey(organizationId, resourceId);
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  try {
    return await run();
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
  }
}

/**
 * Reconciles any synchronous rollback row left in `rolling_out` after a web-process crash
 * (detected safely because PostgreSQL releases the session advisory lock on disconnect).
 */
export async function reconcileOrphanedRollbacks(
  db: Database,
  organizationId: string,
  environmentId?: string | null,
): Promise<number> {
  const { rows: candidates } = await db.query<{ id: string; environmentId: string }>(
    `SELECT id, environment_id AS "environmentId"
     FROM deployments
     WHERE organization_id = $1
       AND ($2::uuid IS NULL OR environment_id = $2)
       AND status = 'rolling_out'
       AND image IS NULL
       AND revision_name IS NOT NULL`,
    [organizationId, environmentId ?? null],
  );
  if (!candidates.length) return 0;

  const reconcileOnClient = async (client: PoolClient) => {
    let cleaned = 0;
    for (const candidate of candidates) {
      const lockKey = 'deployment-rollback/' + organizationId + '/' + candidate.id;
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        [lockKey],
      );
      if (!lock?.acquired) continue;
      const errorMessage = 'Rollback process terminated before recording completion. Verify active Cloud Run traffic in GCP before retrying.';
      const { rows: [failed] } = await client.query<Deployment>(
        `UPDATE deployments
         SET status = 'failed', error_message = $3, completed_at = clock_timestamp()
         WHERE organization_id = $1 AND id = $2 AND status = 'rolling_out'
           AND image IS NULL AND revision_name IS NOT NULL
         RETURNING ${columns}`,
        [organizationId, candidate.id, errorMessage],
      );
      if (!failed) continue;
      const cleared = await client.query(
        `UPDATE deployments
         SET active = false
         WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND active
           AND COALESCE(completed_at, created_at) <= (SELECT created_at FROM deployments WHERE organization_id = $1 AND id = $4)`,
        [organizationId, failed.environmentId, failed.managedResourceId, failed.id],
      );
      const environment = await findEnvironment(client, organizationId, failed.environmentId).catch(() => null);
      if (environment) {
        await appendAudit(client, environment, failed, 'deployment_failed', {
          errorMessage,
          reconciledOrphanedRollback: true,
          activeRevisionCleared: (cleared.rowCount ?? 0) > 0,
        });
      }
      cleaned += 1;
    }
    return cleaned;
  };

  if ('totalCount' in db) {
    return withClient(db, client => transaction(client, () => reconcileOnClient(client)));
  }
  return reconcileOnClient(db);
}

/**
 * The finders below take `scope`: the Organization id (the worker, which acts for no account) or
 * the signed-in actor. For an actor, a row of a project the account cannot reach ends exactly like
 * an id that names nothing (docs/adr/0006).
 */
type FinderScope = string | ActorContext;
const organizationOf = (scope: FinderScope) => (typeof scope === 'string' ? scope : scope.organizationId);

async function findEnvironment(db: Database, scope: FinderScope, environmentId: string, lock = false) {
  const organizationId = organizationOf(scope);
  const missing = () => new DeploymentNotFound('Environment not found.');
  if (!isUuid(environmentId)) throw missing();
  await refuseHidden(db, scope, environmentId, missing);
  const { rows: [environment] } = await db.query<EnvironmentTarget>(`
    SELECT e.id, e.name, e.protection_tier AS "protectionTier", e.application_id AS "applicationId",
      e.cloud_target_id AS "cloudTargetId", ct.project_id AS "projectId", ct.default_region AS region,
      ct.disconnected_at IS NOT NULL AS disconnected
    FROM environments e JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE e.organization_id = $1 AND e.id = $2 ${lock ? 'FOR SHARE OF e, ct' : ''}`, [organizationId, environmentId]);
  if (!environment) throw missing();
  return environment;
}

async function findResource(db: Database, scope: FinderScope, resourceId: string, environmentId?: string) {
  const organizationId = organizationOf(scope);
  if (environmentId != null && !isUuid(environmentId)) throw new DeploymentNotFound('Environment not found.');
  if (!isUuid(resourceId)) throw new DeploymentNotFound('Managed Resource not found.');
  // An Environment that names nothing finds no resource either: both end "not found" below.
  const missing = () => new DeploymentNotFound('Managed Service or Job not found.');
  await refuseHidden(db, scope, resourceId, missing);
  if (environmentId != null) await refuseHidden(db, scope, environmentId, missing);
  const { rows: [resource] } = await db.query<{ id: string; environmentId: string; name: string; type: 'service' | 'job'; provisioned: boolean; adopted: boolean }>(
    `SELECT id, environment_id AS "environmentId", name, resource_type AS type, applied_spec IS NOT NULL AS provisioned,
       adoption IS NOT NULL AS adopted
     FROM managed_resources WHERE organization_id = $1 AND id = $2
       AND released_at IS NULL AND ($3::uuid IS NULL OR environment_id = $3) AND resource_type IN ('service', 'job')`,
    [organizationId, resourceId, environmentId ?? null]);
  if (!resource) throw missing();
  if (resource.adopted) throw new DeploymentConflict('Git deployments are unavailable for adopted Services.');
  return resource;
}

async function findMigrationJob(db: Database, scope: FinderScope, environmentId: string, jobId: string) {
  const job = await findResource(db, scope, jobId, environmentId);
  if (job.type !== 'job') throw new InvalidDeploymentConfig('Choose a Managed Job in this Environment.');
  return job;
}

async function findDeployment(db: Database, scope: FinderScope, deploymentId: string, includeLogs = false) {
  const organizationId = organizationOf(scope);
  const missing = () => new DeploymentNotFound('Deployment not found.');
  if (!isUuid(deploymentId)) throw missing();
  await refuseHidden(db, scope, deploymentId, missing);
  const { rows: [deployment] } = await db.query<DeploymentRow>(`SELECT ${includeLogs ? columns : summaryColumns}, source_config AS source, service_rollout AS checkpoint, job_rollout AS "jobCheckpoint", promotion_generation AS "promotionGeneration", webhook_delivery AS "webhookDelivery", branch_poll_id AS "branchPollId",
      protected_git_authorized AS "protectedGitAuthorized", staged_build_source AS "stagedBuildSource",
      migration_submitted_at AS "migrationSubmittedAt", migration_operation_name AS "migrationOperationName", migration_correlation_id AS "migrationCorrelationId"
    FROM deployments WHERE organization_id = $1 AND id = $2`, [organizationId, deploymentId]);
  if (!deployment) throw missing();
  return deployment;
}

function publicDeployment({
  source: _source, checkpoint: _checkpoint, jobCheckpoint: _jobCheckpoint, promotionGeneration: _promotionGeneration, webhookDelivery: _webhookDelivery, branchPollId: _branchPollId,
  protectedGitAuthorized: _authorized, stagedBuildSource: _stagedBuildSource,
  migrationSubmittedAt: _submittedAt, migrationOperationName: _operationName, migrationCorrelationId: _correlationId, ...deployment
}: DeploymentRow): Deployment {
  return deployment;
}

function assertConnected(environment: EnvironmentTarget) {
  if (environment.disconnected) throw new DeploymentConflict('The project is disconnected.');
}

export async function hasActiveServiceTrafficOperation(db: Database, organizationId: string, environmentId: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM operations o
     WHERE o.organization_id = $1 AND o.status IN ('awaiting_confirmation', 'queued', 'running')
       AND o.operation_type IN ('service_traffic_update', 'service_rollback', 'external_revision_rollback')
       AND (o.environment_id = $2 OR EXISTS (
         SELECT 1 FROM managed_resources mr
         JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
         JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
         WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'service'
           AND mr.name = o.resource_name AND ct.project_id = o.parameters->>'projectId'
           AND ct.default_region = o.parameters->>'region'
       )) LIMIT 1`, [organizationId, environmentId],
  );
  return Boolean(rowCount);
}

const serviceLockKey = (organizationId: string, environment: EnvironmentTarget, name: string) =>
  `service-traffic/${organizationId}/${environment.projectId}/${environment.region}/${name}`;

async function withServiceLock<T>(
  client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string, run: () => Promise<T>,
) {
  return withRolloutLock(client, serviceLockKey(organizationId, environment, name), run);
}

async function withRolloutLock<T>(client: PoolClient, key: string, run: () => Promise<T>) {
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  try { return await run(); }
  finally { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]); }
}

async function readPromotionControl(client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string) {
  const { rows: [control] } = await client.query<{ generation: number; paused: boolean }>(
    `SELECT promotion_generation AS generation, auto_promote_paused AS paused
     FROM service_traffic_controls
     WHERE (organization_id, project_id, region, native_name) = ($1, $2, $3, $4)`,
    [organizationId, environment.projectId, environment.region, name],
  );
  return control ?? { generation: 0, paused: false };
}

async function assertNoSubmittedServiceRollout(
  client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string, ignoreId?: string,
) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM deployments d
     JOIN managed_resources mr ON (mr.organization_id, mr.environment_id, mr.id) =
       (d.organization_id, d.environment_id, d.managed_resource_id)
     JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE d.organization_id = $1 AND ($2::uuid IS NULL OR d.id <> $2) AND ct.project_id = $3 AND ct.default_region = $4
       AND mr.name = $5 AND mr.resource_type = 'service' AND d.status = 'rolling_out'
       AND d.service_rollout->>'submitted' = 'true' LIMIT 1`,
    [organizationId, ignoreId ?? null, environment.projectId, environment.region, name],
  );
  if (rowCount) throw new DeploymentConflict('A submitted rollout for this Service is awaiting recovery.');
}

async function protectedServiceEnvironment(client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string) {
  const { rows: [match] } = await client.query<{ name: string }>(
    `SELECT e.name FROM managed_resources mr
     JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE mr.organization_id = $1 AND ct.project_id = $2 AND ct.default_region = $3
       AND mr.resource_type = 'service' AND mr.name = $4 AND e.protection_tier = 'protected'
     ORDER BY e.id LIMIT 1`,
    [organizationId, environment.projectId, environment.region, name],
  );
  return match?.name;
}

async function assertNoUnresolvedMigration(db: Database, organizationId: string, environmentId: string,
  ignoreDeploymentId?: string) {
  const { rowCount } = await db.query(`
    SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = $2 AND status = 'migrating'
      AND ($3::uuid IS NULL OR id <> $3) AND migration_submitted_at IS NOT NULL LIMIT 1`,
  [organizationId, environmentId, ignoreDeploymentId ?? null]);
  if (rowCount) throw new DeploymentConflict('A pre-deploy migration Job in this Environment is still running or awaiting recovery.');
}

async function assertEnvironmentAvailableForDeployment(db: Database, organizationId: string, environmentId: string,
  ignoreDeploymentId?: string, acceptedOverrides: readonly string[] = []) {
  // Request time and again in the worker: no deployment into an environment from a copied database,
  // unless the user accepted the `copied_database` warning for it (recorded on the deployment's row).
  const recorded = ignoreDeploymentId ? await deploymentConfirmedOverrides(db, organizationId, ignoreDeploymentId) : [];
  const conflict = await unconfirmedInstallConflict(db, organizationId, environmentId, [...acceptedOverrides, ...recorded]);
  if (conflict) throw installConflictAs(conflict, new DeploymentConflict(conflict.reason));
  await assertNoUnresolvedMigration(db, organizationId, environmentId, ignoreDeploymentId);
  if (await hasActiveServiceTrafficOperation(db, organizationId, environmentId)) {
    throw new DeploymentConflict('This Environment has an active Service traffic Operation.');
  }
  await reconcileOrphanedRollbacks(db, organizationId, environmentId);
  const { rowCount } = await db.query(`
    SELECT 1 FROM resource_ownership_changes WHERE organization_id = $1 AND environment_id = $2
      AND status IN ${activeOwnershipStatuses} AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
    UNION ALL
    SELECT 1 FROM structural_changes WHERE organization_id = $1 AND environment_id = $2
      AND status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
    UNION ALL
    SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2
      AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')
    UNION ALL
    SELECT 1 FROM operations WHERE organization_id = $1
      AND status IN ('awaiting_confirmation', 'queued', 'running')
      AND left(operation_type, 3) = 'db_'
      AND (environment_id = $2 OR parameters->>'sourceEnvironmentId' = $2::text)
    UNION ALL
    SELECT 1 FROM database_admin_mutations dam WHERE dam.reservation_released_at IS NULL AND (
      (dam.organization_id = $1 AND dam.environment_id = $2)
      OR EXISTS (
        SELECT 1 FROM managed_resources mr
        JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
        JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'database'
          AND ct.project_id = dam.project_id AND mr.name = dam.instance_name
      )
    )
    UNION ALL ${activeStateMoveSql('$1', '= $2')}
    LIMIT 1`, [organizationId, environmentId]);
  if (rowCount) throw new DeploymentConflict('The Environment is locked by an active infrastructure operation.');
}

function deploymentLog(client: PoolClient, keys: [string, string], column: 'build_logs' | 'migration_logs' | 'rollout_logs') {
  return async (chunk: string) => {
    await client.query(`UPDATE deployments SET ${column} = ${column} || $3 WHERE organization_id = $1 AND id = $2`,
      [...keys, chunk]);
  };
}

async function appendAudit(db: PoolClient, environment: EnvironmentTarget, deployment: Deployment, action: string, details: object = {}) {
  await db.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
    actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
  [deployment.organizationId, environment.applicationId, environment.id, environment.cloudTargetId, deployment.actor,
    action, deployment.status, { deploymentId: deployment.id, managedResourceId: deployment.managedResourceId,
      commitSha: deployment.commitSha, image: deployment.image, mode: deployment.mode, revisionName: deployment.revisionName, ...details }]);
}

/** The warnings the user accepted when this deployment was requested (migration 051). */
async function deploymentConfirmedOverrides(db: Database, organizationId: string, deploymentId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM deployments WHERE organization_id = $1 AND id = $2`, [organizationId, deploymentId]);
  return row?.confirmedOverrides ?? [];
}

/** True when the user accepted the `protected_environment` warning for this deployment (recorded in its request audit entry). */
async function acceptedProtectedPromotion(db: Database, organizationId: string, deploymentId: string) {
  const { rowCount } = await db.query(`SELECT 1 FROM audit_log
    WHERE organization_id = $1 AND action = 'deployment_requested' AND details->>'deploymentId' = $2
      AND details->'acceptedOverrides' ? 'protected_environment' LIMIT 1`, [organizationId, deploymentId]);
  return Boolean(rowCount);
}

/**
 * One job builds the image, runs its migrations and rolls it out, each waited on for up to 450
 * polls, so an hour could run out while it still ran. The heartbeat notices a worker that stopped
 * (queue-limits.ts).
 */
export const DEPLOYMENT_QUEUE_OPTIONS = {
  expireInSeconds: LONG_JOB_EXPIRE_SECONDS, heartbeatSeconds: JOB_HEARTBEAT_SECONDS,
} as const;

export async function ensureDeploymentQueue(boss: PgBoss) {
  await ensureQueueOptions(boss, DEPLOYMENT_QUEUE, DEPLOYMENT_QUEUE_OPTIONS);
}

async function insertDeployment(client: PoolClient, boss: PgBoss, organizationId: string,
  environment: EnvironmentTarget, resourceId: string, source: DeploymentSource, commitSha: string, actor: string,
  delivery: string | null, mode: DeploymentMode, promotionGeneration: number | null, protectedGitAuthorized: boolean,
  branchPollId: string | null = null, startedBy: StartedBy = startedByOperator({ actor }), acceptedOverrides: readonly string[] = []) {
  const { rows: [deployment] } = await client.query<Deployment>(`INSERT INTO deployments
    (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, webhook_delivery,
     image, rollout_mode, promotion_generation, protected_git_authorized, branch_poll_id, started_by_kind, started_by_details)
    VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [organizationId, environment.id, resourceId, source, commitSha, actor, delivery,
    source.sourceType === 'image_digest' ? source.image : null, mode, promotionGeneration, protectedGitAuthorized, branchPollId,
    startedBy.kind, startedByDetails(startedBy)]);
  if (!deployment) return null;
  const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
  const jobId = await boss.send(DEPLOYMENT_QUEUE, payload, {
    retryLimit: 8, retryDelay: 15, retryBackoff: true,
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!jobId) throw new Error('Deployment could not be queued.');
  await appendAudit(client, environment, deployment, 'deployment_requested',
    { startedBy, ...(acceptedOverrides.length ? { acceptedOverrides } : {}) });
  return deployment;
}

/**
 * The first deploy of a new service from a container image, kept on its set-up change
 * (`structural_changes.github_deploy`, which holds the first deploy of a new service whatever its
 * source; rows without `kind` are GitHub deploys). Written by `upsertService` with `firstImage`.
 */
export interface FirstImageDeployIntent {
  kind: 'image';
  image: string;
  /** Send 100% of traffic to the new revision. Never true for a Protected environment. */
  promote: boolean;
  actor: string;
  /** The Protected environment name typed as the confirmation, or null in a standard environment. */
  protectedName: string | null;
}

/**
 * Why a first deploy kept on a set-up change will never run (`github_deploy.ended`). Only the newest
 * change of a service that is not set up yet carries it, and it is used at most once
 * (`firstDeploymentId`). `handed_on`: a later change of the service took it over. `replaced`: a later
 * request named its own first image. `superseded`: a later change of the service does not carry it.
 * `setup_incomplete`: the setup reached Google Cloud but did not finish, so the service is set up
 * and its next changes are ordinary settings changes. `discarded`: the change was discarded.
 * `already_deployed`: the service had a deployment when its setup finished.
 */
export type FirstDeployEnd = 'handed_on' | 'replaced' | 'superseded' | 'setup_incomplete' | 'discarded' | 'already_deployed';

/**
 * The sentence the preview of a change shows when applying it also deploys a first image, with
 * the decision `queueFirstImageDeployment` will make against the environment as it is now.
 */
export async function firstImagePreviewNote(client: PoolClient, organizationId: string, environment: EnvironmentTarget,
  resourceId: string, intent: FirstImageDeployIntent): Promise<string> {
  const resource = await findResource(client, organizationId, resourceId, environment.id);
  const currentProtectedName = environment.protectionTier === 'protected' ? environment.name
    : await protectedServiceEnvironment(client, organizationId, environment, resource.name);
  if (currentProtectedName && currentProtectedName !== intent.protectedName) {
    return `The image ${intent.image} was asked for with this service, but a deploy to it now needs the Protected environment name `
      + `${currentProtectedName} typed, so applying this change does not deploy the image. Deploy it to ${resource.name} from Deploy afterwards.`;
  }
  return intent.promote && !currentProtectedName
    ? `Applying this change also deploys the image ${intent.image} to ${resource.name} and sends it all traffic.`
    : `Applying this change also deploys the image ${intent.image} to ${resource.name}, without traffic. `
      + `Move traffic to it from the service's Deployments tab when it is ready.`;
}

/** Recorded instead of deploying when the environment became Protected after the image was confirmed. */
export const FIRST_IMAGE_PROTECTED_MESSAGE = 'This environment became Protected after the deploy was requested, so the image was not deployed. '
  + 'Deploy the image to this service again from Deploy and type the environment name to confirm.';

/**
 * Why a first image confirmed for one protection is not deployed under the protection the service
 * has now (`queueFirstImageDeployment`). `current` is the Protected environment name that confirms
 * a deploy to the service now; `confirmed` the one typed with the request, or null.
 */
export function firstImageProtectionMessage(environment: Pick<EnvironmentTarget, 'name' | 'protectionTier'>,
  current: string, confirmed: string | null): string {
  if (confirmed !== null && environment.protectionTier === 'protected' && current === environment.name) {
    return `This environment was renamed to ${current} after the deploy was requested, so the image was not deployed. `
      + 'Deploy the image to this service again from Deploy and type the new name to confirm.';
  }
  if (environment.protectionTier === 'protected') return FIRST_IMAGE_PROTECTED_MESSAGE;
  return `A service with this name in the same project and region belongs to the Protected environment ${current}, `
    + 'so the image was not deployed. Deploy the image to this service again from Deploy and type that environment name to confirm.';
}

/**
 * Called in the transaction that records successful provisioning: queues the first deployment of a
 * new service that its set-up change carries, from GitHub or from a container image. Because it is
 * part of that transaction, the deploy starts even when nobody has the Deploy page open.
 */
export async function queueProvisionedFirstDeployment(client: PoolClient, boss: PgBoss, organizationId: string,
  environment: EnvironmentTarget, changeId: string, resourceId: string) {
  const { rows: [request] } = await client.query<{ intent: {
    config: DeploymentSourceConfig; commitSha: string; actor: string; protectedName: string | null;
  } | FirstImageDeployIntent; confirmedOverrides: string[] }>(`SELECT github_deploy AS intent, confirmed_overrides AS "confirmedOverrides" FROM structural_changes
    WHERE organization_id = $1 AND id = $2 AND github_deploy IS NOT NULL AND NOT (github_deploy ? 'firstDeploymentId')
      AND NOT (github_deploy ? 'ended')`,
  [organizationId, changeId]);
  if (!request) return;
  if ('kind' in request.intent && request.intent.kind === 'image') {
    // A first image is for a service with no deployment yet. One that already has one (deployed
    // from Deploy while this change waited) keeps what it runs.
    const { rowCount } = await client.query(`SELECT 1 FROM deployments WHERE organization_id = $1 AND managed_resource_id = $2 LIMIT 1`,
      [organizationId, resourceId]);
    if (rowCount) {
      await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('ended', 'already_deployed')
        WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
      return;
    }
  }
  // The service was created after the user accepted the copied-database warning: so is its first deployment.
  const copiedConfirmed = request.confirmedOverrides.includes('copied_database');
  if (copiedConfirmed) await allowInstallConflictInTransaction(client, [environment.id]);
  const acceptedOverrides = copiedConfirmed ? ['copied_database'] : [];
  if ('kind' in request.intent && request.intent.kind === 'image') {
    const first = await queueFirstImageDeployment(client, boss, organizationId, environment, resourceId, request.intent, acceptedOverrides);
    await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('firstDeploymentId', $3::text)
      WHERE organization_id = $1 AND id = $2`, [organizationId, changeId, first.id]);
    return;
  }
  const { config, commitSha, actor, protectedName } = request.intent as Exclude<typeof request.intent, FirstImageDeployIntent>;
  const resource = await findResource(client, organizationId, resourceId, environment.id);
  const currentProtectedName = environment.protectionTier === 'protected' ? environment.name
    : await protectedServiceEnvironment(client, organizationId, environment, resource.name);
  const authorized = Boolean(protectedName && protectedName === currentProtectedName);
  // The account that asked for this Service had its own connection to the installation then
  // (createServiceFromGitHub). Provisioning finishes for no account, so only the installation is checked.
  const { rows: [installation] } = await client.query(`SELECT 1 FROM github_app_installations
    WHERE organization_id = $1 AND id = $2 FOR KEY SHARE`, [organizationId, config.githubInstallationId]);
  if (installation) {
    const saved = await client.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id,
      config, protected_authorization, github_installation_id, github_repository_id, branch_poll_tip, branch_poll_after)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NOT NULL THEN now() + ${branchPollInterval} END)
      ON CONFLICT (organization_id, environment_id, managed_resource_id) DO NOTHING`,
    [organizationId, environment.id, resourceId, config, authorized ? config : null,
      config.githubInstallationId, config.githubRepositoryId, config.pushDetection === 'poll' ? commitSha : null]);
    // An explicit configuration change during provisioning takes precedence over the original selection.
    if (!saved.rowCount) return;
    if (authorized) {
      await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
        actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'deployment_source_authorized', 'approved', $6)`,
      [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, actor,
        { managedResourceId: resourceId, protectedEnvironment: protectedName, source: config }]);
    }
  }
  const control = await readPromotionControl(client, organizationId, environment, resource.name);
  // The deployment worker checks installation ownership and environment protection again before making Cloud mutations.
  const first = await insertDeployment(client, boss, organizationId, environment, resourceId, config, commitSha, actor,
    null, rolloutModeFor(resource.type, Boolean(currentProtectedName), 'automatic'), control.paused ? null : control.generation, authorized,
    null, startedByOperator({ actor }), acceptedOverrides);
  if (first) await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('firstDeploymentId', $3::text)
    WHERE organization_id = $1 AND id = $2`, [organizationId, changeId, first.id]);
}

/**
 * The image deploy of `queueProvisionedFirstDeployment`: the same deployment "Deploy image" queues
 * on a provisioned service (`stageImage`), with the checks it makes repeated against the
 * environment as it is now. Returns the deployment, or the failed one recorded in its place.
 */
async function queueFirstImageDeployment(client: PoolClient, boss: PgBoss, organizationId: string, environment: EnvironmentTarget,
  resourceId: string, intent: FirstImageDeployIntent, acceptedOverrides: readonly string[]) {
  const resource = await findResource(client, organizationId, resourceId, environment.id);
  const currentProtectedName = environment.protectionTier === 'protected' ? environment.name
    : await protectedServiceEnvironment(client, organizationId, environment, resource.name);
  const source: DeploymentSource = { sourceType: 'image_digest', image: parseApprovedImageDigest(intent.image) };
  const startedBy = startedByOperator({ actor: intent.actor });
  if (currentProtectedName && currentProtectedName !== intent.protectedName) {
    // The image was confirmed for a standard environment (or another name): a Protected one needs
    // its name typed. Recorded as a failed deployment, so the service page says what to do.
    const errorMessage = firstImageProtectionMessage(environment, currentProtectedName, intent.protectedName);
    const { rows: [failed] } = await client.query<Deployment>(`INSERT INTO deployments
      (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, image, rollout_mode,
       error_message, completed_at, protected_git_authorized, started_by_kind, started_by_details)
      VALUES ($1, $2, $3, $4, '', $5, 'failed', $6, 'candidate', $7, clock_timestamp(), false, $8, $9) RETURNING ${columns}`,
    [organizationId, environment.id, resourceId, source, intent.actor, source.image, errorMessage,
      startedBy.kind, startedByDetails(startedBy)]);
    await appendAudit(client, environment, failed, 'deployment_failed', { errorMessage, startedBy });
    return failed;
  }
  const control = await readPromotionControl(client, organizationId, environment, resource.name);
  const mode: DeploymentMode = intent.promote && !currentProtectedName ? 'automatic' : 'candidate';
  const deployment = await insertDeployment(client, boss, organizationId, environment, resourceId, source, '', intent.actor,
    null, mode, control.paused ? null : control.generation, false, null, startedBy, acceptedOverrides);
  if (!deployment) throw new DeploymentConflict('The first image deploy could not be queued.');
  return deployment;
}

export function deployments(pool: Pool, boss: PgBoss, scope: string | ActorContext) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const defaultActor = typeof scope === 'string' ? 'local operator' : scope.actor;
  // The Google account whose GitHub connections count for a change to a Git source. Null for work
  // that runs for no account (pushes, polling): it changes no source.
  const connectionAccount = githubConnectionAccount(scope);

  /**
   * A Git source that uses a GitHub App installation is changed only by a Google account with its
   * own connection to that installation. Deploying what is configured does not come through here.
   */
  async function assertOwnsSourceConnection(db: Database, current: { config: DeploymentSourceConfig } | undefined) {
    const installationId = current?.config.githubInstallationId;
    if (installationId && !(await hasGitHubConnection(db, organizationId, installationId, connectionAccount))) {
      throw new GitHubConnectionRequired();
    }
  }

  async function protectionName(client: PoolClient, environment: EnvironmentTarget, resource: Awaited<ReturnType<typeof findResource>>) {
    return environment.protectionTier === 'protected' ? environment.name
      : resource.type === 'service' ? protectedServiceEnvironment(client, organizationId, environment, resource.name) : undefined;
  }

  async function readSource(db: Database, resource: Awaited<ReturnType<typeof findResource>>) {
    const { rows: [source] } = await db.query<{ config: DeploymentSourceConfig; authorized: boolean }>(
      `SELECT config, COALESCE(config = protected_authorization, false) AS authorized
       FROM deployment_sources WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3`,
      [organizationId, resource.environmentId, resource.id],
    );
    return source;
  }

  async function configureGitSource(managedResourceId: string, input: unknown, environmentId?: string, confirmationText?: unknown,
    verifyGitHubSource?: (config: DeploymentSourceConfig & { githubInstallationId: string; githubRepositoryId: string }) => Promise<string | void>) {
    const config = parseDeploymentSource(input);
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    if (config.webhookMode && resource.type !== 'service') {
      throw new InvalidDeploymentConfig('Only Managed Services can stage candidates from Git pushes.');
    }
    let verifiedTip: string | void = undefined;
    const { githubInstallationId, githubRepositoryId } = config;
    // Both checks come before GitHub is asked anything: the installation the source uses now, and
    // the one being chosen, each need this account's own connection.
    await assertOwnsSourceConnection(pool, await readSource(pool, resource));
    if (githubInstallationId && githubRepositoryId) {
      if (resource.type !== 'service' || !verifyGitHubSource) {
        throw new InvalidDeploymentConfig('Choose a GitHub App repository and branch for a Managed Service.');
      }
      await requireGitHubConnection(pool, organizationId, githubInstallationId, connectionAccount);
      verifiedTip = await verifyGitHubSource({ ...config, githubInstallationId, githubRepositoryId });
    }
    return withClient(pool, client => transaction(client, async () => {
      const environment = await lockDeploymentEnvironment(client, resource);
      const protectedName = await protectionName(client, environment, resource);
      if (protectedName) {
        if (confirmationText !== protectedName || config.automaticDeploy === undefined) {
          throw new InvalidDeploymentConfig('Choose automatic deployment and enter the exact protected Environment name to authorize this source.');
        }
      }
      if (config.preDeployMigrationJobId) {
        if (config.preDeployMigrationJobId === managedResourceId) throw new InvalidDeploymentConfig('Choose a separate migration Job.');
        await findMigrationJob(client, scope, resource.environmentId, config.preDeployMigrationJobId);
      }
      const current = await readSource(client, resource);
      // Checked again under the lock: the source may have been changed since the check above.
      await assertOwnsSourceConnection(client, current);
      if (githubInstallationId && !config.pushDetection && (config.automaticDeploy || config.webhookMode)) {
        const saved = current?.config;
        const alreadyDetecting = saved?.githubInstallationId && (saved.automaticDeploy !== false || saved.webhookMode);
        config.pushDetection = alreadyDetecting ? saved.pushDetection ?? 'webhook' : 'poll';
      }
      const baseline = config.pushDetection === 'poll' ? parseCommitSha(verifiedTip) : null;
      const preservePoll = baseline !== null && current?.config.pushDetection === 'poll' &&
        current.config.repo === config.repo && current.config.branch === config.branch &&
        current.config.githubInstallationId === githubInstallationId && current.config.githubRepositoryId === githubRepositoryId;
      const saved = await client.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config,
        protected_authorization, github_installation_id, github_repository_id, branch_poll_tip, branch_poll_after)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NOT NULL THEN now() + ${branchPollInterval} END)
        ON CONFLICT (organization_id, environment_id, managed_resource_id)
        DO UPDATE SET config = EXCLUDED.config, protected_authorization = EXCLUDED.protected_authorization,
          github_installation_id = EXCLUDED.github_installation_id, github_repository_id = EXCLUDED.github_repository_id,
          branch_poll_tip = CASE WHEN $9 THEN deployment_sources.branch_poll_tip ELSE EXCLUDED.branch_poll_tip END,
          branch_poll_after = CASE WHEN $9 THEN LEAST(deployment_sources.branch_poll_after, EXCLUDED.branch_poll_after)
            ELSE EXCLUDED.branch_poll_after END,
          branch_poll_claim = NULL,
          last_branch_poll = CASE WHEN $9 THEN deployment_sources.last_branch_poll END,
          last_webhook_delivery = CASE
            WHEN deployment_sources.config->>'repo' = EXCLUDED.config->>'repo'
              AND deployment_sources.config->>'branch' = EXCLUDED.config->>'branch'
              AND deployment_sources.github_installation_id IS NOT DISTINCT FROM EXCLUDED.github_installation_id
              AND deployment_sources.github_repository_id IS NOT DISTINCT FROM EXCLUDED.github_repository_id
            THEN deployment_sources.last_webhook_delivery END
        WHERE deployment_sources.github_installation_id IS NULL OR EXCLUDED.github_installation_id IS NOT NULL`,
      [organizationId, resource.environmentId, resource.id, config, protectedName ? config : null,
        githubInstallationId ?? null, githubRepositoryId ?? null, baseline, preservePoll]);
      if (saved.rowCount === 0) throw new InvalidDeploymentConfig('Choose a repository from a connected GitHub App installation.');
      if (protectedName) {
        await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
          actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'deployment_source_authorized', 'approved', $6)`,
        [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, defaultActor,
          { managedResourceId: resource.id, protectedEnvironment: protectedName, source: config }]);
      }
      return config;
    }));
  }

  async function enqueue(client: PoolClient, environment: EnvironmentTarget, resourceId: string, source: DeploymentSource,
    commitSha: string, actor: string, delivery: string | null = null, mode: DeploymentMode = 'automatic', protectedGitAuthorized = false,
    branchPollId: string | null = null, startedBy?: StartedBy, acceptedOverrides: readonly string[] = []) {
    assertConnected(environment);
    await assertEnvironmentAvailableForDeployment(client, organizationId, environment.id, undefined, acceptedOverrides);
    const resource = await findResource(client, scope, resourceId, environment.id);
    let control: Awaited<ReturnType<typeof readPromotionControl>> | null = null;
    if (resource.type === 'service') {
      await assertNoSubmittedServiceRollout(client, organizationId, environment, resource.name);
      control = await readPromotionControl(client, organizationId, environment, resource.name);
    }
    if (mode === 'candidate' && (resource.type !== 'service' || !resource.provisioned)) {
      throw new DeploymentConflict('Choose a provisioned Managed Service to stage a candidate.');
    }
    return insertDeployment(client, boss, organizationId, environment, resourceId, source, commitSha, actor,
      delivery, mode, control && !control.paused ? control.generation : null, protectedGitAuthorized, branchPollId, startedBy,
      acceptedOverrides);
  }

  async function lockDeploymentEnvironment(client: PoolClient, resource: Awaited<ReturnType<typeof findResource>>, wait = true) {
    const initial = await findEnvironment(client, scope, resource.environmentId);
    if (resource.type === 'service') {
      const key = serviceLockKey(organizationId, initial, resource.name);
      if (wait) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      } else {
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
        );
        if (!lock?.acquired) throw new DeploymentConflict('The Service has an active Cloud Run update. Try again once it settles.');
      }
    }
    const environment = await findEnvironment(client, scope, resource.environmentId, true);
    if (initial.projectId !== environment.projectId || initial.region !== environment.region) {
      throw new DeploymentConflict('The project changed. Refresh before deploying.');
    }
    return environment;
  }

  async function triggerDeployment(managedResourceId: string, { commitSha, actor = defaultActor, mode = 'automatic',
    confirmationText, reviewedSource, confirmOverrides }: {
    commitSha?: unknown; actor?: string; mode?: unknown; confirmationText?: unknown; reviewedSource?: unknown;
    /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
    confirmOverrides?: ReadonlySet<string>;
  }, gitPort?: GitProviderPort, environmentId?: string) {
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    if (mode !== 'automatic' && mode !== 'candidate') throw new InvalidDeploymentConfig('Choose a deployment mode.');
    // Deploying the source as it is configured needs no GitHub connection of the signed-in account:
    // whoever made the connection decided that this repository deploys to this project.
    const source = await readSource(pool, resource);
    if (!source) throw new DeploymentConflict('Connect a Git source before deploying.');
    if (commitSha === undefined && !gitPort) throw new DeploymentConflict('Configure a Git provider to resolve the branch.');
    const resolve = () => gitPort?.resolveCommit(source.config.repo, source.config.branch, source.config);
    const sha = parseCommitSha(commitSha === undefined ? await resolve() : commitSha);
    // A commit named by the caller is new use of the installation unless this Service built it
    // before from the same repository through the same installation. An account without its own
    // connection deploys the configured branch or an earlier build again, not any commit of the
    // repository. An earlier deployment counts only when it produced an image (the code is then
    // already in the project): a row that failed before the build, or one made while the Service
    // had another source, proves nothing about this repository.
    const installationId = source.config.githubInstallationId;
    if (commitSha !== undefined && installationId &&
        !(await hasGitHubConnection(pool, organizationId, installationId, connectionAccount))) {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM deployments WHERE organization_id = $1 AND managed_resource_id = $2 AND commit_sha = $3
           AND image IS NOT NULL AND source_config->>'githubInstallationId' = $4 AND source_config->>'githubRepositoryId' = $5
         LIMIT 1`, [organizationId, resource.id, sha, installationId, source.config.githubRepositoryId ?? null]);
      if (!rowCount) throw new DeploymentConflict(GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE);
    }
    return withClient(pool, client => transaction(client, async () => {
      const environment = await lockDeploymentEnvironment(client, resource);
      const current = await readSource(client, resource);
      if (!current || JSON.stringify(parseDeploymentSource(current.config)) !== JSON.stringify(parseDeploymentSource(source.config))) {
        throw new DeploymentConflict('The Git source changed. Review it again before deploying.');
      }
      const protectedName = await protectionName(client, environment, resource);
      const copied = await copiedDatabaseCheck(client, organizationId, [environment.id]);
      // A Git source saved before the Environment became protected was never confirmed for it.
      const overrides = requireOverrides(confirmOverrides, [copied.warning, Boolean(protectedName) && !current.authorized && {
        code: 'protected_environment',
        message: `${protectedName} is a protected Environment and this Git source was never confirmed for it.`,
      }]).map(warning => warning.code);
      if (copied.warning) await copied.allow();
      if (protectedName) {
        if (mode === 'candidate' || !current.config.automaticDeploy) {
          if (confirmationText !== protectedName ||
              JSON.stringify(parseDeploymentSource(reviewedSource)) !== JSON.stringify(parseDeploymentSource(current.config))) {
            throw new InvalidDeploymentConfig('Review the Git source and its migration Job, then enter the exact protected Environment name.');
          }
        }
        if (commitSha !== undefined) throw new InvalidDeploymentConfig('Protected Git deploys resolve the current configured branch tip.');
      }
      // The confirmation checks above follow the requested mode; the queued mode does not:
      // a protected Service deployment always starts without traffic (`rolloutModeFor`).
      const deployment = await enqueue(client, environment, resource.id, current.config, sha, actor, null,
        rolloutModeFor(resource.type, Boolean(protectedName), mode), Boolean(protectedName), null, undefined, overrides);
      if (!deployment) throw new Error('Deployment could not be created.');
      return deployment;
    }));
  }

  /**
   * Stages an image digest as a new revision of a provisioned Managed Service. With `promote: true`
   * the deployment runs in `automatic` mode: the worker moves 100% of traffic to the new revision
   * through the same automatic promotion as Git deploys, which still stops when promotion is paused,
   * its generation changed, or live traffic moved. Every other check is the same in both modes.
   * In a protected Environment `promote: true` is an "Are you sure?" warning (`protected_environment`):
   * normally its candidates get traffic only through the confirmed traffic change.
   */
  async function stageImage(managedResourceId: string, imageInput: unknown, confirmationText: unknown, environmentId: string,
    promote: unknown = false, confirmOverrides?: ReadonlySet<string>) {
    if (typeof promote !== 'boolean') throw new InvalidDeploymentConfig('Choose whether the new revision gets traffic.');
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    if (resource.type === 'job') {
      // A Job has no traffic: deploying an image digest sets the image its next executions run,
      // through the same Job rollout as a Git deploy (the structural plan never manages the image).
      if (!resource.provisioned) throw new DeploymentConflict('Choose a provisioned Managed Job to deploy an image.');
      if (promote) throw new InvalidDeploymentConfig('A Job has no traffic to promote. Deploy the image without promote.');
    } else if (resource.type !== 'service' || !resource.provisioned) {
      throw new DeploymentConflict('Choose a provisioned Managed Service to stage a candidate.');
    }
    return withClient(pool, client => transaction(client, async () => {
      const environment = await lockDeploymentEnvironment(client, resource);
      const image = parseApprovedImageDigest(imageInput);
      const protectedName = await protectionName(client, environment, resource);
      // Protected environments normally move traffic only through the separate, confirmed traffic
      // change on the service's Deployments tab. Promoting straight away is the user's call.
      const copied = await copiedDatabaseCheck(client, organizationId, [environment.id]);
      const overrides = requireOverrides(confirmOverrides, [copied.warning, Boolean(protectedName && promote) && {
        code: 'protected_environment',
        message: `${protectedName} is a protected Environment. Deploying this image sends all traffic to it right away.`,
      }]).map(warning => warning.code);
      if (copied.warning) await copied.allow();
      if (confirmationText !== (protectedName ?? image)) {
        throw new InvalidDeploymentConfig(protectedName
          ? 'Enter the exact protected Environment name to confirm staging.'
          : 'Enter the exact image digest reference to confirm staging.');
      }
      const deployment = await enqueue(client, environment, resource.id, { sourceType: 'image_digest', image },
        '', defaultActor, null, promote || resource.type === 'job' ? 'automatic' : 'candidate', false, null, undefined, overrides);
      if (!deployment) throw new DeploymentConflict('The candidate could not be queued.');
      return deployment;
    }));
  }

  async function applyBranchPoll(claim: BranchPollClaim, sha: string) {
    if (claim.organizationId !== organizationId) throw new DeploymentNotFound('Git source not found.');
    return withClient(pool, client => transaction(client, async () => {
      await client.query("SET LOCAL lock_timeout = '2s'");
      const resource = await findResource(client, scope, claim.resourceId, claim.environmentId);
      if (!resource.provisioned || resource.type !== 'service') return null;
      const environment = await lockDeploymentEnvironment(client, resource, false);
      if (environment.disconnected) return null;
      const keys = [organizationId, environment.id, resource.id, claim.id];
      const { rows: [current] } = await client.query<{ config: DeploymentSourceConfig; authorized: boolean; tip: string | null }>(
        `SELECT ds.config, COALESCE(ds.config = ds.protected_authorization, false) AS authorized, ds.branch_poll_tip AS tip
         FROM deployment_sources ds
         JOIN github_app_installations i ON (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)
         WHERE ds.organization_id = $1 AND ds.environment_id = $2 AND ds.managed_resource_id = $3 AND ds.branch_poll_claim = $4
         FOR UPDATE OF ds FOR KEY SHARE OF i`, keys);
      if (!current || current.config.pushDetection !== 'poll' || !isDeepStrictEqual(current.config, claim.config)) return null;
      const protectedName = await protectionName(client, environment, resource);
      const mode = current.config.webhookMode ?? 'automatic';
      const canEnqueue = (!protectedName || current.authorized) && (mode === 'candidate' || current.config.automaticDeploy === true);
      const deployment = canEnqueue && current.tip !== null && current.tip !== sha
        ? await enqueue(client, environment, resource.id, current.config, sha, defaultActor, null,
          rolloutModeFor(resource.type, Boolean(protectedName), mode), Boolean(protectedName), claim.id,
          { kind: 'scheduled_sync', name: defaultActor, repository: current.config.repo, branch: current.config.branch })
        : null;
      await client.query(`UPDATE deployment_sources ds SET branch_poll_tip = $5, branch_poll_claim = NULL,
          last_branch_poll = ds.last_branch_poll || jsonb_build_object(
            'checkedAt', clock_timestamp(), 'commitSha', $6::text, 'status', 'succeeded',
            'errorCode', NULL, 'errorMessage', NULL, 'retryAt', GREATEST(ds.branch_poll_after, i.branch_poll_after))
        FROM github_app_installations i
        WHERE ds.organization_id = $1 AND ds.environment_id = $2 AND ds.managed_resource_id = $3
          AND ds.branch_poll_claim = $4 AND ds.config = $7 AND (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)`,
      [...keys, current.tip === null || deployment ? sha : current.tip, sha, claim.config]);
      return deployment;
    }));
  }

  async function handleGitWebhook(headers: Headers, rawBody: Uint8Array, gitPort: GitProviderPort,
    { durable = false, receivedAt }: { durable?: boolean; receivedAt?: string } = {}) {
    const push = await gitPort.verifyPush(headers, rawBody);
    if (!push) return [];
    const sha = parseCommitSha(push.commitSha);
    const delivery = createHash('sha256').update(rawBody).digest('hex');
    const received = receivedAt && Number.isFinite(Date.parse(receivedAt)) ? receivedAt : new Date().toISOString();
    let blocked = false;
    const deployments = await withClient(pool, client => transaction(client, async () => {
      const { rows } = await client.query<{ environmentId: string; resourceId: string }>(
        `SELECT ds.environment_id AS "environmentId", ds.managed_resource_id AS "resourceId"
         FROM deployment_sources ds
         WHERE ds.organization_id = $1 AND ds.config->>'repo' = $2 AND ds.config->>'branch' = $3
           AND ds.config->>'pushDetection' IS DISTINCT FROM 'poll'
           AND ds.github_installation_id IS NOT DISTINCT FROM $4::text
           AND ds.github_repository_id IS NOT DISTINCT FROM $5::text
         ORDER BY ds.environment_id, ds.managed_resource_id`,
        [organizationId, push.repo, push.branch, push.githubInstallationId ?? null, push.githubRepositoryId ?? null]);
      const queued: Deployment[] = [];
      let branchTip: Promise<string | null> | undefined;
      for (const source of rows) {
        const resource = await findResource(client, scope, source.resourceId, source.environmentId);
        const environment = await lockDeploymentEnvironment(client, resource);
        const current = await readSource(client, resource);
        if (!current || current.config.pushDetection === 'poll' || current.config.repo !== push.repo || current.config.branch !== push.branch ||
          current.config.githubInstallationId !== push.githubInstallationId || current.config.githubRepositoryId !== push.githubRepositoryId) continue;
        const protectedName = await protectionName(client, environment, resource);
        const mode = current.config.webhookMode ?? 'automatic';
        let outcome: GitWebhookDelivery['outcome'];
        let deploymentId: string | undefined;
        const { rows: [previous] } = await client.query<{ deploymentId: string | null }>(`SELECT id AS "deploymentId" FROM deployments
          WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND webhook_delivery = $4
          UNION ALL SELECT NULL FROM audit_log WHERE organization_id = $1 AND environment_id = $2
            AND action = 'git_webhook_superseded' AND details->>'managedResourceId' = $3::uuid::text AND details->>'delivery' = $4
          LIMIT 1`, [organizationId, environment.id, resource.id, delivery]);
        if (previous) {
          if (!previous.deploymentId) continue;
          outcome = 'duplicate';
          deploymentId = previous.deploymentId;
        } else if (protectedName && !current.authorized) {
          outcome = 'authorization_required';
        } else if (mode === 'automatic' && (current.config.automaticDeploy === false || (protectedName && !current.config.automaticDeploy))) {
          outcome = 'manual_only';
        } else if (!resource.provisioned) {
          outcome = 'blocked';
        } else if ((durable || push.githubInstallationId) &&
            await (branchTip ??= resolveWebhookBranchTip(gitPort, current.config)) !== sha) {
          outcome = await branchTip === null ? 'authorization_required' : 'superseded';
          if (outcome === 'superseded') {
            await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
              actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'git_webhook_superseded', 'superseded', $6)`,
            [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, push.actor,
              { managedResourceId: resource.id, delivery, repo: push.repo, branch: push.branch, commitSha: sha, receivedAt: received }]);
          }
        } else {
          try {
            // A push can reach the receiver after polling has already queued that commit.
            const polled = push.githubInstallationId && await client.query<{ id: string }>(`UPDATE deployments
              SET webhook_delivery = $4 WHERE id = (SELECT id FROM deployments
                WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3
                ORDER BY created_at DESC, id DESC LIMIT 1)
                AND branch_poll_id IS NOT NULL AND webhook_delivery IS NULL AND commit_sha = $5
                AND (source_config - 'pushDetection') = ($6::jsonb - 'pushDetection') RETURNING id`,
            [organizationId, environment.id, resource.id, delivery, sha, current.config]);
            if (polled && polled.rows[0]) {
              outcome = 'duplicate';
              deploymentId = polled.rows[0].id;
            } else {
              const deployment = await enqueue(client, environment, resource.id, current.config, sha, push.actor, delivery,
                rolloutModeFor(resource.type, Boolean(protectedName), mode), Boolean(protectedName), null,
                { kind: 'github_push', ...(push.sender ? { login: push.sender } : {}), repository: push.repo, branch: push.branch });
              outcome = deployment ? 'queued' : 'blocked';
              if (deployment) {
                queued.push(deployment);
                deploymentId = deployment.id;
              }
            }
          } catch (error) {
            if (!(error instanceof DeploymentConflict)) throw error;
            outcome = 'blocked';
            if (!environment.disconnected) blocked = true;
          }
        }
        await client.query(`UPDATE deployment_sources SET last_webhook_delivery = $4::jsonb || jsonb_build_object('receivedAt',
          CASE WHEN last_webhook_delivery->>'id' = $5 THEN (last_webhook_delivery->>'receivedAt')::timestamptz
            ELSE $6::timestamptz END)
          WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3
            AND (last_webhook_delivery IS NULL OR (last_webhook_delivery->>'id' = $5 AND last_webhook_delivery->>'outcome' <> 'queued')
              OR (last_webhook_delivery->>'id' <> $5 AND $4::jsonb->>'outcome' <> 'duplicate'
                AND (last_webhook_delivery->>'receivedAt')::timestamptz <= $6::timestamptz))`,
        [organizationId, environment.id, resource.id, { id: delivery, commitSha: sha, outcome, deploymentId }, delivery, received]);
      }
      return queued;
    }));
    if (durable && blocked) throw new DeploymentConflict('A verified Git push is waiting for a conflicting operation to finish.');
    return deployments;
  }

  async function recoverRollout(
    managedResourceId: string, deploymentId: unknown, resolution: unknown, confirmationText: unknown, environmentId: string,
  ) {
    if (typeof deploymentId !== 'string' || (resolution !== 'recheck' && resolution !== 'mark_failed')) {
      throw new InvalidDeploymentConfig('Choose a rollout recovery action.');
    }
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    return withClient(pool, client => transaction(client, async () => {
      if (resource.type === 'job') {
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [resourceLockKey(organizationId, resource.id)],
        );
        if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is checking the Job rollout. Try again once it settles.');
      }
      const environment = await lockDeploymentEnvironment(client, resource, false);
      const deployment = await findDeployment(client, scope, deploymentId);
      if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id) {
        throw new DeploymentNotFound('Deployment not found.');
      }
      const recoverable = resource.type === 'job' ? deployment.jobCheckpoint?.submitted
        : deployment.checkpoint && (deployment.checkpoint.submitted || deployment.errorMessage);
      if (!recoverable || deployment.status !== 'rolling_out' || deployment.completedAt) {
        throw new DeploymentConflict('This deployment has no rollout awaiting recovery.');
      }
      const protectedName = await protectionName(client, environment, resource);
      if (resolution === 'mark_failed') {
        if (confirmationText !== (protectedName ?? resource.name)) {
          throw new InvalidDeploymentConfig('Enter the exact confirmation name after verifying the rollout in Cloud Run.');
        }
        const { rows: [failed] } = await client.query<Deployment>(
          `UPDATE deployments SET status = 'failed', completed_at = clock_timestamp()
           WHERE organization_id = $1 AND id = $2 RETURNING ${columns}`, [organizationId, deployment.id],
        );
        if (resource.type === 'service' && deployment.checkpoint?.phase === 'promote') {
          await client.query(
            `UPDATE deployments SET active = false WHERE organization_id = $1 AND managed_resource_id = $2 AND active`,
            [organizationId, resource.id],
          );
          await client.query(
            `INSERT INTO service_traffic_controls
               (organization_id, project_id, region, native_name, auto_promote_paused, promotion_generation, paused_reason, paused_at)
             VALUES ($1, $2, $3, $4, true, 1, 'rollout_recovery', clock_timestamp())
             ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE SET
               auto_promote_paused = true, promotion_generation = service_traffic_controls.promotion_generation + 1,
               paused_reason = EXCLUDED.paused_reason, paused_at = EXCLUDED.paused_at, updated_at = clock_timestamp()`,
            [organizationId, environment.projectId, environment.region, resource.name],
          );
        }
        await appendAudit(client, environment, { ...failed, actor: defaultActor }, 'deployment_rollout_abandoned');
        return failed;
      }
      const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
      await boss.send(DEPLOYMENT_QUEUE, payload, {
        retryLimit: 8, retryDelay: 15, retryBackoff: true,
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
      await appendAudit(client, environment, { ...deployment, actor: defaultActor }, 'deployment_rollout_recheck_requested');
      return publicDeployment(deployment);
    }));
  }

  async function recoverBuild(managedResourceId: string, deploymentId: unknown, resolution: unknown,
    confirmationText: unknown, buildId: unknown, environmentId: string) {
    if (typeof deploymentId !== 'string' || !['resume', 'attach', 'mark_failed'].includes(String(resolution))) {
      throw new InvalidDeploymentConfig('Choose a Cloud Build recovery action.');
    }
    if (resolution === 'attach' && (typeof buildId !== 'string' || !isUuid(buildId))) {
      throw new InvalidDeploymentConfig('Enter the Cloud Build ID shown in Google Cloud.');
    }
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    return withClient(pool, client => transaction(client, async () => {
      const key = resourceLockKey(organizationId, resource.id);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
      );
      if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is checking Cloud Build. Try again once it settles.');
      const environment = await lockDeploymentEnvironment(client, resource, false);
      const protectedName = await protectionName(client, environment, resource);
      const deployment = await findDeployment(client, scope, deploymentId);
      if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id) {
        throw new DeploymentNotFound('Deployment not found.');
      }
      if (deployment.status !== 'building' || !deployment.buildSubmitted) {
        throw new DeploymentConflict('This deployment has no Cloud Build submission awaiting recovery.');
      }
      if (resolution === 'resume' && !deployment.buildId) {
        throw new DeploymentConflict('Attach the Cloud Build ID before resuming.');
      }
      if (resolution === 'mark_failed') {
        if (confirmationText !== (protectedName ?? resource.name)) {
          throw new InvalidDeploymentConfig('Enter the exact confirmation name after verifying the build in Google Cloud.');
        }
        const { rows: [failed] } = await client.query<Deployment>(
          `UPDATE deployments SET status = 'failed', completed_at = clock_timestamp(),
            error_message = COALESCE(error_message, 'Cloud Build recovery closed by an operator.')
           WHERE organization_id = $1 AND id = $2 RETURNING ${summaryColumns}`, [organizationId, deployment.id],
        );
        await appendAudit(client, environment, { ...failed, actor: defaultActor }, 'deployment_build_abandoned');
        return failed;
      }
      if (resolution === 'attach') {
        await client.query('UPDATE deployments SET build_id = $3 WHERE organization_id = $1 AND id = $2',
          [organizationId, deployment.id, buildId]);
      }
      const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
      const jobId = await boss.send(DEPLOYMENT_QUEUE, payload, {
        retryLimit: 8, retryDelay: 15, retryBackoff: true,
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
      if (!jobId) throw new DeploymentConflict('The Cloud Build recovery could not be queued.');
      await appendAudit(client, environment, { ...deployment, actor: defaultActor }, 'deployment_build_recovery_requested',
        { resolution, buildId: resolution === 'attach' ? buildId : deployment.buildId });
      return publicDeployment(await findDeployment(client, scope, deployment.id));
    }));
  }

  async function recoverMigration(managedResourceId: string, deploymentId: unknown, input: {
    resolution: unknown; confirmationText: unknown; operationName: unknown; evidence: unknown;
  }, environmentId: string, recoveryPort?: Pick<DeploymentExecutionPort, 'verifyMigrationOperation' | 'readMigrationOperation'>) {
    if (typeof deploymentId !== 'string' || !['recheck', 'attach', 'mark_failed'].includes(String(input.resolution))) {
      throw new InvalidDeploymentConfig('Choose a migration recovery action.');
    }
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    return withClient(pool, client => transaction(client, async () => {
      const key = resourceLockKey(organizationId, resource.id);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
      );
      if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is checking the migration. Try again once it settles.');
      const environment = await lockDeploymentEnvironment(client, resource, false);
      const deployment = await findDeployment(client, scope, deploymentId);
      if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id) {
        throw new DeploymentNotFound('Deployment not found.');
      }
      const migrationId = deployment.source.preDeployMigrationJobId;
      if (deployment.status !== 'migrating' || !deployment.migrationSubmittedAt || !migrationId) {
        throw new DeploymentConflict('This deployment has no migration submission awaiting recovery.');
      }
      const job = await findMigrationJob(client, scope, environment.id, migrationId);
      const protectedName = await protectionName(client, environment, resource);
      if (input.resolution === 'mark_failed') {
        if (input.confirmationText !== (protectedName ?? job.name) || typeof input.evidence !== 'string' ||
            input.evidence.trim().length < 8 || input.evidence.length > 512) {
          throw new InvalidDeploymentConfig('Enter the exact confirmation name and describe the provider evidence for ending migration recovery.');
        }
        const providerState = deployment.migrationOperationName
          ? await recoveryPort?.readMigrationOperation?.(executionFor(deployment, environment, resource), deployment.migrationOperationName)
            .catch(() => 'unavailable' as const)
          : 'unavailable';
        if (providerState === 'running') throw new DeploymentConflict('Cloud Run reports that this migration is still running.');
        if (providerState === 'terminal') throw new DeploymentConflict('Cloud Run has a verified terminal response. Recheck the migration to record its outcome.');
        const { rows: [failed] } = await client.query<Deployment>(
          `UPDATE deployments SET status = 'failed', completed_at = clock_timestamp(),
            error_message = 'Migration recovery closed after an operator reviewed provider evidence.'
           WHERE organization_id = $1 AND id = $2 RETURNING ${summaryColumns}`, [organizationId, deployment.id],
        );
        await appendAudit(client, environment, { ...failed, actor: defaultActor }, 'deployment_migration_abandoned', {
          migrationJobId: job.id, migrationJobName: job.name, operationName: deployment.migrationOperationName,
          providerState: providerState ?? 'unavailable', evidence: input.evidence.trim(),
        });
        return failed;
      }
      assertConnected(environment);
      if (input.resolution === 'attach') {
        if (deployment.migrationOperationName) throw new DeploymentConflict('A migration operation is already recorded. Recheck it.');
        if (!deployment.migrationCorrelationId || !recoveryPort?.verifyMigrationOperation) {
          throw new DeploymentConflict('This migration has no verifiable deployment marker. You can end recovery after reviewing what Google Cloud shows.');
        }
        if (input.confirmationText !== (protectedName ?? job.name) || typeof input.operationName !== 'string' ||
            !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/operations\/[a-zA-Z0-9_-]{1,200}$/.test(input.operationName)) {
          throw new InvalidDeploymentConfig('Enter the full Cloud Run operation name and the exact confirmation name.');
        }
        let verified: boolean;
        try {
          verified = await recoveryPort.verifyMigrationOperation(executionFor(deployment, environment, resource),
            job.name, input.operationName, deployment.migrationCorrelationId, deployment.migrationSubmittedAt);
        } catch {
          throw new DeploymentConflict('Could not verify the Cloud Run operation and execution. Check the name and access in Google Cloud.');
        }
        if (!verified) throw new DeploymentConflict('The Cloud Run operation is not correlated to this deployment and migration Job.');
        await client.query('UPDATE deployments SET migration_operation_name = $3 WHERE organization_id = $1 AND id = $2',
          [organizationId, deployment.id, input.operationName]);
      } else if (!deployment.migrationOperationName) {
        throw new DeploymentConflict('Attach the migration operation before rechecking.');
      }
      const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
      const jobId = await boss.send(DEPLOYMENT_QUEUE, payload, {
        retryLimit: 8, retryDelay: 15, retryBackoff: true,
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
      if (!jobId) throw new DeploymentConflict('The migration recovery could not be queued.');
      await appendAudit(client, environment, { ...deployment, actor: defaultActor }, 'deployment_migration_recheck_requested', {
        resolution: input.resolution, migrationJobId: job.id,
        operationName: input.resolution === 'attach' ? input.operationName : deployment.migrationOperationName,
      });
      return publicDeployment(await findDeployment(client, scope, deployment.id));
    }));
  }

  async function readCandidateHealthContext(client: PoolClient, resourceId: string, deploymentId: unknown, environmentId: string) {
    if (typeof deploymentId !== 'string') throw new DeploymentNotFound('Deployment not found.');
    const resource = await findResource(client, scope, resourceId, environmentId);
    const environment = await findEnvironment(client, scope, environmentId, true);
    const deployment = await findDeployment(client, scope, deploymentId);
    if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id ||
        deployment.status !== 'succeeded' ||
        !(deployment.rolloutOutcome === 'staged' || (!deployment.rolloutOutcome && deployment.mode === 'candidate')) || !deployment.revisionName ||
        resource.type !== 'service' || !resource.provisioned) {
      throw new DeploymentConflict('Choose a successfully staged Managed Service candidate.');
    }
    assertConnected(environment);
    const protectedName = await protectionName(client, environment, resource);
    const target: CandidateHealthTarget = {
      deploymentId, resourceId: resource.id, projectId: environment.projectId, region: environment.region,
      serviceName: resource.name, revision: deployment.revisionName, tag: candidateHealthTag(deployment.id),
    };
    return { target, environment, protectedName };
  }

  async function readCandidateHealthSnapshot(resourceId: string, deploymentId: unknown, environmentId: string) {
    return withClient(pool, client => transaction(client, () =>
      readCandidateHealthContext(client, resourceId, deploymentId, environmentId)));
  }

  async function candidateHealthTarget(resourceId: string, deploymentId: unknown, environmentId: string) {
    return (await readCandidateHealthSnapshot(resourceId, deploymentId, environmentId)).target;
  }

  async function checkCandidateHealth(
    resourceId: string, deploymentId: unknown, environmentId: string, probe: (target: CandidateHealthTarget) => Promise<CandidateHealthResult>,
  ) {
    const before = await readCandidateHealthSnapshot(resourceId, deploymentId, environmentId);
    // The Cloud Run adapter binds the request to a verified tag and checks the Service etag again before returning.
    const result = await probe(before.target);
    if (result.deploymentId !== before.target.deploymentId || result.revision !== before.target.revision) {
      throw new DeploymentConflict('The health result could not be bound to the staged revision.');
    }
    return withClient(pool, client => transaction(client, async () => {
      const after = await readCandidateHealthContext(client, resourceId, deploymentId, environmentId);
      if (!isDeepStrictEqual(before, after)) {
        throw new DeploymentConflict('The candidate target or protection changed during the health check.');
      }
      const { target, environment } = after;
      await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
        actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'deployment_candidate_health_checked', $6, $7)`,
      [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, defaultActor, result.status,
        { ...result, tag: target.tag, managedResourceId: target.resourceId }]);
      return result;
    }));
  }

  return {
    candidateHealthTarget, checkCandidateHealth, configureGitSource, triggerDeployment, handleGitWebhook, applyBranchPoll, stageImage,
    recoverRollout, recoverServiceRollout: recoverRollout, recoverBuild, recoverMigration,
    async getRollbackTarget(id: string) {
      const target = await findDeployment(pool, scope, id);
      const resource = await findResource(pool, scope, target.managedResourceId, target.environmentId);
      if (resource.type !== 'service') {
        throw new DeploymentConflict('Rollback is only supported for Cloud Run Services.');
      }
      if (!resource.provisioned || target.status !== 'succeeded' || (!target.revisionName && !target.baselineTraffic?.length)) {
        throw new DeploymentConflict('Choose a successful Deployment with a provisioned Service revision.');
      }
      return { managedResourceId: resource.id, revisionName: target.revisionName, baselineTraffic: target.baselineTraffic };
    },
    // Reads write nothing: a rollback whose web process stopped is recorded as failed by the
    // worker's sweep (`reconcileOrphanedRollbacksEverywhere`) and by the next write to its environment.
    async getDeployment(id: string) {
      return publicDeployment(await findDeployment(pool, scope, id, true));
    },
    async listProtectionNames(environmentId: string, managedResourceId?: string) {
      const environment = await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<{ id: string; name: string }>(`
        SELECT mr.id, COALESCE($6::text, protected_alias.name) AS name
        FROM managed_resources mr
        LEFT JOIN LATERAL (
          SELECT e.name FROM managed_resources other
          JOIN environments e ON (e.organization_id, e.id) = (other.organization_id, other.environment_id)
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
          WHERE other.organization_id = mr.organization_id AND ct.project_id = $4 AND ct.default_region = $5
            AND other.resource_type = 'service' AND other.name = mr.name AND e.protection_tier = 'protected'
          ORDER BY e.id LIMIT 1
        ) protected_alias ON mr.resource_type = 'service' AND $6::text IS NULL
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type IN ('service', 'job')
          AND ($3::uuid IS NULL OR mr.id = $3) AND COALESCE($6::text, protected_alias.name) IS NOT NULL`,
        [organizationId, environmentId, managedResourceId ?? null, environment.projectId, environment.region,
          environment.protectionTier === 'protected' ? environment.name : null]);
      return Object.fromEntries(rows.map(({ id, name }) => [id, name]));
    },
    async listSources(environmentId: string, managedResourceId?: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<GitDeploymentSourceSummary & { managedResourceId: string }>(`
        SELECT ds.managed_resource_id AS "managedResourceId", ds.config, job.name AS "migrationJobName",
          ds.last_webhook_delivery - 'id' AS "lastWebhookDelivery",
          CASE WHEN ds.last_branch_poll IS NOT NULL THEN
            jsonb_build_object('attemptedAt', ds.last_branch_poll->>'checkedAt', 'status', 'succeeded',
              'errorCode', NULL, 'errorMessage', NULL) || ds.last_branch_poll ||
            jsonb_build_object('retryAt', GREATEST(ds.branch_poll_after, i.branch_poll_after))
          END AS "lastBranchPoll",
          COALESCE(ds.config = ds.protected_authorization, false) AS authorized,
          CASE WHEN ds.github_installation_id IS NULL THEN NULL
            WHEN ${githubConnectionExistsSql('ds.organization_id', 'ds.github_installation_id', '$4::text')} THEN 'yours'
            ELSE 'other' END AS "githubConnection"
        FROM deployment_sources ds
        LEFT JOIN github_app_installations i ON (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)
        LEFT JOIN managed_resources job ON (job.organization_id, job.environment_id) = (ds.organization_id, ds.environment_id)
          AND job.id::text = ds.config->>'preDeployMigrationJobId' AND job.resource_type = 'job'
        WHERE ds.organization_id = $1 AND ds.environment_id = $2 AND ($3::uuid IS NULL OR ds.managed_resource_id = $3)`,
        [organizationId, environmentId, managedResourceId ?? null, connectionAccount]);
      return rows;
    },
    async listMigrationJobs(environmentId: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<{ id: string; name: string }>(`SELECT id, name FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'job' AND applied_spec IS NOT NULL
        ORDER BY name, id`, [organizationId, environmentId]);
      return rows;
    },
    async listDeployments(environmentId: string, managedResourceId?: string, beforeId?: string) {
      await findEnvironment(pool, scope, environmentId);
      if (managedResourceId !== undefined) await findResource(pool, scope, managedResourceId, environmentId);
      if (beforeId !== undefined && !isUuid(beforeId)) throw new InvalidDeploymentConfig('Choose a valid Deployment history cursor.');
      const { rows } = await pool.query<Deployment>(`SELECT ${summaryColumns} FROM deployments WHERE organization_id = $1
        AND environment_id = $2 AND ($3::uuid IS NULL OR managed_resource_id = $3)
        AND ($4::uuid IS NULL OR (created_at, id) < (
          SELECT created_at, id FROM deployments WHERE organization_id = $1 AND environment_id = $2 AND id = $4
        ))
        ORDER BY created_at DESC, id DESC LIMIT 100`, [organizationId, environmentId, managedResourceId ?? null, beforeId ?? null]);
      return rows;
    },
  };
}

function executionFor(deployment: DeploymentRow, environment: EnvironmentTarget,
  resource: Awaited<ReturnType<typeof findResource>>): DeploymentExecution {
  return {
    deploymentId: deployment.id, organizationId: deployment.organizationId, environmentId: environment.id,
    projectId: environment.projectId, region: environment.region, managedResourceId: resource.id,
    resourceName: resource.name, resourceType: resource.type, source: deployment.source, commitSha: deployment.commitSha,
  };
}

async function setActive(client: PoolClient, deployment: Deployment) {
  await client.query(`UPDATE deployments SET active = false WHERE organization_id = $1 AND environment_id = $2
    AND managed_resource_id = $3 AND active`, [deployment.organizationId, deployment.environmentId, deployment.managedResourceId]);
  await client.query('UPDATE deployments SET active = true WHERE organization_id = $1 AND id = $2',
    [deployment.organizationId, deployment.id]);
}

export async function dispatchGitHubAppWebhook(pool: Pool, boss: PgBoss, headers: Headers, rawBody: Uint8Array,
  gitPort: GitProviderPort, receivedAt?: string) {
  const push = await gitPort.verifyPush(headers, rawBody);
  if (!push?.githubInstallationId || !push.githubRepositoryId) return [];
  const { rows: [owner] } = await pool.query<{ organizationId: string }>(
    'SELECT organization_id AS "organizationId" FROM github_app_installations WHERE id = $1', [push.githubInstallationId],
  );
  if (!owner) return [];
  const store = deployments(pool, boss, { actor: 'github-webhook', organizationId: owner.organizationId });
  return store.handleGitWebhook(headers, rawBody, gitPort, { durable: true, receivedAt });
}

export async function pollGitHubBranches(pool: Pool, boss: PgBoss, gitPort: GitProviderPort, signal: AbortSignal) {
  const queued: Deployment[] = [];
  // Signed out: GitHub is not asked and no deployment is queued. Due sources are polled after sign-in.
  if (!(await backgroundWorkAllowed(boss))) return { queued };
  // Sources in projects the signed-in account cannot reach are not polled: they stay due.
  const hidden = await backgroundHiddenTargets(boss);
  for (let count = 0; count < 10 && !signal.aborted; count++) {
    // Reserve one source before making a GitHub request. The next due time both rotates the
    // work across sources and lets another worker recover the reservation after a crash.
    const { rows: [claim] } = await pool.query<BranchPollClaim>(`WITH next AS (
      SELECT ds.organization_id, ds.environment_id, ds.managed_resource_id
      FROM deployment_sources ds
      JOIN managed_resources mr ON (mr.organization_id, mr.environment_id, mr.id) =
        (ds.organization_id, ds.environment_id, ds.managed_resource_id)
      JOIN github_app_installations i ON (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)
      JOIN environments e ON (e.organization_id, e.id) = (ds.organization_id, ds.environment_id)
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
      WHERE ds.config->>'pushDetection' = 'poll' AND ds.branch_poll_after <= now()
        AND (i.branch_poll_after IS NULL OR i.branch_poll_after <= now()) AND ct.disconnected_at IS NULL
        AND NOT (ct.id = ANY($1::uuid[]))
        AND mr.resource_type = 'service' AND mr.applied_spec IS NOT NULL
        AND (ds.config->>'automaticDeploy' = 'true' OR ds.config->>'webhookMode' = 'candidate')
      ORDER BY ds.branch_poll_after, ds.organization_id, ds.environment_id, ds.managed_resource_id
      LIMIT 1 FOR UPDATE OF ds SKIP LOCKED
    )
    UPDATE deployment_sources ds SET branch_poll_after = now() + ${branchPollInterval}, branch_poll_claim = gen_random_uuid(),
      last_branch_poll = COALESCE(ds.last_branch_poll, '{}'::jsonb) || jsonb_build_object(
        'attemptedAt', clock_timestamp(), 'status', 'running', 'errorCode', NULL, 'errorMessage', NULL,
        'retryAt', now() + ${branchPollInterval})
    FROM next WHERE (ds.organization_id, ds.environment_id, ds.managed_resource_id) =
      (next.organization_id, next.environment_id, next.managed_resource_id)
    RETURNING ds.organization_id AS "organizationId", ds.environment_id AS "environmentId",
      ds.managed_resource_id AS "resourceId", ds.config, ds.branch_poll_claim AS id`, [hidden]);
    if (!claim || signal.aborted) break;
    try {
      const sha = parseCommitSha(await gitPort.resolveCommit(claim.config.repo, claim.config.branch, claim.config, signal));
      if (signal.aborted) break;
      const store = deployments(pool, boss, { actor: 'github-branch-poller', organizationId: claim.organizationId });
      const deployment = await store.applyBranchPoll(claim, sha);
      if (deployment) queued.push(deployment);
    } catch (error) {
      if (signal.aborted) break;
      await recordBranchPollFailure(pool, claim, error);
    }
  }
  return { queued };
}

async function recordBranchPollFailure(pool: Pool, claim: BranchPollClaim, error: unknown) {
  const upstreamStatus = error instanceof GitHubAppError ? error.status : null;
  const errorCode: NonNullable<GitBranchPoll['errorCode']> = upstreamStatus === 429 ? 'rate_limited'
    : upstreamStatus === 403 ? 'access_denied' : 'poll_failed';
  const messages = {
    rate_limited: 'GitHub rate limited the branch poll.',
    access_denied: 'GitHub denied access to the branch.',
    poll_failed: 'The GitHub branch could not be checked.',
  };
  const keys = [claim.organizationId, claim.environmentId, claim.resourceId, claim.id, claim.config];
  await withClient(pool, client => transaction(client, async () => {
    const condition = 'organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND branch_poll_claim = $4 AND config = $5';
    const current = await client.query(`SELECT 1 FROM deployment_sources WHERE ${condition} FOR UPDATE`, keys);
    if (!current.rowCount) return;
    if (error instanceof GitHubAppError && errorCode === 'rate_limited') {
      await client.query(`UPDATE github_app_installations SET branch_poll_after =
        GREATEST(branch_poll_after, now() + $3::integer * interval '1 millisecond') WHERE organization_id = $1 AND id = $2`,
      [claim.organizationId, claim.config.githubInstallationId, Math.min(error.retryAfterMs ?? 300_000, 86_400_000)]);
    }
    await client.query(`UPDATE deployment_sources SET branch_poll_claim = NULL,
      last_branch_poll = last_branch_poll || jsonb_build_object(
        'status', $6::text, 'errorCode', $7::text, 'errorMessage', $8::text,
        'retryAt', GREATEST(branch_poll_after, (SELECT branch_poll_after FROM github_app_installations
          WHERE organization_id = $1 AND id = $9)))
      WHERE ${condition}`,
    [...keys, errorCode === 'rate_limited' ? 'rate_limited' : 'failed', errorCode, messages[errorCode], claim.config.githubInstallationId]);
  }));
}

async function resolveWebhookBranchTip(gitPort: GitProviderPort, source: DeploymentSourceConfig) {
  try {
    return parseCommitSha(await gitPort.resolveCommit(source.repo, source.branch, source));
  } catch (error) {
    if (source.githubInstallationId && error instanceof GitHubAppError && error.status === 403) return null;
    throw new Error('Could not verify the current GitHub branch tip. The delivery can be retried.', { cause: error });
  }
}

async function hasNewerBranchDeployment(client: PoolClient, deployment: DeploymentRow) {
  if (deployment.source.sourceType !== 'git_cloud_build') return false;
  if (!deployment.webhookDelivery && !deployment.branchPollId) {
    const first = await client.query(`SELECT 1 FROM structural_changes WHERE organization_id = $1 AND resource_id = $2
      AND github_deploy->>'firstDeploymentId' = $3`, [deployment.organizationId, deployment.managedResourceId, deployment.id]);
    if (!first.rowCount) return false;
  }
  const { rows: [newer] } = await client.query(`SELECT 1 FROM deployments
    WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND (webhook_delivery IS NOT NULL OR branch_poll_id IS NOT NULL)
      AND source_config->>'repo' = $4 AND source_config->>'branch' = $5
      AND (created_at, id) > ($6::timestamptz, $7::uuid)
      AND source_config->>'githubInstallationId' IS NOT DISTINCT FROM $8::text
      AND source_config->>'githubRepositoryId' IS NOT DISTINCT FROM $9::text LIMIT 1`,
  [deployment.organizationId, deployment.environmentId, deployment.managedResourceId, deployment.source.repo,
    deployment.source.branch, deployment.createdAt, deployment.id,
    deployment.source.githubInstallationId ?? null, deployment.source.githubRepositoryId ?? null]);
  return Boolean(newer);
}

/**
 * The worker's sweep for rollbacks left "rolling out" by a web process that stopped: records each as
 * failed (`reconcileOrphanedRollbacks`). Projects the signed-in account cannot reach are left alone.
 */
export async function reconcileOrphanedRollbacksEverywhere(pool: Pool, hiddenCloudTargetIds: readonly string[] = []) {
  const { rows } = await pool.query<{ organizationId: string; environmentId: string }>(`SELECT DISTINCT
      d.organization_id AS "organizationId", d.environment_id AS "environmentId"
    FROM deployments d JOIN environments e ON (e.organization_id, e.id) = (d.organization_id, d.environment_id)
    WHERE d.status = 'rolling_out' AND d.image IS NULL AND d.revision_name IS NOT NULL
      AND NOT (e.cloud_target_id = ANY($1::uuid[]))`, [[...hiddenCloudTargetIds]]);
  for (const { organizationId, environmentId } of rows) await reconcileOrphanedRollbacks(pool, organizationId, environmentId);
}

export async function runDeploymentWorker(pool: Pool, boss: PgBoss, deployPort: DeploymentExecutionPort) {
  await ensureDeploymentQueue(boss);
  await boss.createQueue(ROLLBACK_RECONCILIATION_QUEUE);
  await boss.schedule(ROLLBACK_RECONCILIATION_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, ROLLBACK_RECONCILIATION_QUEUE,
    async () => reconcileOrphanedRollbacksEverywhere(pool, await backgroundHiddenTargets(boss)));
  return boss.work<DeploymentJob>(DEPLOYMENT_QUEUE, { pollingIntervalSeconds: 1 }, async ([{ data }]) => {
    await withClient(pool, async client => {
      const { organizationId, deploymentId } = data;
      const queued = await findDeployment(client, organizationId, deploymentId);
      await withResourceLock(client, organizationId, queued.managedResourceId, async () => {
        const deployment = await findDeployment(client, organizationId, deploymentId);
        if (deployment.completedAt) return;
        const keys: [string, string] = [organizationId, deploymentId];
        const environment = await findEnvironment(client, organizationId, deployment.environmentId);
        const complete = async (revisionName: string, promoted: boolean, service = false, reason?: RolloutReason) => transaction(client, async () => {
          const { rows: [completed] } = await client.query<Deployment>(`UPDATE deployments SET status = 'succeeded',
            revision_name = $3, rollout_outcome = $4, rollout_reason = $5, error_message = NULL, completed_at = clock_timestamp()
            WHERE organization_id = $1 AND id = $2 AND completed_at IS NULL RETURNING ${columns}`,
          [...keys, revisionName, service ? (promoted ? 'promoted' : 'staged') : null, reason ?? null]);
          if (!completed) return;
          if (promoted) await setActive(client, completed);
          await appendAudit(client, environment, completed, 'deployment_completed', { promoted, ...(reason ? { reason } : {}) });
        });
        try {
          assertConnected(environment);
          const resource = await findResource(client, organizationId, deployment.managedResourceId, environment.id);
          if (!resource.provisioned) throw new DeploymentConflict('Provision the Managed Resource before deploying.');
          const assertGitAuthorized = async () => {
            if (deployment.source.sourceType !== 'git_cloud_build') return;
            const { githubInstallationId, githubRepositoryId } = deployment.source;
            if (githubInstallationId || githubRepositoryId) {
              // The installation must still be there. Which Google account connected it is not asked:
              // a source that is set up keeps deploying whoever is signed in.
              const installation = await client.query('SELECT 1 FROM github_app_installations WHERE id = $1 AND organization_id = $2',
                [githubInstallationId, organizationId]);
              if (!installation.rowCount || !githubRepositoryId) {
                throw new DeploymentConflict('The GitHub App installation is no longer connected to this organization.');
              }
            }
            const current = await findEnvironment(client, organizationId, deployment.environmentId);
            const protectedName = current.protectionTier === 'protected' ? current.name
              : resource.type === 'service' ? await protectedServiceEnvironment(client, organizationId, current, resource.name) : undefined;
            if (protectedName && !deployment.protectedGitAuthorized) {
              throw new DeploymentConflict('This Environment became protected after the deployment was queued. Deploy again to confirm it.');
            }
          };
          const execution = executionFor(deployment, environment, resource);
          const assertCurrentPollSource = async () => {
            if (!deployment.branchPollId) return;
            const current = await findEnvironment(client, organizationId, deployment.environmentId);
            assertConnected(current);
            const protectedName = current.protectionTier === 'protected' ? current.name
              : await protectedServiceEnvironment(client, organizationId, current, resource.name);
            const { rowCount } = await client.query(`SELECT 1 FROM deployment_sources
              WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND config = $4
                AND (NOT $5::boolean OR protected_authorization = config)`,
            [organizationId, current.id, resource.id, deployment.source, Boolean(protectedName)]);
            if (!rowCount) throw new DeploymentConflict('The GitHub polling configuration or authorization changed after this deployment was queued.');
          };
          const assertNewGitMutation = async () => {
            await assertGitAuthorized();
            await assertCurrentPollSource();
            if (execution.source.sourceType === 'git_cloud_build' && execution.source.githubInstallationId) {
              await deployPort.verifyGitSourceAccess(execution);
            }
          };
          let image = deployment.image;
          const migrationId = deployment.source.preDeployMigrationJobId;
          if (!image) {
            await assertGitAuthorized();
            if (!deployment.buildSubmitted) await assertCurrentPollSource();
            await client.query("UPDATE deployments SET status = 'building' WHERE organization_id = $1 AND id = $2", keys);
            ({ image } = await deployPort.build(execution, deploymentLog(client, keys, 'build_logs'), {
              submitted: Boolean(deployment.buildSubmitted),
              buildId: deployment.buildId ?? null,
              stagedSource: deployment.stagedBuildSource,
              saveIntent: async stagedSource => {
                await assertGitAuthorized();
                await assertCurrentPollSource();
                await client.query('UPDATE deployments SET build_submitted_at = clock_timestamp(), staged_build_source = $3 WHERE organization_id = $1 AND id = $2',
                  [...keys, stagedSource ?? null]);
              },
              saveBuildId: async buildId => {
                await client.query('UPDATE deployments SET build_id = $3, error_message = NULL WHERE organization_id = $1 AND id = $2',
                  [...keys, buildId]);
              },
            }));
            deployment.status = migrationId ? 'migrating' : 'rolling_out';
            await client.query('UPDATE deployments SET status = $3, image = $4, error_message = NULL WHERE organization_id = $1 AND id = $2',
              [...keys, deployment.status, image]);
          }
          if (deployment.status === 'migrating' && migrationId) {
            const log = deploymentLog(client, keys, 'migration_logs');
            if (deployment.migrationSubmittedAt) {
              if (!deployment.migrationOperationName || !deployPort.pollMigration) {
                throw new DeploymentConflict('Pre-deploy migration submission outcome is unknown. Review the Cloud Run Job execution before using migration recovery.');
              }
              await deployPort.pollMigration(execution, deployment.migrationOperationName, log);
            } else {
              await assertEnvironmentAvailableForDeployment(client, organizationId, environment.id, deploymentId);
              const job = await findMigrationJob(client, organizationId, environment.id, migrationId);
              if (!job.provisioned) throw new DeploymentConflict('Provision the migration Job before deploying.');
              const correlationId = randomUUID();
              await transaction(client, async () => {
                await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['deployment-migration/' + organizationId + '/' + environment.id]);
                await assertNoUnresolvedMigration(client, organizationId, environment.id, deploymentId);
                await assertNewGitMutation();
                await client.query(`UPDATE deployments SET migration_submitted_at = clock_timestamp(), migration_correlation_id = $3
                  WHERE organization_id = $1 AND id = $2`, [...keys, correlationId]);
              });
              await deployPort.migrate(execution, job, log, {
                correlationId,
                onOperationStarted: async operationName => {
                  await client.query('UPDATE deployments SET migration_operation_name = $3 WHERE organization_id = $1 AND id = $2',
                    [...keys, operationName]);
                },
              });
            }
            await client.query("UPDATE deployments SET status = 'rolling_out', error_message = NULL WHERE organization_id = $1 AND id = $2", keys);
          }
          await assertEnvironmentAvailableForDeployment(client, organizationId, environment.id, deploymentId);
          if (execution.resourceType === 'service') {
            // The same lock is used by PR2 operations for every managed/external alias.
            await withServiceLock(client, organizationId, environment, resource.name, async () => {
              const current = await findDeployment(client, organizationId, deploymentId);
              if (current.completedAt) return;
              await assertEnvironmentAvailableForDeployment(client, organizationId, environment.id, deploymentId);
              await assertNoSubmittedServiceRollout(client, organizationId, environment, resource.name, deploymentId);
              let promotionReason: RolloutReason | undefined;
              const result = await deployPort.rolloutService(execution, image, deploymentLog(client, keys, 'rollout_logs'), {
                checkpoint: current.checkpoint,
                beforeMutation: assertNewGitMutation,
                save: async checkpoint => {
                  await client.query(`UPDATE deployments SET status = 'rolling_out', service_rollout = $3
                    WHERE organization_id = $1 AND id = $2`, [...keys, checkpoint]);
                },
                allowPromotion: async () => {
                  // Protected Environments do not move traffic as part of a deployment, whatever mode was
                  // stored when it was queued: promotion is the separate, confirmed traffic change, unless
                  // the user accepted the `protected_environment` warning when requesting this deployment.
                  // Protection is read again here, right before each promotion submission.
                  const current = await findEnvironment(client, organizationId, deployment.environmentId);
                  if ((current.protectionTier === 'protected' ||
                      await protectedServiceEnvironment(client, organizationId, current, resource.name)) &&
                      !await acceptedProtectedPromotion(client, organizationId, deployment.id)) {
                    promotionReason = 'protected_environment';
                    return false;
                  }
                  const control = await readPromotionControl(client, organizationId, environment, resource.name);
                  if (deployment.mode !== 'automatic') return false;
                  if (await hasNewerBranchDeployment(client, deployment)) promotionReason = 'git_push_superseded';
                  else if (control.paused) promotionReason = 'promotion_paused';
                  else if (deployment.promotionGeneration !== control.generation) promotionReason = 'promotion_changed';
                  else promotionReason = undefined;
                  return !promotionReason;
                },
              });
              await complete(result.revisionName, result.promoted, true, result.reason ?? promotionReason);
            });
          } else {
            const key = `job-rollout/${environment.projectId}/${environment.region}/${resource.name}`;
            await withRolloutLock(client, key, async () => {
              const current = await findDeployment(client, organizationId, deploymentId);
              if (current.completedAt) return;
              const overlap = await client.query(
                `SELECT 1 FROM deployments d
                 JOIN managed_resources mr ON (mr.organization_id, mr.environment_id, mr.id) =
                   (d.organization_id, d.environment_id, d.managed_resource_id)
                 JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
                 JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
                 WHERE (d.organization_id, d.id) <> ($1, $2)
                   AND ct.project_id = $3 AND ct.default_region = $4 AND mr.name = $5
                   AND mr.resource_type = 'job' AND d.status = 'rolling_out'
                   AND d.job_rollout->>'submitted' = 'true' LIMIT 1`,
                [...keys, environment.projectId, environment.region, resource.name],
              );
              if (overlap.rowCount) throw new DeploymentConflict('A submitted rollout for this Job is awaiting recovery.');
              const { revisionName } = await deployPort.rollout(execution, image, deploymentLog(client, keys, 'rollout_logs'), {
                checkpoint: current.jobCheckpoint,
                beforeMutation: assertNewGitMutation,
                save: async checkpoint => {
                  await client.query(`UPDATE deployments SET status = 'rolling_out', job_rollout = $3
                    WHERE organization_id = $1 AND id = $2`, [...keys, checkpoint]);
                },
              });
              await complete(revisionName, true);
            });
          }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Deployment execution failed.';
          const current = await findDeployment(client, organizationId, deploymentId);
          if (current.completedAt) return;
          if (error instanceof JobRolloutPending || (current.jobCheckpoint?.submitted && !(error instanceof JobRolloutRejected))) {
            await client.query(`UPDATE deployments SET status = 'rolling_out', error_message = $3, completed_at = NULL
              WHERE organization_id = $1 AND id = $2 AND completed_at IS NULL`, [...keys, errorMessage]);
            throw error;
          }
          if (typeof error === 'object' && error && 'severity' in error && 'code' in error) throw error;
          if (error instanceof BuildPending || (current.status === 'building' && current.buildSubmitted && !(error instanceof BuildRejected)) ||
            (current.status === 'migrating' && current.migrationSubmittedAt && !(error instanceof MigrationRejected)) ||
            error instanceof ServiceRolloutPending || (current.checkpoint?.submitted && !(error instanceof ServiceRolloutRejected))) {
            await client.query(`UPDATE deployments SET error_message = $3
              WHERE organization_id = $1 AND id = $2 AND completed_at IS NULL`, [...keys, errorMessage]);
            throw error;
          }
          await transaction(client, async () => {
            const { rows: [failed] } = await client.query<Deployment>(`UPDATE deployments SET status = 'failed',
              error_message = $3, completed_at = clock_timestamp()
              WHERE organization_id = $1 AND id = $2 AND completed_at IS NULL RETURNING ${columns}`,
            [...keys, errorMessage]);
            if (failed) await appendAudit(client, environment, failed, 'deployment_failed', { errorMessage });
          });
          return;
        }
      });
    });
  });
}

