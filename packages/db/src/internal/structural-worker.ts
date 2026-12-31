/** The structural worker: plans and applies structural changes with OpenTofu and records their outcome. */
import { installInstanceScope } from '../environment-records';
import { isBlueprintMember } from '../blueprints';
import { BLUEPRINT_SETUP_QUEUE, blueprintSetupHoldsImage, blueprintSetupPlanNote, queueBlueprintSetupAfterApply } from './blueprint-setup-records';
import { backgroundHiddenTargets, runBackgroundSweep } from '../background-work';
import { getInstallIdentity, recordInstallConflict, unconfirmedInstallConflict } from '../install-identity';
import { isInstallConflictError } from '../../../core/src/install-identity';
import { resolveExternalDatabaseIdentities } from '../external-database-bindings';
import { firstChangeAfterRecords, firstChangeAfterRecordsNote } from '../records-rebuild';
import { firstImagePreviewNote, queueProvisionedFirstDeployment, type FirstImageDeployIntent } from '../deployments';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { changesWaitForReview } from '../../../core/src/applications';
import { ADMIN_RECOVERY_CODES, unavailableReadMessage } from '../../../core/src/database-admin';
import { gcpConsoleUrl } from '../../../core/src/external-resources';
import {
  ConfirmationRequiredError, InvalidManagedResource, PreviewOutdatedError, PREVIEWED_AGAIN_NOTE, StructuralApplyOutcomeUnknownError,
  StructuralApplyReconciliationError, StructuralRecoveryConflictError, ServiceRolloutIncompleteError,
  type ServiceRolloutResult, OUTSIDE_CHANGES_REVIEW_NOTE, UNFINISHED_CHANGES_REVIEW_NOTE, type OpenTofuEnvironment, type OpenTofuExecutionPort,
  type ManagedResourceType, type PlannedResource, type StructuralChange,
  type StructuralRecoveryCommand, type StructuralRecoveryResult,
} from '../../../core/src/managed-resources';
import {
  STRUCTURAL_CHANGE_QUEUE, FIRST_GITHUB_DEPLOY_SETUP_NOTE, type StructuralJob, type ChangeRow, type TargetEnvironment,
  changeColumns, transaction, findEnvironment, changeConfirmedOverrides, appendAudit, ensureStructuralQueue, enqueue,
  reconcileStuckChangesEverywhere, recoveryAuditDetails, confirmedDatabaseDeletions,
  rememberAttemptedApply, forgetAttemptedApplies,
} from './structural-change-records';
import { forgetDeletedResources } from './deleted-workloads';
import { environmentLabel } from './alert-records';
import {
  STRUCTURAL_LEASE_RENEW_MS, STRUCTURAL_LEASE_SECONDS, StructuralLeaseLostError, claimChange, leasedStatusOf, lockLeasedChange,
  releaseLease, renewWhileRunning, retryAfterLease, settle, type Settled, type StructuralLease,
} from './structural-worker-lease';

/** Every minute the worker records changes whose job died (`reconcileStuckChangesEverywhere`). */
const STRUCTURAL_RECONCILIATION_QUEUE = 'structural-change-reconciliation';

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
        AND applied_spec IS NOT NULL AND resource_type IN ('database', 'service', 'job', 'secret', 'bucket', 'topic', 'alert')
      ORDER BY id`, [execution.organizationId, execution.environmentId]);
    execution.appliedDatabaseWorkloads = rows;
    // What applies since the last successful one tried to set, and may have written (migration 062).
    const { rows: attempted } = await client.query<PlannedResource>(`
      SELECT id, resource_type AS "resourceType", attempt.value AS spec
      FROM managed_resources CROSS JOIN LATERAL jsonb_array_elements(attempted_specs) WITH ORDINALITY AS attempt(value, position)
      WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL AND released_at IS NULL
        AND resource_type IN ('database', 'service', 'job', 'secret', 'bucket', 'topic', 'alert')
      ORDER BY id, attempt.position`, [execution.organizationId, execution.environmentId]);
    execution.attemptedSpecs = attempted;
    // When those applies ran (first reached 'applying', ended) and how each ended, per resource: a
    // resource one of them may have made is taken into the records only when Google made it then.
    const { rows: windows } = attempted.length ? await client.query<NonNullable<OpenTofuEnvironment['attemptWindows']>[number]>(`
      SELECT managed_resources.id AS "resourceId", sc.drift_apply_started_at AS "startedAt",
        sc.completed_at AS "endedAt", sc.error_message AS "errorMessage"
      FROM managed_resources JOIN structural_changes sc
        ON sc.organization_id = managed_resources.organization_id AND sc.environment_id = managed_resources.environment_id
      WHERE managed_resources.organization_id = $1 AND managed_resources.environment_id = $2
        AND managed_resources.attempted_specs <> '[]'::jsonb
        AND sc.status <> 'succeeded' AND sc.drift_apply_started_at IS NOT NULL
        AND sc.drift_apply_started_at > COALESCE((SELECT max(done.completed_at) FROM structural_changes done
          WHERE done.organization_id = $1 AND done.environment_id = $2 AND done.status = 'succeeded'), '-infinity'::timestamptz)
        AND (sc.resource_id = managed_resources.id OR ${isBlueprintMember('sc.id')})
      ORDER BY managed_resources.id, sc.drift_apply_started_at`,
    [execution.organizationId, execution.environmentId]) : { rows: [] };
    execution.attemptWindows = windows.map(window => ({
      ...window,
      startedAt: window.startedAt === null ? null : new Date(window.startedAt).toISOString(),
      endedAt: window.endedAt === null ? null : new Date(window.endedAt).toISOString(),
    }));
  }
  return resources;
}

async function finish(client: PoolClient, environment: TargetEnvironment, change: ChangeRow,
  result: { consoleUrl: string | null } | { errorMessage: string; structuralApplyCompleted?: boolean }, phase: StructuralJob['phase']) {
  const keys = [change.organizationId, change.id];
  const failed = 'errorMessage' in result;
  const outcome = failed ? 'failed' : 'succeeded';
  const resourceKeys = [change.organizationId, change.environmentId, change.resourceId];
  // A deletion OpenTofu applied is a deletion also when a step after it failed: the resource is gone
  // from Google Cloud, so it is recorded as deleted and forgotten like one, and saving its name again
  // makes a new resource. The change stays failed, its message saying what was done and what was not.
  const appliedDelete = change.action === 'destroy' && (!failed || result.structuralApplyCompleted === true);
  let errorMessage = failed ? result.errorMessage : null;
  if (appliedDelete) {
    const { rows: [done] } = await client.query<{ name: string; resourceType: ManagedResourceType }>(`UPDATE managed_resources
      SET status = 'healthy', applied_spec = NULL, console_url = NULL, updated_at = clock_timestamp()
      WHERE organization_id = $1 AND environment_id = $2 AND id = $3 RETURNING name, resource_type AS "resourceType"`, resourceKeys);
    if (done) {
      await forgetDeletedResources(client, change.organizationId, change.environmentId, [{ type: done.resourceType, name: done.name }]);
      if (errorMessage !== null) errorMessage = appliedDeleteMessage(done.name, errorMessage);
    }
  }
  await client.query(`UPDATE structural_changes SET status = $3, completed_at = clock_timestamp(),
    error_message = $4 WHERE organization_id = $1 AND id = $2`,
  [...keys, outcome, errorMessage]);
  // OpenTofu applied the whole plan (also when a step after it failed): see forgetAttemptedApplies.
  if (!failed || result.structuralApplyCompleted) await forgetAttemptedApplies(client, change.organizationId, change.environmentId);
  if (failed && result.structuralApplyCompleted) {
    // The setup reached Google Cloud, so the service counts as set up: the first deploy it kept is
    // never run by a later change (the Deploy page says so and offers to deploy to the service).
    await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('ended', 'setup_incomplete')
      WHERE organization_id = $1 AND id = $2 AND github_deploy IS NOT NULL
        AND NOT (github_deploy ? 'firstDeploymentId') AND NOT (github_deploy ? 'ended')`, keys);
  }
  if (failed && !appliedDelete) {
    await client.query(`UPDATE managed_resources SET status = 'failed',
      applied_spec = CASE WHEN NOT $4::boolean THEN applied_spec ELSE spec END,
      updated_at = clock_timestamp()
      WHERE organization_id = $1 AND environment_id = $2 AND (id = $3 OR ${isBlueprintMember('$5')})`,
    [...resourceKeys, result.structuralApplyCompleted === true, change.id]);
  } else if (!failed) {
    if (!appliedDelete) {
      await client.query(`UPDATE managed_resources SET status = 'healthy', applied_spec = spec, console_url = $4,
        updated_at = clock_timestamp() WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
      [...resourceKeys, result.consoleUrl]);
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
    { phase, diffSummary: change.diffSummary, planOutput: change.planOutput, ...result, ...(errorMessage === null ? {} : { errorMessage }) });
}

const MAKE_IT_AGAIN = /\s*Make the change again to finish; what was already applied is not repeated\.$/;

/**
 * The message of a deletion that reached Google Cloud but whose step after it failed: the resource
 * is gone, so "make the change again" cannot apply. The step after every apply works from the whole
 * Environment, so the next change finishes it.
 */
function appliedDeleteMessage(name: string, errorMessage: string) {
  const again = MAKE_IT_AGAIN.test(errorMessage);
  return `${name} was deleted from Google Cloud. ${errorMessage.replace(MAKE_IT_AGAIN, '')}`
    + (again ? ' The next change in this environment finishes that step.' : '');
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
  // Its outcome is unknown: it may have written some of its settings.
  await rememberAttemptedApply(client, change);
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

/**
 * A recovery that could not run (refused from the records) or whose OpenTofu call failed. A rollout
 * that did not complete is final; anything else leaves the change waiting for recovery, with why.
 */
async function recordReconcileFailure(client: PoolClient, environment: TargetEnvironment, change: ChangeRow,
  command: StructuralRecoveryCommand, error: unknown) {
  const keys = [change.organizationId, change.id];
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
    { ...recoveryAuditDetails(command), errorMessage });
}

async function recordReconcileResult(
  client: PoolClient, boss: PgBoss, execution: OpenTofuEnvironment, environment: TargetEnvironment,
  change: ChangeRow, command: StructuralRecoveryCommand, result: StructuralRecoveryResult,
) {
  const keys = [change.organizationId, change.id];
  if (result.outcome === 'resumed') {
    const consoleUrl = await applyConsoleUrl(client, execution, change, result.nativeName);
    await finish(client, environment, change, { consoleUrl }, 'apply');
    await recordServiceTraffic(client, environment, change, result.serviceRollouts ?? []);
    await firstDeployOrBlueprintSetup(client, boss, environment, change);
    // Invalidate a polling lease that may have read the old, interrupted rollout status.
    await client.query(`UPDATE database_admin_mutations
      SET status = 'running', stage = 'rolling_out', recovery_code = NULL,
          worker_lease_token = NULL, worker_lease_expires_at = NULL,
          rollout_applied_at = COALESCE(rollout_applied_at, clock_timestamp()),
          reconcile_after = clock_timestamp(), updated_at = clock_timestamp()
      WHERE organization_id = $1 AND COALESCE(rollout_change_id, cutover_plan_change_id) = $2
        AND ((status = 'recovery_required' AND recovery_code = $3) OR (status = 'running' AND stage = 'rolling_out'))`,
    [...keys, ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED]);
  } else if (result.outcome === 'unfinished') {
    // Proven: nothing runs on the records, and part of the change is not in Google Cloud. An ordinary
    // failure that says what is left; the environment is free for the next change.
    await finish(client, environment, change, { errorMessage: result.message }, 'apply');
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
    { ...recoveryAuditDetails(command), state: result.state });
}

export interface StructuralWorkerOptions {
  /** Tests only: a shorter lease (`STRUCTURAL_LEASE_SECONDS`) and renewal interval (`STRUCTURAL_LEASE_RENEW_MS`). */
  leaseSeconds?: number;
  renewEveryMs?: number;
}

/** What the short claiming transaction read for one run: everything OpenTofu needs, so none is read while it runs. */
interface ClaimedRun {
  change: ChangeRow;
  execution: OpenTofuEnvironment;
  resources?: PlannedResource[];
  /** Plan only: the change waits for approval, as decided when it was claimed. */
  holdForApproval?: boolean;
}

/**
 * Plans, applies and recovers structural changes. Each run claims its change in a short transaction
 * (a lease, migration 064), runs OpenTofu with no database transaction open and no pooled connection
 * kept, and records the outcome in a second short transaction only while the lease is still its own.
 * While the lease stands, requests that would change the project or the environment answer
 * `waiting_for_change` (change-queue.ts), as they did while the worker held the rows locked.
 */
export async function runStructuralWorker(pool: Pool, boss: PgBoss, tofu: OpenTofuExecutionPort,
  prepareFirstDeployment?: (target: OpenTofuEnvironment) => Promise<void>, options: StructuralWorkerOptions = {}) {
  const leaseSeconds = options.leaseSeconds ?? STRUCTURAL_LEASE_SECONDS;
  const renewEveryMs = options.renewEveryMs ?? STRUCTURAL_LEASE_RENEW_MS;
  await ensureStructuralQueue(boss);
  // A Blueprint launch's database setup is queued when its change is applied (it runs in the database admin worker).
  await boss.createQueue(BLUEPRINT_SETUP_QUEUE);
  await boss.createQueue(STRUCTURAL_RECONCILIATION_QUEUE);
  await boss.schedule(STRUCTURAL_RECONCILIATION_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, STRUCTURAL_RECONCILIATION_QUEUE,
    async () => reconcileStuckChangesEverywhere(pool, await backgroundHiddenTargets(boss)));

  /** Phase 1: claim the change and read what OpenTofu needs. A refusal decided from the records alone ends here. */
  async function claim(job: StructuralJob, lease: StructuralLease): Promise<ClaimedRun | null> {
    const { organizationId, changeId, phase } = job;
    const keys = [organizationId, changeId];
    return transaction(pool, async client => {
      const change = await claimChange(client, lease, leaseSeconds);
      if (!change) {
        await retryAfterLease(client, boss, job, lease.status);
        return null;
      }
      const refused = async () => {
        await releaseLease(client, lease);
        return null;
      };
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
      // Its alerts name the environment and its application in their text.
      execution.environmentLabel = await environmentLabel(client, organizationId, environment.id);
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
        return refused();
      }
      if (job.phase === 'reconcile') {
        const refusal = environment.disconnected ? 'The project is disconnected.'
          : !tofu.reconcileEnvironment || !change.planRef ? 'Recovery requires a saved plan and an OpenTofu recovery adapter.' : null;
        if (refusal) {
          await recordReconcileFailure(client, environment, change, job.recovery, new StructuralRecoveryConflictError(refusal));
          return refused();
        }
        return { change, execution };
      }
      if (environment.disconnected) {
        await finish(client, environment, change, { errorMessage: 'The project is disconnected.' }, phase);
        return refused();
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
        try {
          return { change, execution, holdForApproval, resources: await loadDesiredResources(client, execution, true) };
        } catch (error) {
          if (error instanceof InvalidManagedResource) {
            await finish(client, environment, change, { errorMessage: executionError(error) }, phase);
            return refused();
          }
          throw error;
        }
      }

      if ((changesWaitForReview(environment) || await firstChangeAfterRecords(client, organizationId, environment.id)) &&
          !change.confirmedAt) {
        // Protection or review may have been turned on after the plan queued an automatic apply.
        await client.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', confirmation_token = gen_random_uuid()
          WHERE organization_id = $1 AND id = $2`, keys);
        return refused();
      }
      if (!change.planRef || change.confirmationToken) {
        const error = new ConfirmationRequiredError('Apply requires a saved plan and completed confirmation.');
        await finish(client, environment, change, { errorMessage: executionError(error), structuralApplyCompleted: false }, phase);
        return refused();
      }
      try {
        await loadDesiredResources(client, execution);
      } catch (error) {
        if (error instanceof InvalidManagedResource) {
          // An earlier delivery of this apply (retried or restarted after lease expiry) may have written to Google Cloud.
          await rememberAttemptedApply(client, change);
          await finish(client, environment, change, { errorMessage: executionError(error), structuralApplyCompleted: false }, phase);
          return refused();
        }
        throw error;
      }
      return { change, execution };
    });
  }

  /**
   * Phase 3: records the outcome in a short transaction, only while the lease is still this run's
   * (`StructuralLeaseLostError` otherwise: nothing is written). The environment is read again, as it
   * is now. Every outcome gives the lease up.
   */
  function record<T>(lease: StructuralLease, environmentId: string,
    run: (client: PoolClient, environment: TargetEnvironment) => Promise<T>): Promise<T> {
    return transaction(pool, async client => {
      await lockLeasedChange(client, lease);
      const environment = await findEnvironment(client, lease.organizationId, environmentId, 'FOR SHARE OF e, ct');
      const result = await run(client, environment);
      await releaseLease(client, lease);
      return result;
    });
  }

  /** Phase 2: runs OpenTofu with the lease renewed, and no database transaction or pooled connection held. */
  async function runOpenTofu<T>(lease: StructuralLease, call: () => Promise<T>): Promise<Settled<T>> {
    const renewal = renewWhileRunning(pool, lease, leaseSeconds, renewEveryMs);
    try {
      const outcome = await settle(call);
      // Another run holds the change now (or it moved on): its result is not this run's to record.
      if (renewal.lost) throw new StructuralLeaseLostError(lease.changeId);
      return outcome;
    } finally {
      renewal.stop();
    }
  }

  async function execute(job: StructuralJob, canRetry: boolean): Promise<boolean> {
    const lease: StructuralLease = {
      organizationId: job.organizationId, changeId: job.changeId, status: leasedStatusOf(job.phase), token: randomUUID(),
    };
    const claimed = await claim(job, lease);
    if (!claimed) return false;
    try {
      return await executeClaimed(job, canRetry, lease, claimed);
    } catch (error) {
      if (error instanceof StructuralLeaseLostError) {
        console.warn(error.message);
        return false;
      }
      // An unexpected error (the database, a bug): give the change back so the job's retry can claim it at once.
      await releaseLease(pool, lease).catch(() => undefined);
      throw error;
    }
  }

  async function executeClaimed(job: StructuralJob, canRetry: boolean, lease: StructuralLease, claimed: ClaimedRun): Promise<boolean> {
    const { organizationId, changeId, phase } = job;
    const { change, execution } = claimed;
    const keys = [organizationId, changeId];

    if (job.phase === 'reconcile') {
      const outcome = await runOpenTofu(lease, () => tofu.reconcileEnvironment!(execution, change.planRef!, job.recovery));
      await record(lease, change.environmentId, (client, environment) => outcome.ok
        ? recordReconcileResult(client, boss, execution, environment, change, job.recovery, outcome.value)
        : recordReconcileFailure(client, environment, change, job.recovery, outcome.error));
      return false;
    }

    if (phase === 'plan') {
      const planned = await runOpenTofu(lease, () => tofu.planEnvironment(execution, claimed.resources ?? []));
      return record(lease, change.environmentId, async (client, environment) => {
        if (!planned.ok) {
          // Google was busy or limiting requests (a per-minute quota) also after the read's own retries:
          // the plan is made again a minute later, a few times, before the change fails with that message.
          const waited = job.phase === 'plan' ? job.waitedForGoogle ?? 0 : 0;
          if (unavailableReadMessage(planned.error) && waited < PLAN_BUSY_RETRIES) {
            const again: StructuralJob = { organizationId, changeId, phase: 'plan', waitedForGoogle: waited + 1 };
            await boss.send(STRUCTURAL_CHANGE_QUEUE, again, {
              startAfter: PLAN_BUSY_WAIT_SECONDS, db: { executeSql: (sql, values) => client.query(sql, values) },
            });
            return false;
          }
          await recordMarkerConflict(client, execution, planned.error);
          await finish(client, environment, change, { errorMessage: executionError(planned.error) }, phase);
          return false;
        }
        const plan = planned.value;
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
        // Read again now: protection or review turned on while the plan was made also holds this change.
        const afterRecords = await firstChangeAfterRecords(client, organizationId, environment.id);
        const holdForApproval = claimed.holdForApproval === true ||
          ((changesWaitForReview(environment) || afterRecords !== null) && !change.confirmedAt);
        if (holdForApproval && change.hasGitHubDeploy) plan.planOutput += `\n${FIRST_GITHUB_DEPLOY_SETUP_NOTE}`;
        if (change.hasFirstDeploy && !change.hasGitHubDeploy) {
          // Approving this change also approves the first image deploy: the preview names it.
          const { rows: [carried] } = await client.query<{ intent: FirstImageDeployIntent }>(`SELECT github_deploy AS intent
            FROM structural_changes WHERE organization_id = $1 AND id = $2 AND github_deploy->>'kind' = 'image'
              AND NOT (github_deploy ? 'firstDeploymentId') AND NOT (github_deploy ? 'ended')`, keys);
          if (carried) {
            // A Blueprint launch's image waits for its database setup: the launch's own change does not deploy it.
            const waitsForSetup = await blueprintSetupHoldsImage(client, organizationId, environment.id, change.resourceId, changeId);
            plan.planOutput += `\n${await firstImagePreviewNote(client, organizationId, environment, change.resourceId, carried.intent,
              { waitsForSetup })}`;
          }
        }
        // A Blueprint launch: what its database setup does once the database exists (names only).
        const setupNote = await blueprintSetupPlanNote(client, organizationId, changeId);
        if (setupNote) plan.planOutput += `
${setupNote}`;
        // Previewed again because Google Cloud changed after the earlier preview (or it was too old): say so.
        if (change.errorMessage) plan.planOutput = `${PREVIEWED_AGAIN_NOTE} ${change.errorMessage}\n${plan.planOutput}`;
        // A change that sets back or removes something changed outside Soldeck waits in every
        // environment: whoever asked for it could not have known. Its preview says why, first.
        const undoesOutside = Boolean(plan.outsideChanges?.length);
        // So does one that deletes or sets back what an earlier change that did not finish left behind.
        const undoesUnfinished = Boolean(plan.unfinishedChanges?.length);
        if (undoesUnfinished) plan.planOutput = `${UNFINISHED_CHANGES_REVIEW_NOTE}\n${plan.planOutput}`;
        if (undoesOutside) plan.planOutput = `${OUTSIDE_CHANGES_REVIEW_NOTE}\n${plan.planOutput}`;
        const recordsNote = afterRecords ? await firstChangeAfterRecordsNote(client, change, plan.planOutput) : null;
        if (recordsNote) plan.planOutput = `${recordsNote}\n${plan.planOutput}`;
        const waits = holdForApproval || undoesOutside || undoesUnfinished;
        await client.query(`UPDATE structural_changes SET status = $3, diff_summary = $4, plan_output = $5, plan_ref = $6,
          confirmation_token = CASE WHEN $3 = 'awaiting_confirmation' THEN gen_random_uuid() ELSE NULL END,
          error_message = NULL
          WHERE organization_id = $1 AND id = $2`,
        [...keys, waits ? 'awaiting_confirmation' : 'applying', plan.diffSummary, plan.planOutput, plan.planRef]);
        if ((undoesOutside || undoesUnfinished) && !holdForApproval) {
          await appendAudit(client, environment, change, 'structural worker', 'structural_outside_changes_held', 'awaiting_confirmation',
            { outsideChanges: plan.outsideChanges ?? [], ...(undoesUnfinished ? { unfinishedChanges: plan.unfinishedChanges } : {}) });
        }
        if (change.heldForAdminMutationId) {
          await client.query(`UPDATE database_admin_mutations SET reconcile_after=clock_timestamp()
            WHERE organization_id=$1 AND id=$2`, [organizationId, change.heldForAdminMutationId]);
        }
        if (!waits) await enqueue(client, boss, change, 'apply');
        return !waits;
      });
    }

    const applied = await runOpenTofu(lease, async () => {
      if (change.hasGitHubDeploy) await prepareFirstDeployment?.(execution);
      return tofu.applyEnvironment(execution, change.planRef!);
    });
    if (!applied.ok && applied.error instanceof StructuralApplyReconciliationError && canRetry) {
      // The job is tried again: give the change back first, so the retry claims it at once.
      await releaseLease(pool, lease);
      throw applied.error;
    }
    await record(lease, change.environmentId, async (client, environment) => {
      if (!applied.ok) {
        const { error } = applied;
        if (error instanceof StructuralApplyOutcomeUnknownError) {
          await markRecoveryRequired(client, environment, change, error);
          return;
        }
        if (error instanceof PreviewOutdatedError) {
          await previewAgain(client, boss, environment, change, error.message);
          return;
        }
        await recordMarkerConflict(client, execution, error);
        // A failed apply may have written some of its settings before it stopped.
        if (!(error instanceof StructuralApplyReconciliationError || error instanceof ServiceRolloutIncompleteError ||
            error instanceof ConfirmationRequiredError)) await rememberAttemptedApply(client, change);
        await finish(client, environment, change, {
          errorMessage: executionError(error),
          structuralApplyCompleted: error instanceof StructuralApplyReconciliationError || error instanceof ServiceRolloutIncompleteError,
        }, phase);
        if (error instanceof ServiceRolloutIncompleteError) await recordServiceTraffic(client, environment, change, error.results);
        return;
      }
      const { nativeName, serviceRollouts } = applied.value;
      const consoleUrl = await applyConsoleUrl(client, execution, change, nativeName);
      await finish(client, environment, change, { consoleUrl }, phase);
      await recordServiceTraffic(client, environment, change, serviceRollouts ?? []);
      await firstDeployOrBlueprintSetup(client, boss, environment, change);
    });
    return false;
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

/**
 * After a successful change: a Blueprint launch that waits for its database setup gets it queued,
 * and a first image of its main service waits until the setup has connected the service: only the
 * setup's follow-up change deploys it (blueprint-setup-records.ts), also when the launch's change
 * failed and the service was saved again. Any other first image is deployed now.
 */
async function firstDeployOrBlueprintSetup(client: PoolClient, boss: PgBoss, environment: TargetEnvironment, change: ChangeRow) {
  const imageWaits = await queueBlueprintSetupAfterApply(client, boss, change.organizationId, environment.id, change.resourceId, change.id);
  if (change.hasFirstDeploy && !imageWaits) {
    await queueProvisionedFirstDeployment(client, boss, change.organizationId, environment, change.id, change.resourceId);
  }
}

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

/** How many times a plan Google was too busy to read for is made again, and how long it waits before each. */
export const PLAN_BUSY_RETRIES = 3;
export const PLAN_BUSY_WAIT_SECONDS = 60;

function executionError(error: unknown) {
  return error instanceof Error && error.message ? error.message : 'OpenTofu execution failed.';
}
