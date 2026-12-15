/** The deployment worker: runs queued deployments, and sweeps rollbacks left behind by a stopped web process. */
import { backgroundHiddenTargets, runBackgroundSweep } from '../background-work';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import {
  BuildPending, BuildRejected, MigrationRejected, DeploymentConflict, ServiceRolloutPending, ServiceRolloutRejected,
  JobRolloutPending, JobRolloutRejected, type Deployment, type RolloutReason, type DeploymentExecutionPort,
} from '../../../core/src/deployments';
import {
  DEPLOYMENT_QUEUE, type DeploymentJob, type DeploymentRow, columns, transaction, withClient, withResourceLock,
  reconcileOrphanedRollbacks, findEnvironment, findResource, findMigrationJob, findDeployment, assertConnected,
  withServiceLock, withRolloutLock, readPromotionControl, assertNoSubmittedServiceRollout,
  protectedServiceEnvironment, assertNoUnresolvedMigration, assertEnvironmentAvailableForDeployment, deploymentLog,
  appendAudit, acceptedProtectedPromotion, ensureDeploymentQueue, executionFor,
} from './deployment-records';

/** Every minute the worker records rollbacks whose web process stopped (`reconcileOrphanedRollbacksEverywhere`). */
const ROLLBACK_RECONCILIATION_QUEUE = 'deployment-rollback-reconciliation';

async function setActive(client: PoolClient, deployment: Deployment) {
  await client.query(`UPDATE deployments SET active = false WHERE organization_id = $1 AND environment_id = $2
    AND managed_resource_id = $3 AND active`, [deployment.organizationId, deployment.environmentId, deployment.managedResourceId]);
  await client.query('UPDATE deployments SET active = true WHERE organization_id = $1 AND id = $2',
    [deployment.organizationId, deployment.id]);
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
  const workerOptions = { pollingIntervalSeconds: 1, includeMetadata: true } as const;
  return boss.work<DeploymentJob, void, typeof workerOptions>(DEPLOYMENT_QUEUE, workerOptions, async ([job]) => {
    const { data } = job;
    // The queue tries a deployment up to `retryLimit + 1` times; on the last try nothing sends it again.
    const lastTry = job.retryCount >= job.retryLimit;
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
          // "Try again later" before anything was sent that a recovery action could pick up (no Service
          // checkpoint, no submitted Job update, Cloud Build or migration): the queue tries again, and the
          // last try ends the deployment as failed, so it never stays open with no way to end it.
          const awaitingRecovery = Boolean(current.checkpoint) || Boolean(current.jobCheckpoint?.submitted) ||
            (current.status === 'building' && Boolean(current.buildSubmitted)) ||
            (current.status === 'migrating' && Boolean(current.migrationSubmittedAt));
          if (!awaitingRecovery && (error instanceof ServiceRolloutPending || error instanceof JobRolloutPending || error instanceof BuildPending)) {
            if (!lastTry) {
              await client.query(`UPDATE deployments SET error_message = $3
                WHERE organization_id = $1 AND id = $2 AND completed_at IS NULL`, [...keys, errorMessage]);
              throw error;
            }
            const finalMessage = `${errorMessage} Soldeck tried ${job.retryLimit + 1} times and stopped. `
              + 'Nothing was sent to Cloud Run. Deploy again once the problem has cleared.';
            await transaction(client, async () => {
              const { rows: [failed] } = await client.query<Deployment>(`UPDATE deployments SET status = 'failed',
                error_message = $3, completed_at = clock_timestamp()
                WHERE organization_id = $1 AND id = $2 AND completed_at IS NULL RETURNING ${columns}`,
              [...keys, finalMessage]);
              if (failed) await appendAudit(client, environment, failed, 'deployment_failed', { errorMessage: finalMessage });
            });
            return;
          }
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
