// Tearing an environment down with OpenTofu: the destroy plan, its checks and its apply, and the
// runtime roles and Cloud SQL deletions that go with it.
import { OpenTofuRunnerBase, type TeardownPlan } from './opentofu-runner-base';
import { releaseStateLockByHand } from '@soldeck/gcp/tofu-state-lock';
import { teardownNetworkDelay } from './tofu-command';
import { deletionProtectionTeardownRefusal } from '../../../packages/core/src/database-deletion';
import {
  type ApplyCheckpoint,
  assertBackendUnlocked,
  hasLiveExecutorLease,
  managedTofuResources,
  parseTofuPlanView,
  readBackendStateVersion,
  RemainingChangesError,
  verifyInterruptedApply,
} from '@soldeck/gcp/structural-apply-recovery';
import {
  environmentBackendLockKey,
  type EnvironmentDestroyContext,
  type OpenTofuEnvironment,
  PreviewOutdatedError,
  TEARDOWN_GOOGLE_BUSY_RETRIES,
  TEARDOWN_GOOGLE_BUSY_WAIT_MS,
  type TeardownSavedPlan,
  unavailableReadMessage,
} from '@soldeck/core';
import {
  type PlanMetadata,
  assertSavedPlanStateCurrent,
  loadRecoveryPlanBundle,
  loadSavedPlanBundle,
  planFile,
  statePrefix,
  varsFile,
} from '@soldeck/gcp/structural-plan-bundle';
import {
  RecordsBucketMissingError,
} from './state-location';
import {
  assertInstallMarkerAllows,
} from './install-marker';
import { assertNoLockedBucketDeletion, assertSqlDeletionAllowed, liftedProtectionLine } from './opentofu-plan-checks';
import { countTeardownBucketFiles, describeTeardown, plannedBucketDeletions } from './teardown-preview';

/** Databases of the teardown Soldeck never recorded as applied (see `assertSqlDeletionAllowed`). */
function neverAppliedDatabases(context: Readonly<EnvironmentDestroyContext>): Set<string> {
  return new Set(context.managedResources.flatMap(resource =>
    resource.resourceType === 'database' && resource.applied === false ? [resource.name] : []));
}
import {
  changedSincePreview,
} from './outside-changes';
import {
  deleteCloudSqlInstances,
  plannedSqlDeletions,
  requireDeletionChoices,
  stateSqlInstances,
} from './cloud-sql-instance-deletion';
import { join } from 'node:path';
import { leaseTimestamps, startApplyExecutorHeartbeat } from './opentofu-apply-lease';
import {
  legacyEnvironmentRuntimeServiceAccountEmail,
  readOwnedCloudSqlIamMembers,
  readOwnedRuntimeBindings,
  workloadRuntimeServiceAccountEmail,
  writeOwnedCloudSqlIamMembers,
} from '@soldeck/gcp/runtime-iam-reconciler';
import { publishBundle } from './opentofu-saved-plan';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  removeServiceNetworkingPeerings,
  stateConnectionNetworks,
} from './service-networking-peering';
import { structuralPlanKey } from '@soldeck/gcp/structural-artifact-store';
import { sleepWithSignal } from './structural-transient-retry';

export abstract class OpenTofuDestroyRunner extends OpenTofuRunnerBase {

  /**
   * Runs one IAM step of a teardown (revoking roles, reading the project policy). When Google was too
   * busy to answer, also after the request's own short retries (a per-minute quota, HTTP 429), the step
   * waits a minute and runs again, `TEARDOWN_GOOGLE_BUSY_RETRIES` times, before the teardown stops. Each
   * step reads the policy afresh and writes with its etag, so running it again is safe. The step runs
   * inside a started destroy, where running the whole job again is refused, so it waits here.
   */
  private async whileGoogleBusy(step: () => Promise<unknown>, signal?: AbortSignal) {
    for (let waited = 0; ; waited += 1) {
      try {
        await step();
        return;
      } catch (error) {
        if (!unavailableReadMessage(error) || waited >= TEARDOWN_GOOGLE_BUSY_RETRIES) throw error;
        signal?.throwIfAborted();
        await (this.options.sleep ?? sleepWithSignal)(TEARDOWN_GOOGLE_BUSY_WAIT_MS, signal);
      }
    }
  }

  private destroyPlanScope(context: Readonly<EnvironmentDestroyContext>): OpenTofuEnvironment {
    return { ...context, changeId: context.teardownId, resourceId: context.teardownId, action: 'destroy' };
  }

  private async destroyRuntimeBindings(context: Readonly<EnvironmentDestroyContext>) {
    if (this.options.execute && !this.options.reconcileRuntimeIam) return [];
    const bindings = await readOwnedRuntimeBindings(await this.store(context), context, this.options.planDirectory);
    return [...new Set(bindings.map(binding => `${binding.role} ${binding.member}`))].sort();
  }

  async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>): Promise<TeardownSavedPlan> {
    context.signal?.throwIfAborted();
    refuseDeletionProtected(context);
    const environment = this.destroyPlanScope(context);
    // A destroy preview that waits for approval never creates the records bucket.
    const { store, bucket } = await this.location(context, { create: context.mayCreateRecordsBucket !== false }).catch(error => {
      if (!(error instanceof RecordsBucketMissingError)) throw error;
      throw new Error(`Soldeck has no records bucket in ${error.projectId} yet, so no change in this Environment has reached ` +
        'Google Cloud and there is nothing of Soldeck\'s there to tear down. Delete the Environment instead.');
    });
    const backend = statePrefix(context);
    await assertInstallMarkerAllows(store, context, context.confirmedOverrides);
    return this.run(environment, this.moduleDirectory, [], async (cwd, run, token) => {
      await assertBackendUnlocked(store, backend, { installId: context.installId });
      const plannedState = await readBackendStateVersion(store, backend);
      await run(['plan', '-destroy', '-input=false', '-lock-timeout=60s', '-out=' + planFile]);
      const view = await run(['show', '-json', planFile]);
      const approved = parseTofuPlanView(view);
      const lifted = assertSqlDeletionAllowed(approved, true, false, neverAppliedDatabases(context));
      assertNoLockedBucketDeletion(approved, true);
      const changes = (approved.resource_changes ?? []).filter(resource => resource.mode === 'managed');
      if (managedTofuResources(approved.planned_values?.root_module).length ||
          changes.some(resource => !['no-op', 'delete'].includes(resource.change.actions.join(',')))) {
        throw new Error('The saved Environment teardown plan contains a non-destroy operation.');
      }
      const deletions = changes.filter(resource => resource.change.actions.includes('delete'));
      const sqlPreview = this.sqlDeletionPreview(plannedSqlDeletions(approved), context.databaseDeletions);
      const iamMembers = await this.destroyIamMembers(context);
      const runtimeBindings = await this.destroyRuntimeBindings(context);
      // Each bucket with the number of files in it now, read as the signed-in account (not with an injected executor).
      const buckets = plannedBucketDeletions(deletions);
      const bucketFiles = this.options.execute || !buckets.length ? undefined
        : await countTeardownBucketFiles(context.projectId, token, buckets, { signal: context.signal });
      const preview = describeTeardown({
        environmentName: context.environmentName, deletions, view: approved, managedResources: context.managedResources,
        bucketFiles, runtimeBindingCount: runtimeBindings.length, removesSqlSignIn: Boolean(this.reconcileIamUser) && iamMembers.length > 0,
        notes: lifted.map(liftedProtectionLine),
      }) + sqlPreview;
      const planRef = randomUUID();
      const prefix = structuralPlanKey(environment, planRef);
      const variables = await readFile(join(cwd, varsFile));
      await assertSavedPlanStateCurrent(store, backend, plannedState, { installId: context.installId });
      const planDigest = await publishBundle(store, prefix, environment, bucket, cwd, variables, view, {
        plannedState, nativeName: context.environmentName, externalDatabaseBindings: [],
        desiredRuntimeSqlBindings: [], desiredRuntimeSqlUsers: [], desiredCloudSqlIamMembers: [],
        allWorkloadMembers: [], legacyRuntimeMember: '', disks: [], teardown: { preview, iamMembers, runtimeBindings },
        plannedAt: new Date(this.now()).toISOString(),
      });
      const bundle = await loadSavedPlanBundle(store, prefix, environment, bucket);
      if (bundle.digest !== planDigest) throw new Error('Saved destroy plan failed integrity verification.');
      return { planRef, planDigest, preview };
    }, context.signal);
  }

  private async loadDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    context.signal?.throwIfAborted();
    const environment = this.destroyPlanScope(context);
    const { store, bucket } = await this.location(context);
    const result = await loadRecoveryPlanBundle(store, bucket, environment, plan.planRef);
    const scope = result.bundle.metadata.teardown;
    if (result.bundle.digest !== plan.planDigest || !scope) {
      throw new Error('Saved destroy plan failed integrity verification.');
    }
    return { ...result, scope, environment };
  }

  async verifyEnvironmentDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    const saved = await this.loadDestroyPlan(context, plan);
    if (saved.checkpoint) throw new Error('Destruction already started with this saved plan. Recovery is required.');
    await assertSavedPlanStateCurrent(await this.store(context), statePrefix(context), saved.bundle.metadata.plannedState, { installId: context.installId });
    // A destroy preview that waited is checked against Google Cloud first, as a change is (see assertPreviewCurrent).
    const reason = await this.outdatedReason(saved.bundle.metadata.plannedAt, async () =>
      this.run(saved.environment, saved.bundle.files, null, async (_cwd, run) => {
        const recheck = 'recheck.tfplan';
        await run(['plan', '-destroy', '-input=false', '-lock-timeout=60s', '-out=' + recheck]);
        return changedSincePreview(saved.bundle.approved, parseTofuPlanView(await run(['show', '-json', recheck])));
      }, context.signal), 'destroy preview', 'destroyed');
    if (reason) throw new PreviewOutdatedError(reason);
  }

  private async applyDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    const store = await this.store(context);
    await assertInstallMarkerAllows(store, context, context.confirmedOverrides);
    const backend = statePrefix(context);
    const saved = await this.loadDestroyPlan(context, plan);
    if (saved.checkpoint) throw new Error('Destruction already started with this saved plan. Recovery is required.');
    const sqlDeletions = plannedSqlDeletions(saved.bundle.approved);
    const sqlChoices = sqlDeletions.primaries.length
      ? requireDeletionChoices(sqlDeletions.primaries, context.databaseDeletions) : null;
    await assertSavedPlanStateCurrent(store, backend, saved.bundle.metadata.plannedState, { installId: context.installId });
    await this.run(saved.environment, saved.bundle.files, null, async (_cwd, run, token) => {
      await this.assertDestroyIamScope(context, saved.scope);
      const preApplyState = await assertSavedPlanStateCurrent(store, backend, saved.bundle.metadata.plannedState, { installId: context.installId });
      context.signal?.throwIfAborted();
      const started: ApplyCheckpoint = {
        phase: 'apply_started', planDigest: plan.planDigest, changeId: context.teardownId, runId: randomUUID(),
        preApplyState, executorStatus: 'running', ...leaseTimestamps(this.executorLeaseDurationMs),
      };
      await saved.write(started);
      const heartbeat = startApplyExecutorHeartbeat(saved, started.runId, this.executorLeaseDurationMs, this.executorHeartbeatIntervalMs);
      const signal = context.signal ? AbortSignal.any([context.signal, heartbeat.signal]) : heartbeat.signal;
      const finished: ApplyCheckpoint = { ...started, executorStatus: 'finished' };
      try {
        await assertSavedPlanStateCurrent(store, backend, preApplyState, { installId: context.installId });
        signal.throwIfAborted();
        await this.whileGoogleBusy(() => this.reconcileRoles(context, [], true), signal);
        signal.throwIfAborted();
        if (this.reconcileIamUser && saved.scope.iamMembers.length) {
          const reconcileIamUser = this.reconcileIamUser;
          await writeOwnedCloudSqlIamMembers(store, context, saved.scope.iamMembers, this.options.planDirectory);
          signal.throwIfAborted();
          await this.whileGoogleBusy(() => reconcileIamUser(context, [], saved.scope.iamMembers, { revokeOnly: true }), signal);
        }
        await assertSavedPlanStateCurrent(store, backend, preApplyState, { installId: context.installId });
        const launch = await heartbeat.renew();
        signal.throwIfAborted();
        if (!hasLiveExecutorLease(launch)) throw new Error('The executor lease expired before OpenTofu could start.');
        if (sqlChoices || this.connectionRemovals(saved.bundle.approved).length) {
          await this.applyAfterSqlDeletion(context.projectId, run, token, saved.bundle.approved, sqlDeletions, sqlChoices ?? new Map(), signal, true);
        } else {
          await run(['apply', '-input=false', '-lock-timeout=60s', planFile], signal);
        }
        signal.throwIfAborted();
      } catch (caught) {
        // Applying the saved destroy plan fails like `tofu destroy` when Google still holds network pieces: said plainly.
        const error = teardownNetworkDelay(caught) ?? caught;
        await heartbeat.stop();
        await saved.write({ ...finished, phase: 'apply_outcome_unknown',
          recoveryReason: error instanceof Error ? error.message : 'OpenTofu destroy apply did not complete.' });
        throw error;
      } finally {
        await heartbeat.stop();
      }
      signal.throwIfAborted();
      await this.recordApplied(plan.planRef, finished, async checkpoint => { await saved.write(checkpoint); });
      await this.finishDestroyIam(context, saved.scope.iamMembers);
      await saved.write({ ...finished, phase: 'complete' });
    }, context.signal);
    return this.destroyResult(context);
  }

  /** Releases the lock on this environment's records the user confirmed in the app, by exactly its lock ID. */
  async releaseRecordsLock(context: Readonly<EnvironmentDestroyContext>, lockId: string) {
    const store = await this.store(context);
    await releaseStateLockByHand(store, environmentBackendLockKey(statePrefix(context)), lockId);
  }

  async reconcileEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    const recovery = (reason: string) => ({ outcome: 'recovery_required' as const, reason });
    const saved = await this.loadDestroyPlan(context, plan).catch(error => {
      context.signal?.throwIfAborted();
      return recovery(error instanceof Error ? error.message : 'The saved destroy plan could not be verified.');
    });
    if ('outcome' in saved) return saved;
    const checkpoint = saved.checkpoint;
    if (!checkpoint || hasLiveExecutorLease(checkpoint)) {
      return recovery('A finished executor could not be established for this destroy plan.');
    }
    const hasReceipt = checkpoint.phase === 'applied' || checkpoint.phase === 'complete';
    const reason = await verifyInterruptedApply(await this.store(context), statePrefix(context), checkpoint,
      saved.bundle.approved, () => this.run(saved.environment, saved.bundle.files, null, async (_cwd, run) => {
        const persistedState = JSON.parse(await run(['show', '-json']));
        if (!/^1\.[0-9]+$/.test(persistedState?.format_version)) throw new Error('Invalid backend state view.');
        const verification = 'verify-destroy.tfplan';
        // No -detailed-exitcode: with it OpenTofu exits with 2 when resources remain, which reads as a
        // failed command; what remains is read from the saved plan instead.
        await run(['plan', '-destroy', '-input=false', '-lock-timeout=0s', '-out=' + verification]);
        const verified = parseTofuPlanView(await run(['show', '-json', verification]));
        const remaining = verified.resource_changes?.filter(resource => resource.mode === 'managed' && resource.change.actions.join(',') !== 'no-op') ?? [];
        if (remaining.length) {
          throw new RemainingChangesError(remaining, `The check after the teardown found resources remaining: the teardown has not deleted ${remaining.length === 1 ? 'one resource' : `${remaining.length} resources`} yet. `
            + 'Choose "Prepare teardown again" to make a new teardown preview of what is left.');
        }
        return { persistedState, refreshedState: verified.prior_state ?? {} };
      }, context.signal), !hasReceipt, hasReceipt, context.installId);
    context.signal?.throwIfAborted();
    if (reason) return recovery(reason);
    if (checkpoint.phase !== 'complete') {
      await this.assertDestroyIamScope(context, saved.scope, true);
      await this.finishDestroyIam(context, saved.scope.iamMembers);
      await saved.write({ ...checkpoint, executorStatus: 'finished', phase: 'complete' });
    }
    return { outcome: 'applied' as const };
  }

  private async assertDestroyIamScope(
    context: Readonly<EnvironmentDestroyContext>, scope: NonNullable<PlanMetadata['teardown']>, allowRevoked = false,
  ) {
    const matches = (current: string[], approved: string[]) =>
      current.every(entry => approved.includes(entry)) && (allowRevoked || current.length === approved.length);
    if (!matches(await this.destroyIamMembers(context), scope.iamMembers) ||
        !matches(await this.destroyRuntimeBindings(context), scope.runtimeBindings)) {
      throw new Error('Environment IAM cleanup scope changed since planning. Create a fresh plan.');
    }
  }

  private async finishDestroyIam(context: Readonly<EnvironmentDestroyContext>, ownedToRevoke: string[]) {
    context.signal?.throwIfAborted();
    await this.whileGoogleBusy(() => this.reconcileRoles(context, [], false), context.signal);
    const reconcileIamUser = this.reconcileIamUser;
    if (reconcileIamUser) {
      await this.whileGoogleBusy(() => reconcileIamUser(context, [], ownedToRevoke), context.signal);
      await writeOwnedCloudSqlIamMembers(await this.store(context), context, [], this.options.planDirectory);
    }
  }

  private async destroyIamMembers(context: Readonly<EnvironmentDestroyContext>) {
    const store = await this.store(context);
    const previouslyOwned = this.reconcileIamUser
      ? await readOwnedCloudSqlIamMembers(store, context, this.options.planDirectory)
      : [];
    const fromContext = context.managedResources
      .filter(r => r.resourceType === 'service' || r.resourceType === 'job')
      .map(r => `serviceAccount:${workloadRuntimeServiceAccountEmail(
        context.organizationId,
        context.environmentId,
        r.resourceType as 'service' | 'job',
        r.id,
        context.projectId,
      )}`);
    const legacyMember = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail(
      context.organizationId,
      context.environmentId,
      context.projectId,
    )}`;
    return [...new Set([...previouslyOwned, ...fromContext, legacyMember])].sort();
  }

  async destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: TeardownPlan) {
    if (plan) return this.applyDestroyPlan(context, plan);
    context.signal?.throwIfAborted();
    refuseDeletionProtected(context);
    const store = await this.store(context);
    await assertInstallMarkerAllows(store, context, context.confirmedOverrides);
    const ownedToRevoke = await this.destroyIamMembers(context);
    // Retain owned members durably and revoke active/deleted bindings BEFORE destroying SAs.
    await this.run(context, this.moduleDirectory, [], async (_cwd, run, token) => {
      const state = await run(['show', '-json']);
      let lifted: string[] = [];
      if (state.trim() || !this.options.execute) {
        lifted = assertSqlDeletionAllowed(JSON.parse(state), false, false, neverAppliedDatabases(context));
        assertNoLockedBucketDeletion(JSON.parse(state), false);
      }
      const sqlInstances = state.trim() ? stateSqlInstances(JSON.parse(state)) : { primaries: [], replicas: [] };
      const sqlChoices = sqlInstances.primaries.length
        ? requireDeletionChoices(sqlInstances.primaries, context.databaseDeletions) : null;
      await this.whileGoogleBusy(() => this.reconcileRoles(context, [], true), context.signal);
      const reconcileIamUser = this.reconcileIamUser;
      if (reconcileIamUser && ownedToRevoke.length > 0) {
        await writeOwnedCloudSqlIamMembers(store, context, ownedToRevoke, this.options.planDirectory);
        await this.whileGoogleBusy(() => reconcileIamUser(context, [], ownedToRevoke, { revokeOnly: true }), context.signal);
      }
      context.signal?.throwIfAborted();
      if (sqlChoices) {
        // `tofu destroy` refreshes first, so it finds these instances gone and destroys the rest.
        await deleteCloudSqlInstances({
          projectId: context.projectId, deletions: sqlInstances, choices: sqlChoices, http: this.cloudSqlClient(token),
          signal: context.signal, sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
          unprotect: new Set(lifted),
        });
      }
      // Google refuses to delete a private service connection for a while after its database is gone.
      const networks = state.trim() && this.canCallGoogleDirectly() ? stateConnectionNetworks(JSON.parse(state)) : [];
      if (networks.length) {
        await removeServiceNetworkingPeerings({
          projectId: context.projectId, networks, http: this.cloudSqlClient(token), signal: context.signal,
          sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
        });
      }
      await run(['destroy', '-auto-approve', '-input=false', '-lock-timeout=60s']);
    }, context.signal);
    context.signal?.throwIfAborted();
    const reconcileIamUser = this.reconcileIamUser;
    if (reconcileIamUser) {
      // Verify and revoke any remaining active or deleted-principal bindings before clearing the ledger.
      await this.whileGoogleBusy(() => reconcileIamUser(context, [], ownedToRevoke), context.signal);
      await writeOwnedCloudSqlIamMembers(store, context, [], this.options.planDirectory);
    }
    return this.destroyResult(context);
  }
}

/** A database with deletion protection on cannot be deleted: the teardown says which and what to do. */
function refuseDeletionProtected(context: Readonly<EnvironmentDestroyContext>) {
  const names = context.managedResources
    .filter(resource => resource.resourceType === 'database' && resource.spec.deletionProtection === true)
    .map(resource => String(resource.spec.name));
  if (names.length) throw new Error(deletionProtectionTeardownRefusal(names));
}
