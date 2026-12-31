import {
  checkKeptRevisionNames,
  checkStructuralServiceTraffic,
  revisionNameOnlyServices,
  describeServiceRollout,
  pinServicesBeforeApply,
  planServiceRollouts,
  rollOutServiceSettings,
  type RolloutContext,
} from '@soldeck/gcp/structural-service-traffic';
import { ServiceRolloutIncompleteError, type ServiceRolloutResult } from '../../../packages/core/src/managed-resources';
import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  explainRefusedApply,
  isDefinitiveRefusal,
  isTransientSchedulerFailure,
  OpenTofuCommandError,
  pendingChanges,
  retryTransientApply,
  sleepWithSignal,
  type TransientRetryOutcome,
} from './structural-transient-retry';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  describePlanCosts,
  environmentBackendLockKey,
  PreviewOutdatedError,
  StructuralApplyReconciliationError,
  StructuralRecoveryConflictError,
  type EnvironmentDestroyPort,
  type OpenTofuEnvironment,
  type OpenTofuExecutionPort,
  type OpenTofuPlan,
  type PlannedResource,
  type StructuralRecoveryCommand,
  type StructuralRecoveryResult,
  type StructuralStateVersion,
} from '@soldeck/core';
import { changedSincePreview, describeOutsideChanges, describeUnfinishedChanges, withoutOwnFirewallDrift, type PlanViewWithDrift } from './outside-changes';
import { planNameMap } from './plan-names';
import { describeServiceChanges, keepOutsideServiceEnv, type LiveEnvVar } from './service-env';
import {
  bucketsNeedingLiveRules, describeKeptSettings, dropUnsafeKeptRules, keepOutsideSettings, liveByAddress, resolveKeptRuleZeros, sameKept,
  storedServiceEnv, type LiveLifecycleRule,
} from './outside-settings';
import {
  copyPrivateFile,
  createPrivateWorkFolder,
  initTofuSession,
  removePrivateFile,
  removeWorkFolder,
  writePrivateFile,
} from './tofu-command';
import type { TofuStateLockStore } from '@soldeck/gcp/tofu-state-lock';
import { lockFileOfPlan } from './tofu-provider-cache';
import { assertInstallMarkerAllows, refreshInstallMarker } from './install-marker';
import {
  computeDesiredCloudSqlIamMembers,
  readOwnedCloudSqlIamMembers,
  writeOwnedCloudSqlIamMembers,
} from '@soldeck/gcp/runtime-iam-reconciler';

import {
  cloudSqlRuntimeUserPort,
  computeDesiredRuntimeSqlUsers,
  reconcileRuntimeSqlUsers,
} from '@soldeck/gcp/runtime-sql-user-reconciler';
import { ArtifactConflictError, structuralPlanKey } from '@soldeck/gcp/structural-artifact-store';
import {
  assertBackendUnlocked,
  hasLiveExecutorLease,
  openApplyJournal,
  parseTofuPlanView,
  readBackendState,
  readBackendStateVersion,
  sameStateVersion,
  executorProvablyStopped,
  RemainingChangesError,
  stateHasAdvanced,
  unknownApply,
  verifyInterruptedApply,
  type ApplyCheckpoint,
  type TofuPlanView,
} from '@soldeck/gcp/structural-apply-recovery';
import { releaseStateLockByHand, StateLockReleaseError } from '@soldeck/gcp/tofu-state-lock';
import { bucketDeletionFilesLine, plannedBucketDeletions } from './teardown-preview';
import {
  adoptLostCreates, attemptedCreate, attemptedNames, describeLostCreates, refusedAsExisting, type CreateWindow, type ImportBlockFile,
  type LostCreateContext, type LostCreates,
} from './opentofu-lost-creates';

const importBlock = (cwd: string, file = join(cwd, 'soldeck-lost-create.tf')): ImportBlockFile =>
  ({ write: text => writePrivateFile(file, text), remove: () => removePrivateFile(file) });
import {
  approvedVarsFile,
  assertSavedPlanStateCurrent,
  loadRecoveryPlanBundle,
  loadSavedPlanBundle,
  lockFile,
  moduleFiles,
  planFile,
  plannedDiskSizes,
  statePrefix,
  varsFile,
  verifySavedPlanBundle,
  type PlanMetadata,
  type PlannedDisk,
} from '@soldeck/gcp/structural-plan-bundle';
import { RecordsBucketMissingError, type StateLocationResolver } from './state-location';
import {
  CloudSqlDeletionRefusedError,
  plannedSqlDeletions,
  requireDeletionChoices,
} from './cloud-sql-instance-deletion';
import type { RunCommand, Target } from './opentofu-runner-base';
import { OpenTofuDestroyRunner } from './opentofu-destroy-runner';
import {
  apisOffForExistingResources, apisToTurnOnNote, apisTurnedOnNote, previewWithoutReadingNote, recordsBucketSetupPlan, requiredApisForResources,
} from './opentofu-google-apis';
import { buildOpenTofuVariables, computeDesiredRuntimeSqlBindings, preserveDatabaseDiskGrowth, variablesWithState } from './opentofu-variables';
import {
  assertNoLockedBucketDeletion,
  assertNoStoppedDatabaseUpdate,
  assertNoWorkloadOrBucketReplacement,
  assertSqlDeletionAllowed,
  confirmedProtectionLifts,
  liftedProtectionLines,
  collapseInstallLabelOnlyUpdates,
  parseOpenTofuPlan,
} from './opentofu-plan-checks';
import { assertModuleLockFile, publishBundle } from './opentofu-saved-plan';
import { leaseTimestamps, startApplyExecutorHeartbeat } from './opentofu-apply-lease';

import { describeRemainingParts, describeResourceChange, leftoverDatabases, type PlannedChange } from './opentofu-change-descriptions';

export class GcpOpenTofuStructuralAdapter extends OpenTofuDestroyRunner implements OpenTofuExecutionPort, EnvironmentDestroyPort {

  async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan> {
    const externalDatabaseBindings = await this.resolveExternalBindings(environment);
    environment = { ...environment, externalDatabaseBindings };
    const nativeName = resources.find(resource => resource.id === environment.resourceId)?.spec.name;
    if (!nativeName && environment.action !== 'destroy') throw new Error('Resource is missing from the desired plan.');
    // Lines the operation log must show for changes made on the way (APIs turned on, state bucket created),
    // or, for a preview that waits for approval, for the changes applying it will make.
    const setupNotes: string[] = [];
    // A preview that waits for approval changes nothing in Google Cloud: it only reads which APIs are
    // off and names them. They are recorded in the saved plan and turned on when it is applied.
    const previewOnly = environment.previewOnly === true;
    let apisToTurnOn: string[] = [];
    // APIs that are off while resources this environment already has need them: OpenTofu cannot read
    // those resources, so the preview is made without reading (-refresh=false) and checked again at apply.
    let previewedWithoutReading: string[] = [];
    const applied = environment.appliedDatabaseWorkloads ?? [];
    // Every change plans the whole environment, also one that deletes a single resource (`destroy`):
    // OpenTofu reads every resource it manages, the one being deleted included.
    const read = environment.action === 'destroy'
      ? [...resources, ...applied.filter(resource => resource.id === environment.resourceId)] : resources;
    if (previewOnly ? this.listMissingApis : this.checkApis) {
      const requiredApis = requiredApisForResources(read);
      if (requiredApis.length > 0) {
        const token = await this.accessToken(environment.projectId);
        if (previewOnly) {
          apisToTurnOn = [...await this.listMissingApis!(environment.projectId, requiredApis, token)];
          setupNotes.push(...apisToTurnOnNote(environment.projectId, apisToTurnOn));
          previewedWithoutReading = apisOffForExistingResources(applied, apisToTurnOn);
          if (previewedWithoutReading.length) setupNotes.push(previewWithoutReadingNote(environment.projectId, previewedWithoutReading));
        } else {
          const turnedOn = await this.checkApis!(environment.projectId, requiredApis, token);
          setupNotes.push(...apisTurnedOnNote(environment.projectId, turnedOn ?? []));
        }
      }
    }
    let location: Awaited<ReturnType<StateLocationResolver>>;
    try {
      location = await this.location(environment, { create: environment.mayCreateRecordsBucket !== false });
    } catch (error) {
      if (!(error instanceof RecordsBucketMissingError)) throw error;
      return { ...recordsBucketSetupPlan(error, apisToTurnOn), outsideChanges: undefined };
    }
    // Live disk sizes: the plan keeps disks that grew on their own, and the cost lines compare at these sizes.
    const liveDiskSizes = new Map<string, number>();
    // With the Cloud SQL Admin API off there is no instance to read; it is turned on when the change is applied.
    if (this.readDiskSize && !apisToTurnOn.includes('sqladmin.googleapis.com') &&
        resources.some(resource => resource.resourceType === 'database')) {
      const token = await this.accessToken(environment.projectId);
      const sizes = liveDiskSizes;
      for (const resource of resources) {
        if (resource.resourceType !== 'database') continue;
        const size = await this.readDiskSize(environment.projectId, String(resource.spec.name), token);
        if (size !== null) sizes.set(resource.id, size);
        for (const replica of resource.spec.readReplicas ?? []) {
          const replicaSize = await this.readDiskSize(environment.projectId, replica.name, token);
          if (replicaSize !== null) sizes.set(`${resource.id}/${replica.name}`, replicaSize);
        }
      }
      resources = preserveDatabaseDiskGrowth(resources, sizes);
    }
    // What makes a setting Soldeck's: the last applied specs, and those of later applies that did not finish.
    const owned = [...applied, ...environment.attemptedSpecs ?? []];
    // Variables set outside Soldeck are read first and passed back unchanged (service-env.ts).
    // With the Cloud Run API off there is no service to read.
    if (this.readServiceEnv && !apisToTurnOn.includes('run.googleapis.com') &&
        resources.some(resource => resource.resourceType === 'service')) {
      const token = await this.accessToken(environment.projectId);
      const live = new Map<string, LiveEnvVar[]>();
      for (const resource of resources) {
        if (resource.resourceType !== 'service') continue;
        const variables = await this.readServiceEnv(environment.projectId, environment.region, resource.spec.name, token);
        if (variables) live.set(resource.id, variables);
      }
      resources = keepOutsideServiceEnv(resources, owned, live);
    }
    const { store, bucket, createdNote } = location;
    if (createdNote) setupNotes.push(createdNote);
    const backend = statePrefix(environment);
    await assertInstallMarkerAllows(store, environment, environment.confirmedOverrides);
    return this.run(environment, this.moduleDirectory, resources, async (cwd, run, token) => {
      await assertBackendUnlocked(store, backend, { installId: environment.installId });
      let { version: plannedState, values: stored } = await readBackendState(store, backend);
      const variablesOf = variablesWithState(environment, stored); // A private network it has stays until teardown.
      const planArgs = ['plan', '-json', '-input=false', '-lock-timeout=60s', ...(previewedWithoutReading.length ? ['-refresh=false'] : []), '-out=' + planFile];
      // With the Cloud Run API off the live variables of a Service cannot be read (above): the ones
      // kept at Soldeck's last apply are taken from the stored state instead, so they are not removed.
      const base = this.readServiceEnv && apisToTurnOn.includes('run.googleapis.com')
        ? keepOutsideServiceEnv(resources, owned, storedServiceEnv(stored, resources)) : resources;
      // Variables, database flags and lifecycle rules set outside Soldeck on Jobs, Databases and Buckets
      // are passed back (outside-settings.ts). The first plan gets what Soldeck's last apply kept (from
      // the stored state); it is planned again only when the live values it read differ.
      // OpenTofu's state cannot tell a lifecycle condition that is 0 from one that is not set; Cloud
      // Storage's answer settles it before a kept rule is written back (resolveKeptRuleZeros). Read once per bucket.
      const liveRules = new Map<string, LiveLifecycleRule[]>();
      // The same array back when nothing needs settling, so an unchanged plan is not written again.
      const settleZeros = async <T extends readonly PlannedResource[]>(set: T, strict: boolean): Promise<T | PlannedResource[]> => {
        const needed = bucketsNeedingLiveRules(set);
        if (!this.readBucketLifecycle || !needed.size) return set;
        for (const [id, name] of needed) {
          if (liveRules.has(id)) continue;
          const rules = await this.readBucketLifecycle(environment.projectId, name, token);
          if (rules) liveRules.set(id, rules);
        }
        return resolveKeptRuleZeros(set, liveRules, strict);
      };
      let planned = await settleZeros(keepOutsideSettings(stored, base, owned) ?? base, false);
      // A service whose plan would only clear its deployed revision's name keeps that name: planned
      // again, it has no change, so Cloud Run makes no new, identical revision.
      let keptNames = new Map<string, string>();
      let written: readonly PlannedResource[] | null = variablesOf.keepsNetwork ? null : resources;
      const plan = async () => {
        if (planned !== written || keptNames.size) {
          written = planned;
          const variables = variablesOf(planned) as { services?: Record<string, Record<string, unknown>> };
          for (const [key, name] of keptNames) if (variables.services?.[key]) variables.services[key].revision = name;
          await writePrivateFile(join(cwd, varsFile), JSON.stringify(variables));
        }
        const stdout = await run(planArgs);
        const view = await run(['show', '-json', planFile]);
        return { stdout, view, parsed: parseTofuPlanView(view) };
      };
      // The plan of what each unfinished change tried (outside-changes.ts, describeUnfinishedChanges):
      // the same plan, with the settings an apply that did not finish tried in place of the last
      // successful ones (never for the resource this change is for: it gets the new settings in both).
      // It reads nothing from Google Cloud (-refresh=false) and is saved nowhere. Undefined when no
      // such change is on record; 'unavailable' when it cannot be made.
      const planAttempted = async (planned: readonly PlannedResource[], tried: readonly PlannedResource[], target: string,
        sizes: ReadonlyMap<string, number>): Promise<PlanViewWithDrift | 'unavailable' | undefined> => {
        const last = new Map(tried.filter(resource => resource.id !== target).map(resource => [resource.id, resource]));
        if (!last.size) return undefined;
        const kept = (spec: object) => Object.fromEntries(Object.entries(spec).filter(([key]) => key.startsWith('kept')));
        const withAttempts = [
          ...planned.map(resource => {
            const attempt = last.get(resource.id);
            return attempt && attempt.resourceType === resource.resourceType
              ? { ...attempt, spec: { ...attempt.spec, ...kept(resource.spec) } } as PlannedResource : resource;
          }),
          ...[...last.values()].filter(attempt => !planned.some(resource => resource.id === attempt.id)),
        ];
        try {
          const attemptVars = 'unfinished.tfvars.json';
          await writePrivateFile(join(cwd, attemptVars),
            JSON.stringify(variablesOf(preserveDatabaseDiskGrowth([...withAttempts], new Map(sizes)))));
          await run([...planArgs.filter(arg => !arg.startsWith('-out=') && arg !== '-refresh=false'), '-refresh=false',
            '-var-file=' + attemptVars, '-out=unfinished.tfplan']);
          return parseTofuPlanView(await run(['show', '-json', 'unfinished.tfplan'])) as PlanViewWithDrift;
        } catch {
          return 'unavailable';
        }
      };
      // A resource an earlier apply that did not finish tried to create may be in Google without being
      // in the records (opentofu-lost-creates.ts): it is taken into the records when it is provably this
      // Environment's, so creating it again does not fail and deleting it deletes it in Google too.
      // Only a resource Google made while such an apply ran is taken (`attemptedNames` gives those times).
      const tried = previewedWithoutReading.length ? new Map<string, CreateWindow>()
        : attemptedNames(environment.attemptedSpecs ?? [], applied, environment.attemptWindows ?? []);
      const lost: LostCreates = { adopted: [], foreign: [], unproven: [], unchecked: [] };
      const adopt = async (view: TofuPlanView) => {
        const found = await adoptLostCreates(run, importBlock(cwd), view, this.lostCreateContext(environment, token, attemptedCreate(tried),
          change => describeResourceChange(change, planNameMap(resources, view))));
        for (const key of ['adopted', 'foreign', 'unproven', 'unchecked'] as const) lost[key].push(...found[key]);
        return found.adopted.length > 0;
      };
      // A resource being deleted is not in the plan: it is looked up with the settings its unfinished apply tried.
      const deleting = environment.action === 'destroy' && tried.size
        ? (environment.attemptedSpecs ?? []).filter(resource => resource.id === environment.resourceId).at(-1) : undefined;
      if (deleting) {
        await writePrivateFile(join(cwd, varsFile), JSON.stringify(variablesOf([...resources, deleting])));
        await run([...planArgs.filter(arg => !arg.startsWith('-out=')), '-out=lost-before-delete.tfplan']);
        await adopt(parseTofuPlanView(await run(['show', '-json', 'lost-before-delete.tfplan'])));
        await writePrivateFile(join(cwd, varsFile), JSON.stringify(variablesOf(written ?? resources)));
      }
      let current = await plan();
      if (environment.action !== 'destroy' && tried.size && await adopt(current.parsed)) current = await plan();
      if (lost.adopted.length) ({ version: plannedState, values: stored } = await readBackendState(store, backend));
      if ((lost.foreign.length || lost.unproven.length) && environment.action !== 'destroy') throw new Error(describeLostCreates(lost).join(' '));
      setupNotes.push(...describeLostCreates(lost, environment.action === 'destroy'));
      keptNames = revisionNameOnlyServices(current.parsed);
      // Live values of what the plan updates; what it does not update matches the stored state.
      const live = await settleZeros(keepOutsideSettings(new Map([...stored, ...liveByAddress(current.parsed)]), base, owned) ?? base, true);
      if (keptNames.size || !sameKept(live, planned)) {
        planned = live;
        current = await plan();
      }
      // A kept lifecycle rule whose only condition is zero is not written back (dropUnsafeKeptRules).
      const unsafe = dropUnsafeKeptRules(current.parsed, planned);
      if (unsafe) {
        planned = unsafe.resources;
        current = await plan();
      }
      resources = planned;
      const { stdout, view } = current;
      const approved = withoutOwnFirewallDrift(current.parsed, owned); // Rules a failed apply tried are not outside changes.
      // Named by what the user called them, also a resource this change deletes (last applied, or as OpenTofu has it).
      const named = [...resources, ...environment.appliedDatabaseWorkloads ?? []];
      // Variables by name, and the Service settings changed outside Soldeck: the Service sentences say
      // which variables they name, and the preview lists every other changed variable under the Service.
      const services = describeServiceChanges(approved, resources, applied, environment.attemptedSpecs ?? []);
      const diff = parseOpenTofuPlan(stdout, named, approved, services);
      const planLines = diff.planOutput.split('\n');
      if (planLines.some(line => line.startsWith('-/+ Replace Database '))) {
        throw new Error('This change would replace a Cloud SQL instance. Existing database data cannot be preserved by replacement.');
      }
      assertNoWorkloadOrBucketReplacement(planLines);
      if (environment.protectionTier === 'protected' &&
          planLines.some(line => line.startsWith('- Delete Database '))) {
        throw new Error(
          'Cannot delete a Cloud SQL instance while this Environment is Protected (deletion protection is enabled). ' +
          'Switch the Environment to Standard, save the database settings to disable deletion protection, and retry.',
        );
      }
      const requiresExistingNetwork = externalDatabaseBindings.some(binding => binding.connectionMode === 'private_tcp');
      assertNoStoppedDatabaseUpdate(approved, nativeName);
      diff.planOutput = collapseInstallLabelOnlyUpdates(diff.planOutput, approved, named);
      // Every setting changed outside Soldeck that this plan undoes or removes: the Service sentences
      // first, then every other attribute of every resource (outside-changes.ts).
      const otherOutside = describeOutsideChanges(approved, planNameMap(named, approved), services.covered, services.outsideChanges);
      const outsideChanges = [...services.outsideChanges, ...otherOutside, ...unsafe?.sentences ?? []];
      // What an earlier change that did not finish left in Google Cloud and this plan deletes or sets back.
      const attempted = environment.attemptedSpecs ?? [];
      const attemptedPlan = environment.appliedDatabaseWorkloads
        ? await planAttempted(resources, attempted, environment.resourceId, liveDiskSizes) : undefined;
      const unfinishedChanges = environment.appliedDatabaseWorkloads ? describeUnfinishedChanges(approved,
        planNameMap([...named, ...attempted], approved), {
          planned: new Set(resources.map(resource => resource.id)),
          applied: new Set(applied.map(resource => resource.id)),
          attempted: new Map(attempted.map(resource => [resource.id, resource.resourceType])),
          target: { id: environment.resourceId, destroy: environment.action === 'destroy' },
          covered: services.covered,
          ...(attemptedPlan ? { attemptedPlan } : {}),
        }, outsideChanges) : [];
      diff.planOutput += [...services.lines, ...describeKeptSettings(resources, approved), ...otherOutside, ...unsafe?.sentences ?? [],
        ...unfinishedChanges].map(line => `
${line}`).join('');
      // A Cloud SQL instance is only deleted with a confirmed backup choice; the preview says which.
      diff.planOutput += this.sqlDeletionPreview(plannedSqlDeletions(approved), environment.databaseDeletions);
      await checkStructuralServiceTraffic(approved, environment.projectId, environment.region);
      // A service whose settings change gets a new revision: the preview says what happens to its traffic.
      const serviceRollouts = apisToTurnOn.includes('run.googleapis.com') ? []
        : await planServiceRollouts(approved, environment, this.serviceRollout, token);
      diff.planOutput += serviceRollouts.map(rollout => `
${describeServiceRollout(rollout)}`).join('');
      if (diff.diffSummary.toDestroy > 0 || requiresExistingNetwork ||
          planLines.some(line => /^(- Delete|-\/\+ Replace) Database( |$)/.test(line))) {
        const leftover = leftoverDatabases(environment.appliedDatabaseWorkloads ?? [], environment.attemptedSpecs ?? []);
        const lifted = assertSqlDeletionAllowed(approved, true, requiresExistingNetwork, leftover, confirmedProtectionLifts(environment));
        diff.planOutput += liftedProtectionLines(approved, true, lifted, leftover).map(line => `\n${line}`).join('');
        assertNoLockedBucketDeletion(approved, true);
      }
      const iamPlan = computeDesiredCloudSqlIamMembers(environment, resources);
      const sqlUsers = computeDesiredRuntimeSqlUsers(environment, resources);
      const instances = new Set(resources.flatMap(resource => resource.resourceType === 'database' ? [resource.spec.name] : []));
      const retainedUsers = computeDesiredRuntimeSqlUsers(environment, environment.appliedDatabaseWorkloads ?? [])
        .filter(previous => instances.has(previous.instanceName) &&
          !sqlUsers.some(user => user.instanceName === previous.instanceName && user.name === previous.name));
      if (retainedUsers.length) {
        diff.planOutput += retainedUsers.map(user => `\nRetain Cloud SQL IAM user ${user.name} on ${user.instanceName}.`).join('');
      }
      // What the change does to the fixed monthly charges, and every database whose storage grows without a limit.
      diff.planOutput += describePlanCosts(environment.appliedDatabaseWorkloads ?? [], resources, environment.region, liveDiskSizes)
        .map(line => `\n${line}`).join('');
      // Each bucket the change deletes, with the files in it now: the approval names what goes with it
      // (and counts again when it is approved, managed-resources.ts `confirmChange`).
      const deletedBuckets = plannedBucketDeletions(pendingChanges(approved).filter(change => change.change.actions.includes('delete')));
      if (deletedBuckets.length && this.countBucketFiles) {
        const files = await this.countBucketFiles(environment.projectId, token, deletedBuckets)
          .catch(() => new Map<string, { count: number; more: boolean }>());
        diff.planOutput += deletedBuckets.flatMap(name => {
          const line = bucketDeletionFilesLine(name, files.get(name));
          return line ? [`\n${line}`] : [];
        }).join('');
      }
      if (setupNotes.length) diff.planOutput += setupNotes.map(note => `\n${note}`).join('');
      const planRef = randomUUID();
      const variables = await readFile(join(cwd, varsFile));
      await assertSavedPlanStateCurrent(store, backend, plannedState, { installId: environment.installId });
      await publishBundle(store, structuralPlanKey(environment, planRef), environment,
        bucket, cwd, variables, view, {
        plannedState,
        externalDatabaseBindings,
        desiredRuntimeSqlBindings: computeDesiredRuntimeSqlBindings(environment, resources),
        desiredRuntimeSqlUsers: sqlUsers,
        nativeName: nativeName ?? '',
        desiredCloudSqlIamMembers: iamPlan.desiredMembers,
        allWorkloadMembers: iamPlan.allWorkloadMembers,
        legacyRuntimeMember: iamPlan.legacyMember,
        disks: plannedDiskSizes(approved, variables),
        ...(apisToTurnOn.length ? { apisToTurnOn } : {}),
        ...(previewedWithoutReading.length ? { previewedWithoutReading } : {}),
        ...(serviceRollouts.length ? { serviceRollouts } : {}),
        plannedAt: new Date(this.now()).toISOString(),
      });
      return { planRef, ...diff, ...(outsideChanges.length ? { outsideChanges } : {}),
        ...(unfinishedChanges.length ? { unfinishedChanges } : {}) };
    });
  }

  async verifyPlanBundle(environment: OpenTofuEnvironment, planRef: string): Promise<void> {
    const { store, bucket } = await this.location(environment);
    return verifySavedPlanBundle(store, bucket, environment, planRef);
  }

  async reconcileEnvironment(
    environment: OpenTofuEnvironment, planRef: string, { request, actor }: StructuralRecoveryCommand,
  ): Promise<StructuralRecoveryResult> {
    const { store, bucket } = await this.location(environment);
    const prefix = structuralPlanKey(environment, planRef);
    const recovery = await (request.action === 'abandon_for_replan'
      ? openApplyJournal(store, prefix, planRef, environment.changeId).then(journal => ({ ...journal, bundle: null }))
      : loadRecoveryPlanBundle(store, bucket, environment, planRef)
    ).catch(error => {
      throw new StructuralRecoveryConflictError(error instanceof Error ? error.message :
        'Soldeck could not read the saved change preview or the record of how far it got.', { cause: error });
    });
    const { checkpoint, write, bundle } = recovery;
    if (checkpoint?.phase === 'abandoned') {
      const abandonment = checkpoint.abandonment!;
      if (request.action === 'abandon_for_replan' && actor === abandonment.actor &&
          request.evidenceRef === abandonment.evidenceRef) {
        // A retry can finish the database transaction after the tombstone was written.
        return { outcome: 'abandoned', state: abandonment.state };
      }
      throw new StructuralRecoveryConflictError('This saved OpenTofu plan was abandoned. Create a new plan.');
    }

    if (checkpoint && hasLiveExecutorLease(checkpoint)) {
      throw new StructuralRecoveryConflictError('The OpenTofu executor still holds a live lease.');
    }
    const backend = statePrefix(environment);
    // The user confirmed in the app that nothing works on these records and asked to release exactly
    // the lock they saw: removed only while it is still that lock (`releaseStateLockByHand`).
    if (request.action === 'reverify_and_resume' && request.releaseLockId) {
      try {
        await releaseStateLockByHand(store, environmentBackendLockKey(backend), request.releaseLockId);
      } catch (error) {
        throw new StructuralRecoveryConflictError(error instanceof StateLockReleaseError ? error.message
          : 'Soldeck could not release the lock: the records bucket did not answer. Try again.', { cause: error });
      }
    }
    const inspect = async () => {
      try {
        // A lock a stopped worker of this install left is removed here once that is proven (`provablyAbandoned`).
        await assertBackendUnlocked(store, backend, { installId: environment.installId });
        const version = await readBackendStateVersion(store, backend);
        await assertBackendUnlocked(store, backend, { installId: environment.installId });
        return version;
      } catch (error) {
        throw new StructuralRecoveryConflictError(error instanceof Error ? error.message :
          'The OpenTofu backend could not be inspected.', { cause: error });
      }
    };
    let state = await inspect();
    const assertUnchanged = async () => {
      if (!sameStateVersion(await inspect(), state)) {
        throw new StructuralRecoveryConflictError('Backend state changed during recovery inspection.');
      }
    };
    const record = async (next: ApplyCheckpoint) => {
      try {
        await write(next);
      } catch (error) {
        if (error instanceof ArtifactConflictError) {
          throw new StructuralRecoveryConflictError('The apply checkpoint changed during recovery.', { cause: error });
        }
        throw error;
      }
    };
    const hasApplyReceipt = checkpoint?.phase === 'applied' ||
      checkpoint?.phase === 'sql_users_reconciled' || checkpoint?.phase === 'complete';

    if (request.action === 'abandon_for_replan') {
      if (hasApplyReceipt) {
        throw new StructuralRecoveryConflictError('The saved plan has an apply receipt. Reverify and resume it.');
      }
      // Legacy executors have no lease or final launch fence to rely on.
      const expiredLease = checkpoint?.executorStatus === 'running' && checkpoint.executorLeaseExpiresAt !== undefined;
      if (checkpoint && !expiredLease && checkpoint.executorStatus !== 'pending' && checkpoint.executorStatus !== 'finished' &&
          !stateHasAdvanced(state, checkpoint.preApplyState)) {
        throw new StructuralRecoveryConflictError('The previous OpenTofu executor may still be starting.');
      }
      await assertUnchanged();
      await record({
        ...(checkpoint ?? {
          changeId: environment.changeId, planDigest: null, runId: randomUUID(), preApplyState: state,
        }),
        phase: 'abandoned',
        abandonment: { actor, evidenceRef: request.evidenceRef, state },
      });
      return { outcome: 'abandoned', state };
    }

    if (!bundle || !checkpoint || !state) {
      throw new StructuralRecoveryConflictError('Reverification requires an apply checkpoint and persisted backend state.');
    }
    const resumedState: StructuralStateVersion = state;
    // An executor that provably runs no OpenTofu any more cannot still be starting: unmoved records
    // then mean OpenTofu never wrote them, and a fresh plan against Google Cloud decides.
    const stopped = executorProvablyStopped(checkpoint);
    let found: { remaining?: PlannedChange[]; message?: string; stateAfterImport?: StructuralStateVersion | null } = {};
    const reason = await this.verifyApply(environment, bundle.files, bundle.approved, checkpoint, !hasApplyReceipt && !stopped,
      result => { found = result; });
    if (found.stateAfterImport !== undefined) state = found.stateAfterImport;
    if (reason && found.remaining && found.message && stopped && !hasApplyReceipt && state) {
      // Nothing runs on these records any more and the fresh plan proved what is and is not done:
      // the change ends as an ordinary failure that says what is left, and the environment is free.
      await assertUnchanged();
      return { outcome: 'unfinished', message: found.message, state };
    }
    if (reason) throw new StructuralRecoveryConflictError(reason);
    await assertUnchanged();
    const applied: ApplyCheckpoint = hasApplyReceipt ? checkpoint : { ...checkpoint, phase: 'applied' };
    if (!hasApplyReceipt) await record(applied);
    const serviceRollouts = await this.reconcileAfterApply(environment, prefix, bundle.metadata, applied, record);
    return { outcome: 'resumed', nativeName: bundle.metadata.nativeName, state: state ?? resumedState,
      ...(serviceRollouts.length ? { serviceRollouts } : {}) };
  }

  async applyEnvironment(environment: OpenTofuEnvironment, planRef: string): Promise<{ nativeName: string; serviceRollouts?: ServiceRolloutResult[] }> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(planRef)) {
      throw new Error('Saved OpenTofu plan is unavailable.');
    }
    const { store, bucket } = await this.location(environment);
    const prefix = structuralPlanKey(environment, planRef);
    const backend = statePrefix(environment);
    const journal = await openApplyJournal(store, prefix, planRef, environment.changeId);
    let current = journal.checkpoint;
    const record = async (next: ApplyCheckpoint) => {
      await journal.write(next);
      current = next;
    };
    const stopRecovery = async (started: ApplyCheckpoint, reason: string): Promise<never> => {
      try {
        await record({ ...started, phase: 'apply_outcome_unknown', recoveryReason: reason });
      } catch {
        throw unknownApply(planRef, reason + ' The recovery checkpoint could not be written.');
      }
      throw unknownApply(planRef, reason);
    };
    if (current?.phase === 'abandoned') {
      throw unknownApply(planRef, 'This saved OpenTofu plan was abandoned. Create a new plan.');
    }
    if (current?.phase === 'apply_outcome_unknown') throw unknownApply(planRef, current.recoveryReason!);
    if (current?.phase === 'apply_started' && hasLiveExecutorLease(current)) {
      throw unknownApply(planRef, 'The OpenTofu executor still holds a live lease.');
    }
    const bundle = await loadSavedPlanBundle(store, prefix, environment, bucket).catch(error => {
      if (current?.phase === 'apply_started') return stopRecovery(current, 'The saved plan bundle could not be verified.');
      if (current) throw unknownApply(planRef, 'The applied plan bundle could not be verified.');
      throw error;
    });
    const { metadata: plan, files, approved, digest } = bundle;
    if (current && current.planDigest !== digest) {
      const reason = 'The durable checkpoint references a different plan digest.';
      if (current.phase === 'apply_started') await stopRecovery(current, reason);
      throw unknownApply(planRef, reason);
    }
    const result = { nativeName: plan.nativeName };
    if (current?.phase === 'complete') return result;
    if (!current) {
      // A primary Cloud SQL instance is deleted by Soldeck itself, with its confirmed backup choice.
      const sqlDeletions = plannedSqlDeletions(approved);
      const sqlChoices = sqlDeletions.primaries.length
        ? requireDeletionChoices(sqlDeletions.primaries, environment.databaseDeletions) : null;
      // Checked again before anything is deleted: only instances still allowed have their protection turned off.
      const stillLeftover = leftoverDatabases(environment.appliedDatabaseWorkloads ?? [], environment.attemptedSpecs ?? []);
      const unprotect = new Set(assertSqlDeletionAllowed(approved, true, false, stillLeftover, confirmedProtectionLifts(environment)));
      // Last check before acting: the state marker must not name another install.
      await assertInstallMarkerAllows(store, environment, environment.confirmedOverrides);
      // A preview made without reading (an API its resources need was off) turns the APIs on first, so
      // the resources can be read, and is then always checked against Google Cloud, whatever its age.
      const unread = plan.previewedWithoutReading ?? [];
      if (unread.length) {
        if (!this.checkApis) throw new Error('This change needs APIs turned on, and this worker cannot turn APIs on.');
        await this.checkApis(environment.projectId, plan.apisToTurnOn ?? unread, await this.accessToken(environment.projectId));
      }
      // A preview that waited is applied only while it still describes Google Cloud.
      await this.assertPreviewCurrent(environment, files, approved, plan, unread);
      if (JSON.stringify(await this.resolveExternalBindings(environment)) !== JSON.stringify(plan.externalDatabaseBindings)) {
        throw new Error('External database bindings changed. Re-plan this Environment change before applying.');
      }
      // The APIs the approved preview named ("When you apply this change, Soldeck turns on ..."), and no others.
      if (plan.apisToTurnOn?.length && !unread.length) {
        if (!this.checkApis) throw new Error('This change needs APIs turned on, and this worker cannot turn APIs on.');
        await this.checkApis(environment.projectId, plan.apisToTurnOn, await this.accessToken(environment.projectId));
      }
      await assertSavedPlanStateCurrent(store, backend, plan.plannedState, { installId: environment.installId });
      await this.run(environment, files, null, async (_cwd, run, token) => {
        const preApplyState = await assertSavedPlanStateCurrent(store, backend, plan.plannedState, { installId: environment.installId });
        await this.revalidateDiskSizes(environment, plan.disks, token);
        await checkStructuralServiceTraffic(approved, environment.projectId, environment.region, token, this.serviceRollout ?? fetch, plan.serviceRollouts ?? []);
        if (this.serviceRollout) await checkKeptRevisionNames(files.get(approvedVarsFile), this.rolloutContext(environment, token));
        // Traffic that follows the latest revision, where the new revision must not get it, is pinned first.
        // OpenTofu writes a service's traffic back as it was planned, so the change is then previewed again.
        const pinned = plan.serviceRollouts?.length ? await pinServicesBeforeApply(plan.serviceRollouts, this.rolloutContext(environment, token)) : [];
        if (pinned.length) {
          throw new PreviewOutdatedError(`${pinned.join(' ')} Nothing else was applied. Soldeck makes a new preview of the change; review it again.`);
        }
        const started: ApplyCheckpoint = {
          phase: 'apply_started', planDigest: digest, changeId: environment.changeId, runId: randomUUID(), preApplyState,
          executorStatus: 'pending', applyStartedAt: new Date(this.now()).toISOString(),
        };
        const finished: ApplyCheckpoint = { ...started, executorStatus: 'finished' };
        let running: ApplyCheckpoint;
        try {
          await record(started);
          // Abandonment can claim the journal while launch is pending.
          running = { ...started, executorStatus: 'running', ...leaseTimestamps(this.executorLeaseDurationMs) };
          await record(running);
        } catch (error) {
          const reason = error instanceof ArtifactConflictError ? 'Another run took over this change.' :
            'The durable apply start could not be acknowledged. ' + (error instanceof Error ? error.message : '');
          throw unknownApply(planRef, reason.trim());
        }
        if (!hasLiveExecutorLease(running)) {
          return stopRecovery(finished, 'The executor lease expired before OpenTofu could start.');
        }
        const heartbeat = startApplyExecutorHeartbeat(
          journal, started.runId, this.executorLeaseDurationMs, this.executorHeartbeatIntervalMs,
        );
        let applied: Promise<string>;
        try {
          await assertSavedPlanStateCurrent(store, backend, preApplyState, { installId: environment.installId });
          const launch = await heartbeat.renew();
          heartbeat.signal.throwIfAborted();
          if (!hasLiveExecutorLease(launch)) throw new Error('The executor lease expired before OpenTofu could start.');
          applied = sqlChoices || this.connectionRemovals(approved).length
            ? this.applyAfterSqlDeletion(environment.projectId, run, token, approved, sqlDeletions, sqlChoices ?? new Map(), heartbeat.signal, false, unprotect)
            : run(['apply', '-auto-approve', '-input=false', '-lock-timeout=60s', planFile], heartbeat.signal);
        } catch (error) {
          await heartbeat.stop();
          const detail = error instanceof Error ? error.message : 'OpenTofu launch preparation failed.';
          return stopRecovery(finished, detail);
        }
        const failure = await applied.then(() => null, error => ({ error }));
        if (failure?.error instanceof CloudSqlDeletionRefusedError) {
          // Cloud SQL refused and the instance still exists: OpenTofu has not run, so this is an ordinary failure.
          await heartbeat.stop();
          await record(finished).catch(() => {});
          throw new Error(failure.error.message, { cause: failure.error });
        }
        // Cloud Scheduler refusing a mutation as busy is retried here, while the lease is still renewed.
        const retry = failure && !heartbeat.signal.aborted && isTransientSchedulerFailure(failure.error)
          ? await this.retryTransientApply(run, approved, heartbeat.signal, failure.error)
          : null;
        // Google refused part of the change for certain (an invalid value, a missing permission): one fresh plan says what was applied.
        const refused = failure && !retry && !heartbeat.signal.aborted && isDefinitiveRefusal(failure.error)
          ? await this.explainRefusedApply(run, approved, heartbeat.signal, failure.error, environment.action === 'destroy')
          : null;
        await heartbeat.stop();
        if (heartbeat.signal.aborted) {
          return stopRecovery(finished, 'The OpenTofu executor lease could not be renewed.');
        }
        if (refused?.outcome === 'failed') {
          // The fresh plan proved what is applied, and OpenTofu recorded each part it made: an ordinary failure.
          await record(finished).catch(() => {});
          throw new Error(refused.message, { cause: failure?.error });
        }
        if (retry?.outcome === 'failed') {
          // The last re-read proved what is applied and the backend is consistent: an ordinary, retryable failure.
          await record(finished).catch(() => {});
          throw new Error(retry.message, { cause: failure?.error });
        }
        if (failure) {
          // A non-zero exit can follow provider mutations. Verify it like any interrupted apply. This
          // worker is the executor and OpenTofu has ended, so unmoved records need no waiting for.
          const failureText = [failure.error, retry?.outcome === 'unknown' ? retry.error : null]
            .map(error => error instanceof OpenTofuCommandError ? error.detail : error instanceof Error ? error.message : '').join('\n\n');
          const reason = await this.verifyApply(environment, files, approved, started, false, undefined, failureText);
          if (reason) {
            const error = retry?.outcome === 'unknown' ? retry.error : failure.error;
            const detail = error instanceof Error ? error.message : 'OpenTofu apply failed.';
            return stopRecovery(finished, detail + ' ' + reason);
          }
        }
        await this.recordApplied(planRef, finished, record);
      });
    } else if (current.phase === 'apply_started') {
      const reason = await this.verifyApply(environment, files, approved, current, !executorProvablyStopped(current));
      if (reason) await stopRecovery(current, reason);
      await this.recordApplied(planRef, current, record);
    }

    const serviceRollouts = await this.reconcileAfterApply(environment, prefix, plan, current!, record);
    // Lazy backfill: a successful apply writes (or refreshes) this environment's install marker.
    // Best effort: the apply already succeeded, and the next one tries again.
    await refreshInstallMarker(store, environment).catch(() => {
      console.error('The environment install marker could not be written after a successful apply.');
    });
    return { ...result, ...(serviceRollouts.length ? { serviceRollouts } : {}) };
  }

  /**
   * A saved preview describes Google Cloud as it was when it was made. One that waited (for
   * approval, or behind other work) is checked again before it is applied: OpenTofu reads every
   * resource of the plan from Google Cloud again (a plan into a separate file; the saved plan and
   * Soldeck's records are not touched), and when any of them changed since the preview, nothing is
   * applied. Applying it would undo or remove what was changed, without the preview naming it. A
   * preview older than PREVIEW_MAX_AGE_MS is not applied at all. Either way the change is previewed again.
   *
   * A preview made without reading (`unread`, the APIs that were off and are now on) is always
   * checked, and compared strictly (`changedSincePreview` with `unread`): it was planned from the
   * stored state, so it is applied only when a plan that reads Google Cloud now is exactly the same.
   */
  private async assertPreviewCurrent(
    environment: OpenTofuEnvironment, files: ReadonlyMap<string, Buffer>, approved: TofuPlanView, plan: PlanMetadata,
    unread: readonly string[] = [],
  ) {
    const reason = await this.outdatedReason(plan.plannedAt, () => this.run(environment, files, null, async (_cwd, run) => {
      const recheck = 'recheck.tfplan';
      await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + recheck]);
      return changedSincePreview(approved, parseTofuPlanView(await run(['show', '-json', recheck])), unread.length > 0);
    }), 'preview', 'applied', unread);
    if (reason) throw new PreviewOutdatedError(reason);
  }

  /** Bounded retries of an apply refused by a busy Cloud Scheduler; see `retryTransientApply`. */
  private async retryTransientApply(
    run: RunCommand, approved: TofuPlanView, signal: AbortSignal, firstError: unknown,
  ): Promise<TransientRetryOutcome> {
    const retryPlan = 'transient-retry.tfplan';
    const sleep = this.options.sleep ?? sleepWithSignal;
    return retryTransientApply(approved, firstError, this.options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS, {
      readRemaining: async () => {
        await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + retryPlan], signal);
        return parseTofuPlanView(await run(['show', '-json', retryPlan], signal));
      },
      applyRemainder: async () => {
        signal.throwIfAborted();
        await run(['apply', '-auto-approve', '-input=false', '-lock-timeout=60s', retryPlan], signal);
      },
      sleep: async ms => {
        await sleep(ms, signal);
        signal.throwIfAborted();
      },
      describe: change => describeResourceChange(change),
    });
  }

  /** After an apply Google refused for certain: one fresh plan, saved nowhere, says what was applied (structural-transient-retry.ts). */
  private async explainRefusedApply(run: RunCommand, approved: TofuPlanView, signal: AbortSignal, error: unknown, deleting: boolean) {
    const reread = 'refused-reread.tfplan';
    return explainRefusedApply(approved, error, {
      readRemaining: async () => {
        await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + reread], signal);
        return parseTofuPlanView(await run(['show', '-json', reread], signal));
      },
      describe: change => describeResourceChange(change, planNameMap([], approved)),
      deleting,
    });
  }

  private async legacyOwnership(environment: OpenTofuEnvironment, plan: PlanMetadata) {
    const previouslyOwned = await readOwnedCloudSqlIamMembers(await this.store(environment), environment);
    const ownedBefore = [...new Set([
      ...previouslyOwned, ...plan.allWorkloadMembers, ...plan.desiredCloudSqlIamMembers, plan.legacyRuntimeMember,
    ])].sort();
    return { previouslyOwned, ownedBefore };
  }

  private rolloutContext(environment: OpenTofuEnvironment, token: string): RolloutContext {
    if (!this.serviceRollout) throw new Error('This worker cannot read or move Cloud Run traffic.');
    const sleep = this.options.sleep ?? sleepWithSignal;
    return {
      projectId: environment.projectId, region: environment.region, port: this.serviceRollout, token,
      pausedServices: environment.pausedServices ?? [], sleep: ms => sleep(ms),
      readyTimeoutMs: this.options.rolloutReadyTimeoutMs, pollIntervalMs: this.options.rolloutPollIntervalMs,
    };
  }

  private async reconcileAfterApply(
    environment: OpenTofuEnvironment, prefix: string, plan: PlanMetadata,
    applied: ApplyCheckpoint, record: (next: ApplyCheckpoint) => Promise<void>,
  ): Promise<ServiceRolloutResult[]> {
    if (applied.phase === 'complete') return [];
    let rollouts: ServiceRolloutResult[] = [];
    const store = await this.store(environment);
    try {
      if (applied.phase === 'applied') {
        if (plan.desiredRuntimeSqlUsers.length && (this.options.runtimeSqlUserPort || !this.options.execute)) {
          let sqlToken: string | undefined;
          const port = this.options.runtimeSqlUserPort ?? cloudSqlRuntimeUserPort(async refresh => {
            if (refresh || !sqlToken) sqlToken = await this.accessToken(environment.projectId);
            return sqlToken;
          });
          await reconcileRuntimeSqlUsers(store, prefix, plan.desiredRuntimeSqlUsers, port);
        }
        await record({ ...applied, phase: 'sql_users_reconciled' });
      }
      await this.reconcileRoles(environment, plan.desiredRuntimeSqlBindings, false);
      if (this.reconcileIamUser) {
        const { ownedBefore } = await this.legacyOwnership(environment, plan);
        await writeOwnedCloudSqlIamMembers(store, environment, ownedBefore);
        await this.reconcileIamUser(environment, plan.desiredCloudSqlIamMembers, ownedBefore);
        await writeOwnedCloudSqlIamMembers(store, environment, plan.desiredCloudSqlIamMembers);
      }
      // Last: each service whose settings changed gets its traffic like a deploy of the same image.
      if (plan.serviceRollouts?.length && this.serviceRollout) {
        rollouts = await rollOutServiceSettings(plan.serviceRollouts,
          this.rolloutContext(environment, await this.accessToken(environment.projectId)));
      }
      await record({ ...applied, phase: 'complete' });
    } catch (error) {
      // Not retried: the message says where traffic is and how to recover.
      if (error instanceof ServiceRolloutIncompleteError) throw error;
      // OpenTofu already applied the plan: say so, so a failed follow-up step is not read as a failed change.
      const detail = error instanceof Error && error.message ? error.message : 'Setting up database access for the services did not finish.';
      throw new StructuralApplyReconciliationError(
        `The change was applied in Google Cloud, but a follow-up step did not finish: ${detail} ` +
        'Make the change again to finish; what was already applied is not repeated.', { cause: error });
    }
    return rollouts;
  }

  private async revalidateDiskSizes(environment: OpenTofuEnvironment, disks: readonly PlannedDisk[], token: string) {
    if (!this.readDiskSize) return;
    for (const disk of disks) {
      const live = await this.readDiskSize(environment.projectId, disk.name, token);
      if (live === null && disk.isNew) continue;
      if (live === null || !Number.isSafeInteger(live) || live < 10) {
        throw new Error('Could not verify live Cloud SQL disk size for "' + disk.name + '". Re-plan required.');
      }
      if (live > disk.size) {
        throw new Error('Cloud SQL instance "' + disk.name + '" has grown to ' + live +
          ' GB since planning a ' + disk.size + ' GB disk. Re-plan required.');
      }
    }
  }

  /**
   * Checks an apply that did not finish against Google Cloud: a fresh plan of the approved
   * configuration must want nothing more. Before that plan is judged, every resource the approved
   * change creates and the plan still wants to create is looked up in Google by its name, and taken
   * into the records when it is provably this Environment's (`adoptLostCreates`): the provider
   * forgets a resource whose create operation it could not follow.
   *
   * `requireAdvancement`: the records must have moved on since the apply started. Not needed when
   * the executor provably runs no OpenTofu any more (`executorProvablyStopped`).
   *
   * `observe` receives what the check found: what is left, and the records' version after Soldeck's
   * own import, if it made one. `failure`: what the failed apply said, when this worker ran it (a
   * create Google refused there as "already exists" made nothing, so it is never taken over).
   */
  private async verifyApply(
    environment: OpenTofuEnvironment, files: ReadonlyMap<string, Buffer>, approved: TofuPlanView, started: ApplyCheckpoint,
    requireAdvancement = true,
    observe: (found: { remaining?: PlannedChange[]; message?: string; stateAfterImport?: StructuralStateVersion | null }) => void = () => {},
    failure?: string,
  ) {
    const store = await this.store(environment);
    const prefix = statePrefix(environment);
    // The apply ran from its recorded start until its lease ended (or until now): only a resource Google
    // made in that time can be one it made. A checkpoint of an older version has no start: nothing is proven.
    const startedAt = started.applyStartedAt ? Date.parse(started.applyStartedAt) : null;
    const leaseEnd = started.executorLeaseExpiresAt ? Date.parse(started.executorLeaseExpiresAt) : null;
    const refusal = [failure, started.recoveryReason].filter(Boolean).join('\n\n');
    return verifyInterruptedApply(store, prefix, started, approved, () =>
      this.run(environment, files, null, async (cwd, run, token) => {
        const verification = 'verify.tfplan';
        const planNow = async () => {
          await run(['plan', '-json', '-input=false', '-lock-timeout=0s', '-out=' + verification]);
          return parseTofuPlanView(await run(['show', '-json', verification]));
        };
        let verified = await planNow();
        const approvedCreates = new Set(pendingChanges(approved).filter(change => change.change.actions.includes('create'))
          .map(change => change.address));
        const names = planNameMap([], approved);
        const lost = await adoptLostCreates(run, importBlock(cwd), verified, this.lostCreateContext(environment, token,
          change => approvedCreates.has(change.address) ? {
            notBefore: startedAt, notAfter: leaseEnd,
            refusedAsExisting: refusedAsExisting(refusal, String((change.change.after as { name?: unknown; secret_id?: unknown } | null)?.name
              ?? (change.change.after as { secret_id?: unknown } | null)?.secret_id ?? '')),
          } : null,
          change => describeResourceChange(change, names)));
        let stateAfterImport: StructuralStateVersion | null | undefined;
        if (lost.adopted.length) {
          stateAfterImport = await readBackendStateVersion(store, prefix);
          verified = await planNow();
        }
        const persistedState = JSON.parse(await run(['show', '-json']));
        if (!/^1\.[0-9]+$/.test(persistedState?.format_version)) throw new Error('Invalid backend state view.');
        const remaining = pendingChanges(verified);
        if (remaining.length) {
          const message = describeRemainingParts(approved, remaining, names, describeLostCreates(lost));
          observe({ remaining, message, stateAfterImport });
          throw new RemainingChangesError(remaining, message);
        }
        observe({ stateAfterImport });
        return { persistedState, refreshedState: verified.prior_state ?? {}, ...(stateAfterImport !== undefined ? { stateAfterImport } : {}) };
      }), requireAdvancement, false, environment.installId);
  }

  /** What `adoptLostCreates` needs to look a lost create up and prove the apply made it. */
  private lostCreateContext(
    environment: OpenTofuEnvironment, token: string, window: LostCreateContext['window'], describe: LostCreateContext['describe'],
  ): LostCreateContext {
    const read = this.readCreationTime;
    return {
      projectId: environment.projectId, region: environment.region, environmentId: environment.environmentId,
      installId: environment.installId ?? null, window, describe, now: () => this.now(),
      ...(read ? { readCreationTime: (kind, projectId, name) => read(kind, projectId, name, token) } : {}),
    };
  }

  protected async run<T>(
    target: Target,
    source: string | ReadonlyMap<string, Buffer>,
    resources: readonly PlannedResource[] | null,
    operation: (cwd: string, run: RunCommand, token: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const prefix = statePrefix(target);
    const { bucket, store } = await this.location(target, { create: target.mayCreateRecordsBucket !== false });
    const cwd = await createPrivateWorkFolder(this.options.workDirectory, 'soldeck-tofu-');
    try {
      if (typeof source === 'string') {
        await assertModuleLockFile(source);
        await Promise.all(moduleFiles.map(file => copyPrivateFile(join(source, file), join(cwd, file))));
        await writePrivateFile(join(cwd, varsFile), JSON.stringify(buildOpenTofuVariables(target, resources!)));
      } else {
        for (const file of [...moduleFiles, planFile, approvedVarsFile]) {
          const bytes = source.get(file);
          if (bytes) await writePrivateFile(join(cwd, file === approvedVarsFile ? varsFile : file), bytes);
        }
        // The saved plan is applied with exactly the lock file it was made with: OpenTofu refuses a
        // plan in a folder whose lock names more or fewer hashes. The plan file holds that lock file
        // itself (a bundle saved by an older Soldeck may have none of its own). Only a plan without
        // one falls back to the bundle's, then to the module's committed lock file.
        const planned = lockFileOfPlan(source.get(planFile) ?? Buffer.alloc(0)) ?? source.get(lockFile);
        if (planned) {
          await writePrivateFile(join(cwd, lockFile), planned);
        } else {
          await assertModuleLockFile(this.moduleDirectory);
          await copyPrivateFile(join(this.moduleDirectory, lockFile), join(cwd, lockFile));
        }
      }
      const run = await initTofuSession({
        cwd,
        bucket,
        prefix,
        // Only providers whose hashes the lock file names are installed; `init` never changes it.
        readonlyLockfile: true,
        execute: this.options.execute,
        describeCredentials: this.options.describeCredentials,
        accessToken: () => this.accessToken(target.projectId),
        signal,
        // Soldeck takes OpenTofu's lock on the records itself, so a stopped command never leaves it behind.
        stateLock: store.remove ? store as TofuStateLockStore : null,
        ...(target.installId ? { installId: target.installId } : {}),
      });
      const token = await this.accessToken(target.projectId);
      return await operation(cwd, run, token);
    } finally {
      await removeWorkFolder(cwd);
    }
  }
}
