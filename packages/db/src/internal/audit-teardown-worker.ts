/** The worker that runs cost scans and teardowns. */
import { installInstanceScope } from '../environment-records';
import { installConflictFromDatabaseError, isInstallConflictError } from '../../../core/src/install-identity';
import { randomUUID } from 'node:crypto';
import { getInstallIdentity, recordInstallConflict, unconfirmedInstallConflict } from '../install-identity';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { backgroundHiddenTargets, runBackgroundSweep } from '../background-work';
import { changesWaitForReview } from '../../../core/src/applications';
import { parseStoredDeletionChoice } from '../../../core/src/database-deletion';
import { unavailableReadMessage } from '../../../core/src/database-admin';
import { PREVIEWED_AGAIN_NOTE, PreviewOutdatedError } from '../../../core/src/managed-resources';
import {
  buildTeardownStateObjectsTarget, type CloudAuditExternalResourceInput, type CloudAuditItem,
  type CloudAuditManagedResourceInput, type CloudAuditPort, type CloudAuditReport, type EnvironmentDestroyPort,
  type EnvironmentDestroyResourceInput, TEARDOWN_GOOGLE_BUSY_RETRIES, TEARDOWN_GOOGLE_BUSY_WAIT_MS,
  TEARDOWN_FINISHING_LEAD, TEARDOWN_NETWORK_RETRY_MS, TEARDOWN_NETWORK_WAIT_LIMIT_MS, isTeardownNetworkDelay,
  teardownFinishingReason, teardownNetworkGaveUpReason,
} from '../../../core/src/audit-teardown';
import { queueLostAuditTeardownWork } from './audit-teardown-lost-work';
import {
  CLOUD_TARGET_AUDIT_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE, type CloudAuditJob, type TeardownJob, type TeardownRow,
  auditColumns, teardownColumns, APPLICATION_DELETION_APPROVAL, activeStructuralStatuses, relabelForeignInstallItems,
  transaction, findEnvironment, teardownConfirmedOverrides, assertEnvironmentAvailableForTeardown,
  appendCloudAuditLog, appendTeardownAuditLog, TEARDOWN_TIME_LIMIT_MS, teardownTimeLimitReason,
  ensureAuditTeardownQueues, enqueueTeardown,
} from './audit-teardown-records';
import {
  type PersistedAuditResourceEntry, splitPersistedAuditResources, mergeImageArtifacts, mergeSourceArchiveArtifacts,
  collectEnvironmentDeploymentArtifacts, findOtherEnvironmentImageDigests,
} from './teardown-artifacts';

export interface AuditTeardownWorkerOptions {
  /**
   * Aborted when the worker is stopping (Ctrl+C, the terminal closed). A running teardown stops its
   * OpenTofu command, keeps its status, and carries on when the worker starts again.
   */
  stopping?: AbortSignal;
  /** Tests only: a shorter `TEARDOWN_TIME_LIMIT_MS`. */
  teardownTimeLimitMs?: number;
}

/** The recurring check for teardowns and cost scans whose job ran out of tries (`queueLostAuditTeardownWork`). */
export const AUDIT_TEARDOWN_RECOVERY_QUEUE = 'audit-teardown-recovery';

function errorMessageOf(error: unknown, fallback: string): string {
  // The install-conflict guard trigger's raw error reads "install_conflict": record the refusal sentence instead.
  const refusal = installConflictFromDatabaseError(error);
  if (refusal) return refusal.message;
  return error instanceof Error && error.message ? error.message : fallback;
}

const teardownJobEligible = (parameter: string) => `(
  (${parameter}::uuid IS NULL AND status IN ('planning', 'destroying', 'auditing'))
  OR (${parameter}::uuid IS NOT NULL AND plan_ref = ${parameter} AND status IN ('recovery_required', 'auditing'))
)`;

// A queue retry can arrive before the previous worker's lease expires.
async function retryAfterLease(
  client: PoolClient, boss: PgBoss, queue: typeof CLOUD_TARGET_AUDIT_QUEUE | typeof ENVIRONMENT_TEARDOWN_QUEUE,
  data: CloudAuditJob | TeardownJob,
) {
  const audit = 'auditId' in data;
  const { rows: [lease] } = await client.query<{ expiresAt: Date | null }>(
    `SELECT worker_lease_expires_at AS "expiresAt" FROM ${audit ? 'cloud_audits' : 'environment_teardowns'}
     WHERE organization_id = $1 AND id = $2 AND ${audit ? "status = 'running'" : teardownJobEligible('$3')}`,
    audit ? [data.organizationId, data.auditId] : [data.organizationId, data.teardownId, data.reconcilePlanRef ?? null],
  );
  if (!lease) return;
  const startAfter = new Date(Math.max(Date.now(), lease.expiresAt?.getTime() ?? 0) + 1_000);
  const retry = await boss.send(queue, data, {
    startAfter,
    retryDelay: 300,
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!retry) throw new Error('Worker lease retry could not be queued.');
}

export async function runAuditTeardownWorker(
  pool: Pool,
  boss: PgBoss,
  auditPort: CloudAuditPort,
  destroyPort: EnvironmentDestroyPort,
  options: AuditTeardownWorkerOptions = {},
) {
  await ensureAuditTeardownQueues(boss);
  const { stopping } = options;
  const timeLimitMs = options.teardownTimeLimitMs ?? TEARDOWN_TIME_LIMIT_MS;

  const auditWorkerId = await boss.work<CloudAuditJob>(
    CLOUD_TARGET_AUDIT_QUEUE,
    { pollingIntervalSeconds: 1 },
    async ([job]) => {
      const { organizationId, auditId } = job.data;
      const token = randomUUID();

      const claimStartedAt = performance.now();
      const claimed = await transaction(pool, async client => {
        const { rows: [report] } = await client.query<CloudAuditReport>(
          `UPDATE cloud_audits
           SET status = 'running', worker_lease_token = $3,
               worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
           WHERE organization_id = $1 AND id = $2 AND (status = 'queued' OR
             (status = 'running' AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())))
           RETURNING ${auditColumns}`,
          [organizationId, auditId, token],
        );
        if (!report) {
          await retryAfterLease(client, boss, CLOUD_TARGET_AUDIT_QUEUE, { organizationId, auditId });
          return null;
        }

        const { rows: [target] } = await client.query<{
          id: string;
          projectId: string;
          defaultRegion: string;
          disconnected: boolean;
        }>(
          `SELECT id, project_id AS "projectId", default_region AS "defaultRegion",
                  disconnected_at IS NOT NULL AS disconnected
           FROM cloud_targets
           WHERE organization_id = $1 AND id = $2`,
          [organizationId, report.cloudTargetId],
        );
        if (!target) return null;

        const { rows: managedRows } = await client.query<CloudAuditManagedResourceInput>(
          `SELECT
             mr.id,
             mr.environment_id AS "environmentId",
             mr.resource_type AS "resourceType",
             mr.name,
             mr.status
           FROM managed_resources mr
           JOIN environments e
             ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
           WHERE mr.organization_id = $1 AND e.cloud_target_id = $2
             AND NOT (mr.applied_spec IS NULL AND mr.status IN ('healthy', 'failed'))
           ORDER BY mr.resource_type, mr.name, mr.id`,
          [organizationId, target.id],
        );

        const { rows: externalRows } = await client.query<CloudAuditExternalResourceInput>(
          `SELECT
             id,
             resource_type AS "resourceType",
             native_name AS "nativeName",
             region,
             status
           FROM external_resources
           WHERE organization_id = $1 AND cloud_target_id = $2
           ORDER BY resource_type, native_name, id`,
          [organizationId, target.id],
        );

        return { report, target, managedRows, externalRows };
      });

      if (!claimed) return;
      const { report, target, managedRows, externalRows } = claimed;

      if (target.disconnected) {
        const errorMessage = 'The project is disconnected.';
        await transaction(pool, async client => {
          const updated = await client.query(
            `UPDATE cloud_audits
             SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
               AND worker_lease_expires_at > clock_timestamp()`,
            [organizationId, report.id, errorMessage, token],
          );
          if (!updated.rowCount) throw new Error('Cloud audit worker lease lost.');
          await appendCloudAuditLog(
            client,
            organizationId,
            target.id,
            'audit worker',
            'cloud_audit_completed',
            'failed',
            { auditId: report.id, projectId: target.projectId, errorMessage },
          );
        });
        return;
      }

      const controller = new AbortController();
      const { signal } = controller;
      const leaseLost = () => controller.abort(new Error('Cloud audit worker lease lost.'));
      let leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - claimStartedAt)));
      let renewing = false;
      const heartbeat = setInterval(() => void (async () => {
        if (renewing || signal.aborted) return;
        renewing = true;
        const startedAt = performance.now();
        try {
          const renewed = await pool.query(
            `UPDATE cloud_audits SET worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
               AND worker_lease_expires_at > clock_timestamp() AND status = 'running'`,
            [organizationId, report.id, token],
          );
          if (!renewed.rowCount) {
            leaseLost();
          } else if (!signal.aborted) {
            clearTimeout(leaseDeadline);
            leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - startedAt)));
          }
        } catch (error) {
          controller.abort(error);
        } finally {
          renewing = false;
        }
      })(), 30_000);

      let items: CloudAuditItem[];
      try {
        signal.throwIfAborted();
        try {
          items = await auditPort.auditCloudTarget({
            organizationId,
            cloudTargetId: target.id,
            projectId: target.projectId,
            defaultRegion: target.defaultRegion,
            managedResources: managedRows,
            externalResources: externalRows,
            signal,
          });
          signal.throwIfAborted();
          items = await relabelForeignInstallItems(pool, items, managedRows);
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          const errorMessage = errorMessageOf(error, 'Project cost scan failed.');
          await transaction(pool, async client => {
            const updated = await client.query(
              `UPDATE cloud_audits
               SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
                   worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, report.id, errorMessage, token],
            );
            if (!updated.rowCount) throw new Error('Cloud audit worker lease lost.');
            await appendCloudAuditLog(
              client,
              organizationId,
              target.id,
              'audit worker',
              'cloud_audit_completed',
              'failed',
              { auditId: report.id, projectId: target.projectId, errorMessage },
            );
          });
          return;
        }

        const billableCount = items.filter(item => item.billable).length;
        const orphanCount = items.filter(item => item.driftOrOrphan).length;

        await transaction(pool, async client => {
          const updated = await client.query(
            `UPDATE cloud_audits
             SET status = 'succeeded',
                 items = $3::jsonb,
                 billable_count = $4,
                 orphan_count = $5,
                 error_message = NULL,
                 completed_at = clock_timestamp(),
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $6
               AND worker_lease_expires_at > clock_timestamp()`,
            [organizationId, report.id, JSON.stringify(items), billableCount, orphanCount, token],
          );
          if (!updated.rowCount) throw new Error('Cloud audit worker lease lost.');
          await appendCloudAuditLog(
            client,
            organizationId,
            target.id,
            'audit worker',
            'cloud_audit_completed',
            'succeeded',
            {
              auditId: report.id,
              projectId: target.projectId,
              itemCount: items.length,
              billableCount,
              orphanCount,
            },
          );
        });
      } finally {
        clearTimeout(leaseDeadline);
        clearInterval(heartbeat);
      }
    },
  );

  const teardownWorkerId = await boss.work<TeardownJob>(
    ENVIRONMENT_TEARDOWN_QUEUE,
    { pollingIntervalSeconds: 1 },
    async ([job]) => {
      const { organizationId, teardownId, reconcilePlanRef, releaseLockId, waitedForGoogle = 0, networkWaitUntil } = job.data;
      // What a job this run sends on carries: never the recovery count (a run that got this far moved on).
      const ownJob: TeardownJob = {
        organizationId, teardownId, ...(reconcilePlanRef ? { reconcilePlanRef } : {}), ...(networkWaitUntil ? { networkWaitUntil } : {}),
      };
      // A job picked up while the worker stops is left for the next start (pg-boss tries it again).
      if (stopping?.aborted) throw new Error('Soldeck is stopping. The teardown carries on when it starts again.');
      const token = randomUUID();

      const claimStartedAt = performance.now();
      const loaded = await transaction(pool, async client => {
        const { rows: [teardown] } = await client.query<TeardownRow & {
          auditResources: PersistedAuditResourceEntry[] | null;
        }>(
          `UPDATE environment_teardowns
           SET worker_lease_token = $3, worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
           WHERE organization_id = $1 AND id = $2 AND ${teardownJobEligible('$4')}
             AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())
           RETURNING ${teardownColumns}, audit_resources AS "auditResources"`,
          [organizationId, teardownId, token, reconcilePlanRef ?? null],
        );
        if (!teardown) {
          await retryAfterLease(client, boss, ENVIRONMENT_TEARDOWN_QUEUE, ownJob);
          return null;
        }
        // A try of a teardown that finishes by itself runs only while it still does: the user may have
        // prepared it again or checked it by hand meanwhile, which ends the waiting.
        if (networkWaitUntil && !teardown.recoveryReason?.startsWith(TEARDOWN_FINISHING_LEAD)) {
          await client.query(`UPDATE environment_teardowns SET worker_lease_token = NULL, worker_lease_expires_at = NULL
            WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [organizationId, teardownId, token]);
          return null;
        }

        const environment = await findEnvironment(client, organizationId, teardown.environmentId, 'FOR SHARE OF e, ct');

        let blocked: string | undefined;
        // Worker-side gate, in every phase (auditing deletes state objects): an environment from a
        // copy of another install's database is never torn down here, unless the user accepted the
        // warning for this teardown.
        const confirmedOverrides = await teardownConfirmedOverrides(client, organizationId, teardown.id);
        const conflict = await unconfirmedInstallConflict(client, organizationId, environment.id, confirmedOverrides);
        if (conflict) {
          blocked = conflict.reason;
        } else if (environment.disconnected) {
          blocked = 'The project is disconnected.';
        } else if (teardown.status !== 'auditing') {
          try {
            await assertEnvironmentAvailableForTeardown(client, organizationId, environment.id, teardown.id);
          } catch (error) {
            blocked = errorMessageOf(error, 'Environment is locked by another operation.');
          }
        }
        if (blocked) {
          await client.query(
            `UPDATE environment_teardowns
             SET status = 'recovery_required', error_message = $3, recovery_reason = $3,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4`,
            [organizationId, teardownId, blocked, token],
          );
          await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
            'failed', { teardownId, errorMessage: blocked });
          return null;
        }

        const { rows: managedRows } = teardown.status === 'auditing' && teardown.auditResources
          ? { rows: [] }
          : await client.query<EnvironmentDestroyResourceInput & { deletionChoice?: unknown }>(
            `SELECT id, resource_type AS "resourceType", name, CASE WHEN resource_type = 'database'
             THEN coalesce(applied_spec, spec - 'deletionProtection') ELSE spec END AS spec,
             applied_spec IS NOT NULL AS applied,
             deletion_choice AS "deletionChoice"
           FROM managed_resources
           WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL
             AND NOT (status = 'healthy' AND applied_spec IS NULL)
             ORDER BY resource_type, name, id`,
            [organizationId, environment.id],
          );

        const install = await getInstallIdentity(client);
        const instance = await installInstanceScope(client);
        return { teardown, environment, managedRows, install, instance, confirmedOverrides };
      });

      if (!loaded) return;
      const { teardown: loadedTeardown, environment, managedRows, install, instance, confirmedOverrides } = loaded;

      const persisted = splitPersistedAuditResources(loadedTeardown.auditResources);
      const auditResources = [...new Map([
        ...persisted.destroyedResources,
        ...managedRows.map(({ id, resourceType, name }) => ({ id, resourceType, name })),
      ].map(resource => [resource.id, resource])).values()];
      let imageArtifacts = persisted.imageArtifacts;
      let sourceArchiveArtifacts = persisted.sourceArchiveArtifacts;
      // The teardown stops when its own lease is lost, at its own time limit, or when the worker stops.
      // Not on pg-boss's job signal: pg-boss aborts it when the job's heartbeat looked stale, which a
      // computer that slept for a few minutes causes while this run is alive and still holds its lease.
      const controller = new AbortController();
      const timeLimit = new AbortController();
      const timeLimitTimer = setTimeout(() => timeLimit.abort(new Error(teardownTimeLimitReason(timeLimitMs))), timeLimitMs);
      const signal = AbortSignal.any([controller.signal, timeLimit.signal, ...(stopping ? [stopping] : [])]);
      const leaseLost = () => controller.abort(new Error('Teardown worker lease lost.'));
      let leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - claimStartedAt)));
      let renewing = false;
      const heartbeat = setInterval(() => void (async () => {
        if (renewing || signal.aborted) return;
        renewing = true;
        const startedAt = performance.now();
        try {
          const renewed = await pool.query(
            `UPDATE environment_teardowns SET worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
               AND worker_lease_expires_at > clock_timestamp() AND status IN ('planning', 'destroying', 'auditing', 'recovery_required')`,
            [organizationId, teardownId, token],
          );
          if (!renewed.rowCount) {
            leaseLost();
          } else if (!signal.aborted) {
            clearTimeout(leaseDeadline);
            leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - startedAt)));
          }
        } catch (error) {
          controller.abort(error);
        } finally {
          renewing = false;
        }
      })(), 30_000);
      // A protected Environment, or one that reviews its changes, waits for its own confirmation, unless
      // the user already confirmed it as part of deleting the whole Application: the typed application
      // name after the list of what is deleted (APPLICATION_DELETION_APPROVAL), plus `protected_environment` when Protected.
      const byApplicationDeletion = confirmedOverrides.includes(APPLICATION_DELETION_APPROVAL);
      const autoConfirm = !changesWaitForReview(environment) || confirmedOverrides.includes('protected_environment') ||
        (byApplicationDeletion && environment.protectionTier !== 'protected');
      try {
        signal.throwIfAborted();
        const context = {
          teardownId, organizationId, environmentId: environment.id, environmentName: environment.name,
          protectionTier: environment.protectionTier,
          cloudTargetId: environment.cloudTargetId, projectId: environment.projectId, region: environment.region,
          managedResources: managedRows.map(({ deletionChoice: _choice, ...row }) => row), signal,
          databaseDeletions: managedRows.flatMap(row => {
            const choice = row.resourceType === 'database' ? parseStoredDeletionChoice(row.deletionChoice) : null;
            return choice ? [{ instanceName: row.name, backup: choice.backup,
              ...(choice.turnOffDeletionProtection ? { turnOffDeletionProtection: true as const } : {}) }] : [];
          }),
          installId: install.installId, ownPreviousInstallIds: install.ownPreviousInstallIds, instance, confirmedOverrides,
          // A destroy preview that waits for approval changes nothing in Google Cloud.
          mayCreateRecordsBucket: autoConfirm,
        };
        let status = loadedTeardown.status;
        let { planRef, planDigest, confirmedPlanDigest } = loadedTeardown;
        let destroyOutput = '';
        // Steps before anything is deleted: a step Google was too busy for can simply run again.
        let beforeAnyDeletion = true;
        try {
          // The user confirmed nothing else works on these records and asked to release exactly this lock.
          if (releaseLockId && (status === 'planning' || status === 'recovery_required')) {
            if (!destroyPort.releaseRecordsLock) throw new Error('This worker cannot release the lock on the records.');
            await destroyPort.releaseRecordsLock(context, releaseLockId);
            signal.throwIfAborted();
          }
          if (status === 'planning') {
            const plan = await destroyPort.planEnvironmentDestroy(context);
            signal.throwIfAborted();
            // Made again because the one shown before no longer described Google Cloud: say why at the top.
            if (loadedTeardown.errorMessage) plan.preview = `${PREVIEWED_AGAIN_NOTE} ${loadedTeardown.errorMessage}\n${plan.preview}`;
            await transaction(pool, async client => {
              const updated = await client.query(
                `UPDATE environment_teardowns SET status = CASE WHEN $7 THEN 'destroying' ELSE 'awaiting_confirmation' END,
                   plan_ref = $4, plan_digest = $5, destroy_preview = $6,
                   confirmed_plan_digest = CASE WHEN $7 THEN $5 ELSE NULL END,
                   confirmed_at = CASE WHEN $7 THEN clock_timestamp() ELSE NULL END,
                   confirmation_token = CASE WHEN $7 THEN NULL ELSE gen_random_uuid() END,
                   worker_lease_token = CASE WHEN $7 THEN worker_lease_token ELSE NULL END,
                   worker_lease_expires_at = CASE WHEN $7 THEN worker_lease_expires_at ELSE NULL END,
                   error_message = NULL
                 WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
                   AND worker_lease_expires_at > clock_timestamp()`,
                [organizationId, teardownId, token, plan.planRef, plan.planDigest, plan.preview, autoConfirm],
              );
              if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
              await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_planned',
                autoConfirm ? 'queued' : 'awaiting_confirmation', { teardownId, planDigest: plan.planDigest });
            });
            if (!autoConfirm) return;
            status = 'destroying';
            planRef = plan.planRef;
            planDigest = confirmedPlanDigest = plan.planDigest;
          }
          if (status === 'destroying' || status === 'recovery_required') {
            if (!planRef || !planDigest || confirmedPlanDigest !== planDigest) {
              throw new Error('Teardown confirmation does not match the saved plan.');
            }
            const plan = { planRef, planDigest };
            if (status === 'destroying') {
              await destroyPort.verifyEnvironmentDestroyPlan(context, plan);
              signal.throwIfAborted();
              // From here the saved plan is being applied: running it again is refused, so a step Google was
              // too busy for waits inside the destroy (OpenTofuDestroyRunner), not by running the job again.
              beforeAnyDeletion = false;
              destroyOutput = (await destroyPort.destroyEnvironment(context, plan)).output;
            } else {
              beforeAnyDeletion = false;
              // Waiting for Google to release the network: delete what is left of the same approved plan.
              const result = networkWaitUntil && destroyPort.finishEnvironmentDestroy
                ? await destroyPort.finishEnvironmentDestroy(context, plan)
                : await destroyPort.reconcileEnvironmentDestroy?.(context, plan);
              if (result?.outcome !== 'applied') {
                throw new Error(result?.reason ?? 'This adapter cannot verify destruction. Create a fresh plan.');
              }
            }
          }
        } catch (error) {
          // Stopped (lease lost, time limit, worker stopping): decided once, below.
          if (signal.aborted) throw signal.reason ?? error;
          if (error instanceof PreviewOutdatedError && status === 'destroying') {
            // Nothing was destroyed: make the destroy preview again and wait for approval again.
            await transaction(pool, async client => {
              const updated = await client.query(
                `UPDATE environment_teardowns SET status = 'planning', plan_ref = NULL, plan_digest = NULL,
                   confirmed_plan_digest = NULL, confirmed_at = NULL, confirmation_token = NULL, destroy_preview = NULL,
                   error_message = $3, worker_lease_token = NULL, worker_lease_expires_at = NULL
                 WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                   AND worker_lease_expires_at > clock_timestamp()`,
                [organizationId, teardownId, error.message, token],
              );
              if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
              await enqueueTeardown(client, boss, { organizationId, teardownId });
              await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_preview_outdated',
                'planning', { teardownId, planDigest, reason: error.message });
            });
            return;
          }
          if (beforeAnyDeletion && !releaseLockId && unavailableReadMessage(error) && waitedForGoogle < TEARDOWN_GOOGLE_BUSY_RETRIES) {
            // Google was busy or limiting requests (a per-minute quota) also after the read's own retries,
            // before anything was deleted: the same step runs again a minute later, a few times, before the
            // teardown stops with that message. The status stays as it is, so the step is repeated.
            await transaction(pool, async client => {
              const released = await client.query(
                `UPDATE environment_teardowns SET worker_lease_token = NULL, worker_lease_expires_at = NULL
                 WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
                   AND worker_lease_expires_at > clock_timestamp()`,
                [organizationId, teardownId, token],
              );
              if (!released.rowCount) throw new Error('Teardown worker lease lost.');
              const again = await boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { ...ownJob, waitedForGoogle: waitedForGoogle + 1 }, {
                startAfter: TEARDOWN_GOOGLE_BUSY_WAIT_MS / 1_000, retryDelay: 300,
                db: { executeSql: (sql, values) => client.query(sql, values) },
              });
              if (!again) throw new Error('Environment teardown Operation could not be queued.');
            });
            return;
          }
          let reason = errorMessageOf(error, 'Environment teardown could not continue.');
          // Only Google's hold on the free network is left (or Google was busy while Soldeck waited for it):
          // the same approved teardown tries again by itself, every few minutes, for a bounded time.
          const waitsForNetwork = planRef && status !== 'planning'
            && ((isTeardownNetworkDelay(error) && error.finishable) || (networkWaitUntil && unavailableReadMessage(error)));
          if (waitsForNetwork) {
            const until = new Date(networkWaitUntil ?? Date.now() + TEARDOWN_NETWORK_WAIT_LIMIT_MS);
            if (Date.now() + TEARDOWN_NETWORK_RETRY_MS <= until.getTime()) {
              await transaction(pool, async client => {
                const updated = await client.query(
                  `UPDATE environment_teardowns SET status = 'recovery_required', recovery_reason = $3, error_message = NULL,
                     worker_lease_token = NULL, worker_lease_expires_at = NULL
                   WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                     AND worker_lease_expires_at > clock_timestamp()`,
                  [organizationId, teardownId, teardownFinishingReason(until), token],
                );
                if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
                const again = await boss.send(ENVIRONMENT_TEARDOWN_QUEUE,
                  { organizationId, teardownId, reconcilePlanRef: planRef!, networkWaitUntil: until.toISOString() }, {
                    startAfter: TEARDOWN_NETWORK_RETRY_MS / 1_000, retryDelay: 300,
                    db: { executeSql: (sql, values) => client.query(sql, values) },
                  });
                if (!again) throw new Error('Environment teardown Operation could not be queued.');
                if (!networkWaitUntil) {
                  await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_finishing', 'finishing_teardown',
                    { teardownId, phase: status, until: until.toISOString(), errorMessage: reason });
                }
              });
              console.log(`Teardown of environment ${environment.name}: ${networkWaitUntil
                ? 'Google Cloud still holds its private network.'
                : 'everything that costs money is deleted; waiting for Google Cloud to let go of its private network.'} `
                + `Trying again in ${TEARDOWN_NETWORK_RETRY_MS / 60_000} minutes, until about ${until.toISOString().slice(11, 16)} UTC.`);
              return;
            }
            reason = teardownNetworkGaveUpReason();
          }
          await transaction(pool, async client => {
            if (isInstallConflictError(error) && error.conflict.kind === 'state_marker') {
              await recordInstallConflict(client, {
                organizationId, environmentId: environment.id, kind: 'state_marker',
                otherInstallId: error.conflict.otherInstallId, evidence: { source: 'teardown_worker', teardownId },
                seenRunningAt: error.conflict.seenRunningAt ?? null,
              });
            }
            const updated = await client.query(
              `UPDATE environment_teardowns SET status = 'recovery_required', error_message = $3, recovery_reason = $3,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, teardownId, reason, token],
            );
            if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
            await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
              'failed', { teardownId, phase: status, errorMessage: reason });
          });
          return;
        }

        if (status === 'destroying' || status === 'recovery_required') {
          await transaction(pool, async client => {
            signal.throwIfAborted();
            // Snapshot exact deployment artifacts before DELETE FROM managed_resources cascades deployments.
            const collected = await collectEnvironmentDeploymentArtifacts(client, organizationId, environment);
            imageArtifacts = mergeImageArtifacts(imageArtifacts, collected.imageArtifacts);
            sourceArchiveArtifacts = mergeSourceArchiveArtifacts(sourceArchiveArtifacts, collected.sourceArchiveArtifacts);
            const persistedAuditResources: PersistedAuditResourceEntry[] = [
              ...auditResources,
              ...imageArtifacts.map(item => ({ kind: 'teardown_image_artifact' as const, ...item })),
              ...sourceArchiveArtifacts.map(item => ({ kind: 'teardown_source_archive_artifact' as const, ...item })),
            ];
            const updated = await client.query(
              `UPDATE environment_teardowns
               SET status = 'auditing', audit_resources = $3::jsonb, recovery_reason = NULL, error_message = NULL
               WHERE organization_id = $1 AND id = $2 AND status IN ('destroying', 'recovery_required')
                 AND worker_lease_token = $4 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, teardownId, JSON.stringify(persistedAuditResources), token],
            );
            if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
            await client.query(
              `DELETE FROM structural_changes
               WHERE organization_id = $1 AND environment_id = $2
                 AND status NOT IN ${activeStructuralStatuses}`,
              [organizationId, environment.id],
            );
            await client.query(
              `DELETE FROM managed_resources
               WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL`,
              [organizationId, environment.id],
            );
          });
        }

        // Phase 2: auditing — clean up Environment deployment and tfstate artifacts, then run the post-teardown cost scan.
        let postAuditItems: CloudAuditItem[];
        try {
          const referencedImageDigests = imageArtifacts.length > 0
            ? await findOtherEnvironmentImageDigests(
                pool,
                organizationId,
                environment.id,
                imageArtifacts.map(item => item.projectId),
              )
            : [];
          const { rowCount: remainingManagedCount } = await pool.query(
            `SELECT 1 FROM managed_resources
             WHERE organization_id = $1 AND environment_id = $2
               AND (adoption IS NULL OR released_at IS NULL)
             LIMIT 1`,
            [organizationId, environment.id],
          );
          const stateObjects = remainingManagedCount === 0
            ? buildTeardownStateObjectsTarget({
                organizationId,
                environmentId: environment.id,
                projectId: environment.projectId,
              })
            : undefined;
          signal.throwIfAborted();
          const cleanupResult = await auditPort.cleanupEnvironmentArtifacts({
            organizationId,
            environmentId: environment.id,
            environmentName: environment.name,
            cloudTargetId: environment.cloudTargetId,
            projectId: environment.projectId,
            region: environment.region,
            images: imageArtifacts,
            sourceArchives: sourceArchiveArtifacts,
            referencedImageDigests,
            ...(stateObjects ? { stateObjects } : {}),
            signal,
          });
          signal.throwIfAborted();
          const scannedAuditItems = await auditPort.auditEnvironmentPostTeardown({
            organizationId,
            environmentId: environment.id,
            environmentName: environment.name,
            cloudTargetId: environment.cloudTargetId,
            projectId: environment.projectId,
            region: environment.region,
            destroyedResources: auditResources,
            signal,
          });
          signal.throwIfAborted();
          postAuditItems = [...scannedAuditItems, ...cleanupResult.leftoverItems];
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          const errorMessage = errorMessageOf(error, 'Post-teardown audit failed.');
          await transaction(pool, async client => {
            signal.throwIfAborted();
            const updated = await client.query(
              `UPDATE environment_teardowns
               SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
                   worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, teardownId, errorMessage, token],
            );
            if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
            await appendTeardownAuditLog(
              client,
              environment,
              'teardown worker',
              'environment_teardown_failed',
              'failed',
              { teardownId, phase: 'auditing', destroyOutput, errorMessage },
            );
          });
          return;
        }

        const remainingBillableCount = postAuditItems.filter(item => item.billable).length;
        const succeeded = remainingBillableCount === 0;
        const errorMessage = succeeded
          ? null
          : `Post-teardown audit detected ${remainingBillableCount} remaining billable resource(s) in Environment "${environment.name}".`;

        await transaction(pool, async client => {
          signal.throwIfAborted();
          const updated = await client.query(
            `UPDATE environment_teardowns
             SET status = $3,
                 post_audit_items = $4::jsonb,
                 remaining_billable_count = $5,
                 error_message = $6,
                 completed_at = clock_timestamp(),
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND status = 'auditing'
               AND worker_lease_token = $7 AND worker_lease_expires_at > clock_timestamp()`,
            [
              organizationId,
              teardownId,
              succeeded ? 'destroyed' : 'failed',
              JSON.stringify(postAuditItems),
              remainingBillableCount,
              errorMessage,
              token,
            ],
          );
          if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
          await appendTeardownAuditLog(
            client,
            environment,
            'teardown worker',
            succeeded ? 'environment_teardown_completed' : 'environment_teardown_failed',
            succeeded ? 'succeeded' : 'failed',
            {
              teardownId,
              destroyOutput,
              destroyedResourceCount: auditResources.length,
              remainingBillableCount,
              postAuditItems,
              ...(errorMessage ? { errorMessage } : {}),
            },
          );
        });
      } catch (error) {
        // Lease lost: another run may hold the teardown now, so nothing is written (pg-boss tries the job again).
        if (controller.signal.aborted) throw error;
        if (stopping?.aborted) {
          // The worker is stopping: give up the lease and leave one job, so the next start carries on at once.
          const handedBack = await transaction(pool, async client => {
            const released = await client.query(
              `UPDATE environment_teardowns SET worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
                 AND worker_lease_expires_at > clock_timestamp()
                 AND status IN ('planning', 'destroying', 'auditing', 'recovery_required')`,
              [organizationId, teardownId, token],
            );
            if (released.rowCount) await enqueueTeardown(client, boss, ownJob);
            return Boolean(released.rowCount);
          });
          if (handedBack) return;
          throw error;
        }
        if (timeLimit.signal.aborted) {
          const reason = teardownTimeLimitReason(timeLimitMs);
          await transaction(pool, async client => {
            const { rows: [stopped] } = await client.query<{ phase: string }>(
              `UPDATE environment_teardowns t SET status = 'recovery_required', error_message = $3, recovery_reason = $3,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
               FROM environment_teardowns before
               WHERE before.organization_id = t.organization_id AND before.id = t.id
                 AND t.organization_id = $1 AND t.id = $2 AND t.worker_lease_token = $4
                 AND t.worker_lease_expires_at > clock_timestamp()
                 AND t.status IN ('planning', 'destroying', 'auditing', 'recovery_required')
               RETURNING before.status AS phase`,
              [organizationId, teardownId, reason, token],
            );
            if (!stopped) throw new Error('Teardown worker lease lost.');
            await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
              'failed', { teardownId, phase: stopped.phase, errorMessage: reason });
          });
          return;
        }
        throw error;
      } finally {
        controller.abort();
        clearInterval(heartbeat);
        clearTimeout(leaseDeadline);
        clearTimeout(timeLimitTimer);
      }
    },
  );

  // One job each for work whose job was lost, at start and then every minute (a job that ran out of
  // tries); work that has a job gets none, so neither a restart nor the check ever adds a second.
  await queueLostAuditTeardownWork(pool, boss);
  await boss.createQueue(AUDIT_TEARDOWN_RECOVERY_QUEUE);
  await boss.schedule(AUDIT_TEARDOWN_RECOVERY_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, AUDIT_TEARDOWN_RECOVERY_QUEUE,
    async () => queueLostAuditTeardownWork(pool, boss, await backgroundHiddenTargets(boss)));

  return { auditWorkerId, teardownWorkerId };
}
