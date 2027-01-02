import type { ChangeQueueScope } from './change-queue';
import { hiddenTargetsOf, refuseHidden as refuseHiddenFrom } from './project-reach';
import type { ActorContext } from '../../core/src/actor';
import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { CloudTargetNotFound } from '../../core/src/index';
import { isUuid } from '../../core/src/applications';
import type { ManageableResourceType } from '../../core/src/external-resources';
import type { BucketsPort } from '../../core/src/buckets';
import { bucketCountsForAudit, countBuckets, teardownBucketsWarning, type CountedBucket } from './bucket-deletion-contents';
import {
  DatabaseDeleteRequestError, deletionProtectionConsentRequired, parseDatabaseDeletionBackup, parseTeardownProtectionConsent,
  protectedEnvironmentDatabaseRefusal, teardownDatabaseWords,
  type DatabaseDeletionBackup, type DatabaseDeletionChoice,
} from '../../core/src/database-deletion';
import {
  EnvironmentLockedError, InvalidConfirmationError, ManagedResourceNotFound, StalePreviewError,
} from '../../core/src/managed-resources';
import {
  CloudAuditNotFound, TeardownInvalidStateError, TeardownInvalidPlanConfirmationError, TeardownNotFound,
  type CloudAuditReport, type EnvironmentTeardownRun, type TeardownRecoveryRequest,
} from '../../core/src/audit-teardown';
import {
  CLOUD_TARGET_AUDIT_QUEUE, type CloudAuditJob, type TeardownRow, auditColumns, teardownColumns,
  APPLICATION_DELETION_APPROVAL, transaction, findCloudTarget, findEnvironment, teardownConfirmedOverrides,
  assertEnvironmentAvailableForTeardown, recordTeardownOverrides, appendCloudAuditLog, appendTeardownAuditLog,
  ensureAuditTeardownQueues, enqueueTeardown,
} from './internal/audit-teardown-records';

/**
 * `bucketsPort` counts the files of the Environment's buckets in Google Cloud when a teardown is
 * asked for and when it is confirmed (see `bucketsWarning`). Without it every bucket counts as
 * "could not be listed", so a teardown that deletes buckets is still asked about them.
 */
export function cloudAuditsAndTeardown(pool: Pool, boss: PgBoss, scope: string | ActorContext,
  ports: { bucketsPort?: Pick<BucketsPort, 'listObjectVersions'> & Partial<Pick<BucketsPort, 'projectHasBucket'>> } = {}) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** Requests (a signed-in actor) answer `waiting_for_change`; internal callers wait as before. */
  const requestQueue = (ids: Omit<ChangeQueueScope, 'organizationId' | 'hiddenCloudTargetIds'>): ChangeQueueScope | undefined =>
    typeof scope === 'string' ? undefined : { organizationId, ...ids, hiddenCloudTargetIds: hiddenTargetsOf(scope) };
  /**
   * A row of a project the signed-in account cannot reach is answered exactly like one that does
   * not exist (docs/adr/0006): `missing` is the error the method throws for an id of nothing.
   */
  const refuseHidden = (db: Pool | PoolClient, id: string, missing: () => Error) => refuseHiddenFrom(db, scope, id, missing);
  const projectMissing = () => new CloudTargetNotFound('Project not found.');
  const environmentMissing = () => new ManagedResourceNotFound('Environment not found.');
  const auditMissing = () => new CloudAuditNotFound('Project cost scan report not found.');
  const teardownMissing = () => new TeardownNotFound('Environment teardown Operation not found.');

  /** The buckets a teardown of this Environment deletes: those Soldeck created and may have made in Google Cloud. */
  async function teardownBucketNames(db: Pool | PoolClient, environmentId: string): Promise<string[]> {
    const { rows } = await db.query<{ name: string }>(
      `SELECT name FROM managed_resources
       WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'bucket' AND adoption IS NULL
         AND NOT (status = 'healthy' AND applied_spec IS NULL)
       ORDER BY name`, [organizationId, environmentId]);
    return rows.map(row => row.name);
  }

  /**
   * Counts the files in each bucket now, in Google Cloud, outside any transaction (a listing may take
   * seconds). OpenTofu deletes the buckets with everything in them, so the count goes into the
   * `not_empty` warning the teardown asks first.
   */
  async function countTeardownBuckets(projectId: string, bucketNames: readonly string[]): Promise<CountedBucket[]> {
    if (!bucketNames.length) return [];
    if (!ports.bucketsPort) {
      return bucketNames.map(bucketName => ({ bucketName, objects: { status: 'unavailable', reason: 'Soldeck cannot reach Cloud Storage here' } }));
    }
    return countBuckets(ports.bucketsPort, projectId, bucketNames);
  }

  /**
   * The warning for the buckets of `bucketNames`, from `counted`. A bucket that appeared after the
   * count (it was not counted) is named as one whose files could not be listed.
   */
  /** `counted` null: nothing was counted (the project was disconnected, or the teardown changed while Soldeck looked). */
  function bucketsWarning(environmentName: string, bucketNames: readonly string[], counted: readonly CountedBucket[] | null) {
    const reason = counted ? 'it was added after Soldeck counted the files' : 'Soldeck could not reach the project to count the files just now';
    return teardownBucketsWarning(environmentName, bucketNames.map(bucketName => counted?.find(bucket => bucket.bucketName === bucketName)
      ?? { bucketName, objects: { status: 'unavailable', reason } }));
  }

  return {
    async requestCloudAudit(cloudTargetId: string): Promise<CloudAuditReport> {
      await refuseHidden(pool, cloudTargetId, projectMissing);
      await ensureAuditTeardownQueues(boss);
      return transaction(pool, async client => {
        const target = await findCloudTarget(client, organizationId, cloudTargetId, 'FOR UPDATE');
        const { rows: [report] } = await client.query<CloudAuditReport>(
          `INSERT INTO cloud_audits (organization_id, cloud_target_id, status)
           VALUES ($1, $2, 'queued')
           RETURNING ${auditColumns}`,
          [organizationId, cloudTargetId],
        );
        const payload: CloudAuditJob = { organizationId, auditId: report.id };
        const jobId = await boss.send(CLOUD_TARGET_AUDIT_QUEUE, payload, {
          retryDelay: 300,
          db: { executeSql: (sql, values) => client.query(sql, values) },
        });
        if (!jobId) {
          throw new Error('Project cost scan could not be queued.');
        }
        await appendCloudAuditLog(
          client,
          organizationId,
          cloudTargetId,
          actorName,
          'cloud_audit_requested',
          'queued',
          { auditId: report.id, projectId: target.projectId },
        );
        return report;
      }, requestQueue({ cloudTargetId }));
    },

    async listCloudAudits(cloudTargetId: string): Promise<CloudAuditReport[]> {
      await refuseHidden(pool, cloudTargetId, projectMissing);
      await findCloudTarget(pool, organizationId, cloudTargetId);
      const { rows } = await pool.query<CloudAuditReport>(
        `SELECT ${auditColumns}
         FROM cloud_audits
         WHERE organization_id = $1 AND cloud_target_id = $2
         ORDER BY created_at DESC, id`,
        [organizationId, cloudTargetId],
      );
      return rows;
    },

    async getCloudAudit(auditId: string): Promise<CloudAuditReport> {
      if (!isUuid(auditId)) throw auditMissing();
      await refuseHidden(pool, auditId, auditMissing);
      const { rows: [report] } = await pool.query<CloudAuditReport>(
        `SELECT ${auditColumns}
         FROM cloud_audits
         WHERE organization_id = $1 AND id = $2`,
        [organizationId, auditId],
      );
      if (!report) throw new CloudAuditNotFound('Project cost scan report not found.');
      return report;
    },

    /**
     * Starts a teardown. When the environment has databases, `input.databaseBackup` must say what
     * happens to their data (a final backup kept for N days, or none); it is stored on every
     * database row and the worker refuses to delete a Cloud SQL instance without it.
     *
     * `within` is for a caller that already confirmed a larger deletion (an Application deletion):
     * with `client` the teardown starts inside the caller's transaction, and `recordOverrides` are
     * stored on it with the warnings accepted here (`protected_environment` lets the worker start a
     * protected Environment's teardown without a second confirmation).
     */
    async requestTeardown(environmentId: string, input?: unknown, confirmOverrides?: ReadonlySet<string>,
      within?: { client?: PoolClient; recordOverrides?: readonly string[] }): Promise<EnvironmentTeardownRun> {
      await refuseHidden(within?.client ?? pool, environmentId, environmentMissing);
      await ensureAuditTeardownQueues(boss);
      const found = await findEnvironment(within?.client ?? pool, organizationId, environmentId);
      // An Application deletion asked about every bucket's files itself, before it starts its teardowns.
      const counted = within || found.disconnected ? null
        : await countTeardownBuckets(found.projectId, await teardownBucketNames(pool, environmentId));
      const start = async (client: PoolClient) => {
        const environment = await findEnvironment(client, organizationId, environmentId, 'FOR UPDATE OF e');
        if (environment.disconnected) {
          throw new TeardownInvalidStateError('Connect the project before tearing down an Environment.');
        }
        const acceptedWarnings = await assertEnvironmentAvailableForTeardown(client, organizationId, environmentId, undefined,
          confirmOverrides ?? new Set());

        const { rows: resources } = await client.query<{
          id: string;
          resourceType: ManageableResourceType | 'topic' | 'alert';
          name: string;
          status: string;
          deletionProtected: boolean;
        }>(
          `SELECT id, resource_type AS "resourceType", name, status, applied_spec->'deletionProtection' = 'true'::jsonb AS "deletionProtected"
           FROM managed_resources
           WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL
             AND NOT (status = 'healthy' AND applied_spec IS NULL)
           ORDER BY resource_type, name, id`,
          [organizationId, environmentId],
        );

        const databases = resources.filter(resource => resource.resourceType === 'database');
        // A database with deletion protection on is deleted only when the request names it in
        // `turnOffDeletionProtection` (a checkbox per database in the dialog), never in a Protected environment.
        let turnOff: Set<string>;
        try {
          turnOff = parseTeardownProtectionConsent(input);
        } catch (error) {
          if (error instanceof DatabaseDeleteRequestError) throw new TeardownInvalidStateError(error.message);
          throw error;
        }
        const unknown = [...turnOff].filter(name => !databases.some(database => database.name === name));
        if (unknown.length) {
          throw new TeardownInvalidStateError(`${unknown.join(', ')} ${unknown.length === 1 ? 'is not a database' : 'are not databases'} `
            + `that this teardown deletes. Nothing was deleted.`);
        }
        const protectedNames = databases.filter(database => database.deletionProtected).map(database => database.name);
        if (protectedNames.length && environment.protectionTier === 'protected') {
          throw new TeardownInvalidStateError(protectedEnvironmentDatabaseRefusal(protectedNames, environment.name));
        }
        const unconfirmed = protectedNames.filter(name => !turnOff.has(name));
        if (unconfirmed.length) throw new TeardownInvalidStateError(deletionProtectionConsentRequired(unconfirmed, true));
        if (environment.protectionTier === 'protected') turnOff = new Set();
        const words = teardownDatabaseWords(databases.map(database => database.name));
        let databaseBackup: DatabaseDeletionBackup | undefined;
        // Nothing is torn down by a bare request: the flag must be explicit.
        const permanentDelete: OverridableWarning = {
          code: 'permanent_delete',
          message: `Tearing down deletes everything Soldeck created in ${environment.name} from Google Cloud`
            + `${resources.length ? ` (${resources.length} ${resources.length === 1 ? 'resource' : 'resources'})` : ''}. It cannot be undone.`,
        };
        const bucketNames = resources.filter(resource => resource.resourceType === 'bucket').map(resource => resource.name);
        const bucketFiles = counted ? bucketsWarning(environment.name, bucketNames, counted) : null;
        let acceptedOverrides: string[] = acceptedWarnings;
        if (!databases.length) {
          acceptedOverrides = [...acceptedWarnings, ...requireOverrides(confirmOverrides, [permanentDelete, bucketFiles])
            .map(warning => warning.code)];
        }
        if (databases.length) {
          try {
            databaseBackup = parseDatabaseDeletionBackup((input as { databaseBackup?: unknown } | null | undefined)?.databaseBackup);
          } catch (error) {
            if (!(error instanceof DatabaseDeleteRequestError)) throw error;
            throw new TeardownInvalidStateError(error.code === 'backup_choice_required'
              ? `Tearing down deletes ${words.names}. ` +
                `Choose what happens to ${words.their} data: keep a final backup (and for how many days), or delete without a final backup.`
              : error.message);
          }
          // Deleting without a final backup is the user's choice, asked once more as a warning.
          acceptedOverrides = [...acceptedWarnings, ...requireOverrides(confirmOverrides, [permanentDelete, bucketFiles, databaseBackup.mode === 'none' && {
            code: 'skip_safety_step',
            message: `Tearing down deletes ${words.names} without a final backup. `
              + `${words.Their} data and all of ${words.their} backups are gone for good.`,
          }]).map(warning => warning.code)];
          const choice: DatabaseDeletionChoice = { backup: databaseBackup, confirmedBy: actorName, confirmedAt: new Date().toISOString() };
          for (const database of databases) {
            await client.query(`UPDATE managed_resources SET deletion_choice = $4
              WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'database' AND id = $3`,
            [organizationId, environmentId, database.id,
              turnOff.has(database.name) ? { ...choice, turnOffDeletionProtection: true } : choice]);
          }
        }

        const { rows: [teardown] } = await client.query<EnvironmentTeardownRun>(
          `INSERT INTO environment_teardowns (organization_id, environment_id, status, confirmed_overrides)
           VALUES ($1, $2, 'planning', $3::text[])
           RETURNING ${teardownColumns}`,
          [organizationId, environmentId, [...new Set([...acceptedWarnings, ...(within?.recordOverrides ?? [])])]],
        );
        await enqueueTeardown(client, boss, { organizationId, teardownId: teardown.id });

        await appendTeardownAuditLog(
          client,
          environment,
          actorName,
          'environment_teardown_requested',
          'queued',
          {
            teardownId: teardown.id,
            protectionTier: environment.protectionTier,
            managedResourceCount: resources.length,
            ...(databaseBackup ? { databaseBackup, databases: databases.map(database => database.name) } : {}),
            ...(turnOff.size ? { turnOffDeletionProtection: [...turnOff].sort() } : {}),
            ...(counted?.length ? { buckets: bucketCountsForAudit(counted) } : {}),
            ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
          },
        );

        return teardown;
      };
      return within?.client ? start(within.client) : transaction(pool, start, requestQueue({ environmentId }));
    },

    async confirmTeardown(teardownId: string, confirmationText: unknown, expectedPlanDigest?: unknown,
      confirmOverrides: ReadonlySet<string> = new Set()): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw teardownMissing();
      await refuseHidden(pool, teardownId, teardownMissing);
      await ensureAuditTeardownQueues(boss);
      const queue = requestQueue({});
      // The files are counted again now, just before the deletion starts (the request may be hours old).
      const { rows: [unlocked] } = await pool.query<{ environmentId: string }>(
        `SELECT environment_id AS "environmentId" FROM environment_teardowns
         WHERE organization_id = $1 AND id = $2 AND status = 'awaiting_confirmation'`,
        [organizationId, teardownId]);
      const target = unlocked ? await findEnvironment(pool, organizationId, unlocked.environmentId) : null;
      const counted = target && !target.disconnected
        ? await countTeardownBuckets(target.projectId, await teardownBucketNames(pool, target.id)) : null;
      return transaction(pool, async client => {
        const { rows: [pending] } = await client.query<TeardownRow>(
          `SELECT ${teardownColumns}, confirmation_token AS "confirmationToken"
           FROM environment_teardowns
           WHERE organization_id = $1 AND id = $2
           FOR UPDATE`,
          [organizationId, teardownId],
        );
        if (!pending) {
          throw new TeardownNotFound('Environment teardown Operation not found.');
        }
        if (pending.status !== 'awaiting_confirmation' || !pending.confirmationToken) {
          throw new InvalidConfirmationError('This Environment teardown is no longer awaiting confirmation.');
        }
        if (queue) queue.environmentId = pending.environmentId;

        const environment = await findEnvironment(client, organizationId, pending.environmentId, 'FOR UPDATE OF e');
        const accepted = await assertEnvironmentAvailableForTeardown(client, organizationId, environment.id, pending.id, confirmOverrides);
        if (environment.disconnected) {
          throw new TeardownInvalidStateError('Connect the project before confirming Environment teardown.');
        }
        await recordTeardownOverrides(client, organizationId, pending.id, accepted);

        if (confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to confirm teardown.');
        }

        if (!pending.planRef || !pending.planDigest || expectedPlanDigest !== pending.planDigest) {
          throw new TeardownInvalidPlanConfirmationError('Confirm the current saved Environment teardown plan digest.');
        }
        // Asked on every confirmation with the count just made: an answer given with the request named an older count.
        const bucketFiles = bucketsWarning(environment.name, await teardownBucketNames(client, environment.id),
          counted && unlocked?.environmentId === environment.id ? counted : null);
        await recordTeardownOverrides(client, organizationId, pending.id,
          requireOverrides(confirmOverrides, [bucketFiles]).map(warning => warning.code));

        const { rows: [confirmed] } = await client.query<EnvironmentTeardownRun>(
          `UPDATE environment_teardowns
           SET status = 'destroying', confirmed_plan_digest = plan_digest,
               confirmed_at = clock_timestamp(), confirmation_token = NULL
           WHERE organization_id = $1 AND id = $2 AND status = 'awaiting_confirmation' AND confirmation_token IS NOT NULL
           RETURNING ${teardownColumns}`,
          [organizationId, teardownId],
        );
        if (!confirmed) {
          throw new InvalidConfirmationError('This Environment teardown is no longer awaiting confirmation.');
        }

        await enqueueTeardown(client, boss, { organizationId, teardownId: confirmed.id });

        await appendTeardownAuditLog(
          client,
          environment,
          actorName,
          'environment_teardown_confirmed',
          'queued',
          {
            teardownId: confirmed.id,
            destroyPreview: confirmed.destroyPreview,
            planDigest: confirmed.confirmedPlanDigest,
          },
        );

        return confirmed;
      }, queue);
    },

    /**
     * Ends a teardown that waits for approval without destroying anything: the environment and its
     * resources stay as they are and are free for other changes. `expectedPlanDigest` is the digest of
     * the destroy preview the page showed, as for confirming.
     */
    async discardTeardown(teardownId: string, expectedPlanDigest?: unknown): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw teardownMissing();
      await refuseHidden(pool, teardownId, teardownMissing);
      const queue = requestQueue({});
      return transaction(pool, async client => {
        const { rows: [pending] } = await client.query<TeardownRow>(
          `SELECT ${teardownColumns}, confirmation_token AS "confirmationToken"
           FROM environment_teardowns WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, teardownId],
        );
        if (!pending) throw new TeardownNotFound('Environment teardown Operation not found.');
        if (pending.status !== 'awaiting_confirmation' || !pending.confirmationToken) {
          throw new StalePreviewError(pending.status === 'discarded'
            ? 'This teardown was discarded. Nothing was destroyed.'
            : 'This teardown is no longer waiting for approval. Refresh the page to see where it is.');
        }
        if (!pending.planDigest || expectedPlanDigest !== pending.planDigest) {
          throw new TeardownInvalidPlanConfirmationError(
            'The destroy preview changed since this page showed it. Refresh the page and review the new preview.');
        }
        if (queue) queue.environmentId = pending.environmentId;
        const environment = await findEnvironment(client, organizationId, pending.environmentId, 'FOR UPDATE OF e');
        const overrides = await teardownConfirmedOverrides(client, organizationId, pending.id);
        if (overrides.includes(APPLICATION_DELETION_APPROVAL)) {
          throw new TeardownInvalidStateError('Deleting the application started this teardown. Cancel what remains of the application deletion instead.');
        }
        const { rows: [discarded] } = await client.query<EnvironmentTeardownRun>(
          `UPDATE environment_teardowns
           SET status = 'discarded', confirmation_token = NULL, completed_at = clock_timestamp(),
               worker_lease_token = NULL, worker_lease_expires_at = NULL
           WHERE organization_id = $1 AND id = $2 RETURNING ${teardownColumns}`,
          [organizationId, teardownId],
        );
        // The backup choice for the environment's databases was made for this teardown only.
        await client.query(`UPDATE managed_resources SET deletion_choice = NULL
          WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'database'`, [organizationId, environment.id]);
        await appendTeardownAuditLog(client, environment, actorName, 'environment_teardown_discarded', 'discarded', {
          teardownId, planDigest: pending.planDigest, destroyPreview: pending.destroyPreview,
        });
        return discarded;
      }, queue);
    },

    async reconcileEnvironmentTeardown(teardownId: string, input: TeardownRecoveryRequest): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw new TeardownNotFound('Environment teardown Operation not found.');
      if (input?.action !== 'replan' && input?.action !== 'reverify_and_resume') {
        throw new TeardownInvalidStateError('Select a valid teardown recovery action.');
      }
      if (input.releaseLockId !== undefined && (typeof input.releaseLockId !== 'string' || !/^\d{1,30}$/.test(input.releaseLockId))) {
        throw new TeardownInvalidStateError('Send the lock ID shown in the message, digits only.');
      }
      const release = input.releaseLockId ? { releaseLockId: input.releaseLockId } : {};
      await refuseHidden(pool, teardownId, teardownMissing);
      await ensureAuditTeardownQueues(boss);
      const queue = requestQueue({});
      return transaction(pool, async client => {
        const { rows: [pending] } = await client.query<EnvironmentTeardownRun & { workerActive: boolean }>(
          `SELECT ${teardownColumns}, coalesce(worker_lease_expires_at > clock_timestamp(), false) AS "workerActive"
           FROM environment_teardowns WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, teardownId],
        );
        if (!pending) throw new TeardownNotFound('Environment teardown Operation not found.');
        if (pending.status !== 'recovery_required' || pending.workerActive) {
          throw new EnvironmentLockedError('This Environment teardown is unavailable for recovery.');
        }
        const { workerActive: _workerActive, ...teardown } = pending;
        if (queue) queue.environmentId = teardown.environmentId;
        const environment = await findEnvironment(client, organizationId, teardown.environmentId, 'FOR UPDATE OF e');
        if (environment.disconnected) {
          throw new TeardownInvalidStateError('Connect the project before recovering Environment teardown.');
        }
        if (environment.protectionTier === 'protected' && input.confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to recover teardown.');
        }
        const accepted = await assertEnvironmentAvailableForTeardown(client, organizationId, environment.id, teardownId,
          input.confirmOverrides ?? new Set());
        await recordTeardownOverrides(client, organizationId, teardownId, accepted);
        let result = teardown;
        if (input.action === 'replan') {
          const { rows } = await client.query<EnvironmentTeardownRun>(
            `UPDATE environment_teardowns SET status = 'planning', plan_ref = NULL, plan_digest = NULL,
               confirmed_plan_digest = NULL, confirmed_at = NULL, confirmation_token = NULL,
               recovery_reason = NULL, error_message = NULL, destroy_preview = NULL,
               worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 RETURNING ${teardownColumns}`,
            [organizationId, teardownId],
          );
          result = rows[0];
          await enqueueTeardown(client, boss, { organizationId, teardownId, ...release });
        } else {
          if (!teardown.planRef || !teardown.planDigest || teardown.confirmedPlanDigest !== teardown.planDigest) {
            throw new TeardownInvalidStateError('This teardown has no confirmed saved plan. Create a fresh plan.');
          }
          await enqueueTeardown(client, boss, { organizationId, teardownId, reconcilePlanRef: teardown.planRef, ...release });
        }
        await appendTeardownAuditLog(client, environment, actorName, 'environment_teardown_recovery_requested',
          'queued', { teardownId, action: input.action, planDigest: teardown.planDigest,
            ...(input.releaseLockId ? { releasedLockId: input.releaseLockId } : {}) });
        return result;
      }, queue);
    },

    async listTeardowns(environmentId: string): Promise<EnvironmentTeardownRun[]> {
      await refuseHidden(pool, environmentId, environmentMissing);
      await findEnvironment(pool, organizationId, environmentId);
      const { rows } = await pool.query<EnvironmentTeardownRun>(
        `SELECT ${teardownColumns}
         FROM environment_teardowns
         WHERE organization_id = $1 AND environment_id = $2
         ORDER BY created_at DESC, id`,
        [organizationId, environmentId],
      );
      return rows;
    },

    async getTeardown(teardownId: string): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw teardownMissing();
      await refuseHidden(pool, teardownId, teardownMissing);
      const { rows: [teardown] } = await pool.query<EnvironmentTeardownRun>(
        `SELECT ${teardownColumns}
         FROM environment_teardowns
         WHERE organization_id = $1 AND id = $2`,
        [organizationId, teardownId],
      );
      if (!teardown) throw new TeardownNotFound('Environment teardown Operation not found.');
      return teardown;
    },
  };
}

export { APPLICATION_DELETION_APPROVAL, CLOUD_TARGET_AUDIT_QUEUE, CLOUD_TARGET_AUDIT_QUEUE_OPTIONS, ENVIRONMENT_TEARDOWN_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE_OPTIONS, FOREIGN_INSTALL_AUDIT_NOTE, TEARDOWN_TIME_LIMIT_MS, ensureAuditTeardownQueues, relabelForeignInstallItems, teardownTimeLimitReason } from './internal/audit-teardown-records';

export { LOST_WORK_RECOVERY_LIMIT, costScanGaveUpReason, queueLostAuditTeardownWork, teardownGaveUpReason } from './internal/audit-teardown-lost-work';

export { AUDIT_TEARDOWN_RECOVERY_QUEUE, runAuditTeardownWorker } from './internal/audit-teardown-worker';
export type { AuditTeardownWorkerOptions } from './internal/audit-teardown-worker';
