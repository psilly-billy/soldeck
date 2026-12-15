/** Deployment records, and the lookups, locks and checks that deployment requests and the worker share. */
import { activeOwnershipStatuses } from '../ownership-reservations';
import { activeStateMoveSql } from '../state-location';
import { refuseHidden } from '../project-reach';
import { installConflictAs, unconfirmedInstallConflict } from '../install-identity';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS, LONG_JOB_EXPIRE_SECONDS } from '../queue-limits';
import type { ActorContext } from '../../../core/src/actor';
import { startedByDetails, startedByOperator, type StartedBy } from '../../../core/src/started-by';
import { isUuid } from '../../../core/src/applications';
import {
  DeploymentConflict, DeploymentNotFound, InvalidDeploymentConfig, type JobRolloutCheckpoint, type Deployment,
  type DeploymentMode, type DeploymentSource, type ServiceRolloutCheckpoint, type DeploymentExecution,
  type DeploymentSourceConfig, type StagedBuildSource,
} from '../../../core/src/deployments';

export const DEPLOYMENT_QUEUE = 'run-deployment';
export const branchPollInterval = "interval '5 minutes'";

export interface BranchPollClaim {
  organizationId: string;
  environmentId: string;
  resourceId: string;
  config: DeploymentSourceConfig;
  id: string;
}

export interface DeploymentJob {
  organizationId: string;
  deploymentId: string;
}

export interface DeploymentRow extends Deployment {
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

export type Database = Pool | PoolClient;

/** Who started a Deployment, as stored; NULL for rows recorded before Soldeck stored it. */
export const DEPLOYMENT_STARTED_BY_SQL = `CASE WHEN started_by_kind IS NOT NULL
  THEN jsonb_build_object('kind', started_by_kind) || COALESCE(started_by_details, '{}'::jsonb) END`;

const summaryFields = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  managed_resource_id AS "managedResourceId", source_config->>'sourceType' AS "sourceType",
  commit_sha AS "commitSha", rollout_mode AS mode, rollout_outcome AS "rolloutOutcome", rollout_reason AS "rolloutReason", image,
  source_config->>'imageReference' AS "imageReference",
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
export const columns = `${summaryFields}, build_logs AS "buildLogs", migration_logs AS "migrationLogs", rollout_logs AS "rolloutLogs"`;
export const summaryColumns = `${summaryFields}, '' AS "buildLogs", '' AS "migrationLogs", '' AS "rolloutLogs"`;

export async function transaction<T>(client: PoolClient, run: () => Promise<T>) {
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

export async function withClient<T>(pool: Pool, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try { return await run(client); } finally { client.release(); }
}

export const resourceLockKey = (organizationId: string, resourceId: string) => `deployment/${organizationId}/${resourceId}`;

export async function withResourceLock<T>(client: PoolClient, organizationId: string, resourceId: string, run: () => Promise<T>) {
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

export async function findEnvironment(db: Database, scope: FinderScope, environmentId: string, lock = false) {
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

export async function findResource(db: Database, scope: FinderScope, resourceId: string, environmentId?: string) {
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

export async function findMigrationJob(db: Database, scope: FinderScope, environmentId: string, jobId: string) {
  const job = await findResource(db, scope, jobId, environmentId);
  if (job.type !== 'job') throw new InvalidDeploymentConfig('Choose a Managed Job in this Environment.');
  return job;
}

export async function findDeployment(db: Database, scope: FinderScope, deploymentId: string, includeLogs = false) {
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

export function publicDeployment({
  source: _source, checkpoint: _checkpoint, jobCheckpoint: _jobCheckpoint, promotionGeneration: _promotionGeneration, webhookDelivery: _webhookDelivery, branchPollId: _branchPollId,
  protectedGitAuthorized: _authorized, stagedBuildSource: _stagedBuildSource,
  migrationSubmittedAt: _submittedAt, migrationOperationName: _operationName, migrationCorrelationId: _correlationId, ...deployment
}: DeploymentRow): Deployment {
  return deployment;
}

export function assertConnected(environment: EnvironmentTarget) {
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

export const serviceLockKey = (organizationId: string, environment: EnvironmentTarget, name: string) =>
  `service-traffic/${organizationId}/${environment.projectId}/${environment.region}/${name}`;

export async function withServiceLock<T>(
  client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string, run: () => Promise<T>,
) {
  return withRolloutLock(client, serviceLockKey(organizationId, environment, name), run);
}

export async function withRolloutLock<T>(client: PoolClient, key: string, run: () => Promise<T>) {
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  try { return await run(); }
  finally { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]); }
}

export async function readPromotionControl(client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string) {
  const { rows: [control] } = await client.query<{ generation: number; paused: boolean }>(
    `SELECT promotion_generation AS generation, auto_promote_paused AS paused
     FROM service_traffic_controls
     WHERE (organization_id, project_id, region, native_name) = ($1, $2, $3, $4)`,
    [organizationId, environment.projectId, environment.region, name],
  );
  return control ?? { generation: 0, paused: false };
}

export async function assertNoSubmittedServiceRollout(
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

export async function protectedServiceEnvironment(client: PoolClient, organizationId: string, environment: EnvironmentTarget, name: string) {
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

export async function assertNoUnresolvedMigration(db: Database, organizationId: string, environmentId: string,
  ignoreDeploymentId?: string) {
  const { rowCount } = await db.query(`
    SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = $2 AND status = 'migrating'
      AND ($3::uuid IS NULL OR id <> $3) AND migration_submitted_at IS NOT NULL LIMIT 1`,
  [organizationId, environmentId, ignoreDeploymentId ?? null]);
  if (rowCount) throw new DeploymentConflict('A pre-deploy migration Job in this Environment is still running or awaiting recovery.');
}

export async function assertEnvironmentAvailableForDeployment(db: Database, organizationId: string, environmentId: string,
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

export function deploymentLog(client: PoolClient, keys: [string, string], column: 'build_logs' | 'migration_logs' | 'rollout_logs') {
  return async (chunk: string) => {
    await client.query(`UPDATE deployments SET ${column} = ${column} || $3 WHERE organization_id = $1 AND id = $2`,
      [...keys, chunk]);
  };
}

export async function appendAudit(db: PoolClient, environment: EnvironmentTarget, deployment: Deployment, action: string, details: object = {}) {
  await db.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
    actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
  [deployment.organizationId, environment.applicationId, environment.id, environment.cloudTargetId, deployment.actor,
    action, deployment.status, { deploymentId: deployment.id, managedResourceId: deployment.managedResourceId,
      commitSha: deployment.commitSha, image: deployment.image,
      // The tag the user gave, next to the digest it resolved to (only on image deploys by tag).
      ...(deployment.imageReference ? { imageReference: deployment.imageReference } : {}),
      mode: deployment.mode, revisionName: deployment.revisionName, ...details }]);
}

/** The warnings the user accepted when this deployment was requested (migration 051). */
async function deploymentConfirmedOverrides(db: Database, organizationId: string, deploymentId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM deployments WHERE organization_id = $1 AND id = $2`, [organizationId, deploymentId]);
  return row?.confirmedOverrides ?? [];
}

/** True when the user accepted the `protected_environment` warning for this deployment (recorded in its request audit entry). */
export async function acceptedProtectedPromotion(db: Database, organizationId: string, deploymentId: string) {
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

export async function insertDeployment(client: PoolClient, boss: PgBoss, organizationId: string,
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

export function executionFor(deployment: DeploymentRow, environment: EnvironmentTarget,
  resource: Awaited<ReturnType<typeof findResource>>): DeploymentExecution {
  return {
    deploymentId: deployment.id, organizationId: deployment.organizationId, environmentId: environment.id,
    projectId: environment.projectId, region: environment.region, managedResourceId: resource.id,
    resourceName: resource.name, resourceType: resource.type, source: deployment.source, commitSha: deployment.commitSha,
  };
}
