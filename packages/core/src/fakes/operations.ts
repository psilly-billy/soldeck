/** The fake adapters of ../operations.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import { defaultDiskGrowthLimitGb } from '../managed-extras';
import type { CloudRunOperationHandle, CloudSqlBackupSummary, CloudSqlOperationHandle, CloudSqlOperationSnapshot, DatabaseBackupDeleteExecutionInput, DatabaseBackupDeleteExecutionResult, DatabaseBackupExecutionInput, DatabaseBackupExecutionResult, DatabaseCloneExecutionInput, DatabaseCloneExecutionResult, DatabaseOperationExecutionInput, DatabaseOperationExecutionResult, DatabaseRestoreExecutionInput, DatabaseRestoreExecutionResult, Day2OperationsPort, DurableDatabaseExecutionContext, DurableServiceTrafficExecutionContext, ExternalSecretRotateInput, ExternalSecretRotateResult, LiveServiceTrafficSnapshot, RunJobExecutionInput, RunJobExecutionResult, ServiceTrafficExecutionInput, ServiceTrafficExecutionResult, TemporaryBucketGrant } from '../operations';
import { CloudSqlSubmissionRejectedError, DatabaseBackupNotFoundError, InvalidOperationError, OperationDeferredError, OperationSubmissionUnknownError, assertDeletableBackupType, backupAlreadyDeletedLog, prepareServiceTraffic, settledServiceTrafficMatches } from '../operations';

export class FakeDay2OperationsAdapter implements Day2OperationsPort {
  readonly externalReplicaMasters = new Map<string, string>();

  async inspectExternalReplica(projectId: string, instanceName: string): Promise<string> {
    const master = this.externalReplicaMasters.get(projectId + '/' + instanceName);
    if (!master) throw new InvalidOperationError('Select an external Cloud SQL read replica.');
    return master;
  }

  async inspectBucketTransferGrant(_grant: TemporaryBucketGrant) {
    return { hasUnconditionalGrant: false, uniformBucketLevelAccess: true };
  }
  async ensureOwnedBucketTransferGrant(_grant: TemporaryBucketGrant, _title: string, _expression: string) {}
  async removeOwnedBucketTransferGrant(_grant: TemporaryBucketGrant, _title: string, _expression: string) {}

  readonly jobRuns: RunJobExecutionInput[] = [];
  private readonly successfulBackups: { projectId: string; nativeName: string; id: string; type: string }[] = [];
  readonly databaseBackupDeletes: DatabaseBackupDeleteExecutionInput[] = [];
  readonly databaseBackups: DatabaseBackupExecutionInput[] = [];
  readonly databaseRestores: DatabaseRestoreExecutionInput[] = [];
  readonly databaseOperations: DatabaseOperationExecutionInput[] = [];
  readonly databaseClones: DatabaseCloneExecutionInput[] = [];
  readonly secretRotations: Array<Omit<ExternalSecretRotateInput, 'secretValue'> & { version: string }> = [];

  private readonly jobResults = new Map<string, RunJobExecutionResult>();
  private readonly failures = new Map<string, string>();
  private backupCounter = 0;
  private readonly backupIds = new Map<string, number>();
  private secretCounters = new Map<string, number>();

  setJobResult(nativeName: string, result: RunJobExecutionResult): void {
    this.jobResults.set(nativeName, structuredClone(result));
  }

  setFailure(key: string, message: string): void {
    this.failures.set(key, message);
  }

  clearFailure(key: string): void {
    this.failures.delete(key);
  }

  readonly submissionErrors = new Map<string, Error>();
  readonly snapshots = new Map<string, CloudSqlOperationSnapshot | Error>();

  async getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot> {
    const snapshot = this.snapshots.get(handle.operationName);
    if (snapshot instanceof Error) throw snapshot;
    return snapshot ?? { status: 'DONE', handle, errors: [] };
  }

  private async runFakeStep(
    context: DurableDatabaseExecutionContext,
    input: { operationId: string },
    projectId: string,
    submit: () => void,
    failure?: string,
  ) {
    return context.runCloudSqlStep('primary', {
      submit: async () => {
        submit();
        if (failure) throw new CloudSqlSubmissionRejectedError(failure);
        const submissionError = this.submissionErrors.get(input.operationId);
        if (submissionError) throw submissionError;
        return { projectId, operationName: input.operationId };
      },
    });
  }

  async executeDatabaseOperation(input: DatabaseOperationExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseOperationExecutionResult> {
    const failure = this.failures.get(`${input.operationType}:${input.nativeName}`) ??
      this.failures.get(input.operationType);
    await this.runFakeStep(context, input, input.projectId, () => {
      this.databaseOperations.push(structuredClone(input));
    }, failure);

    return { logs: [`Completed ${input.operationType.slice(3)} for Cloud SQL instance "${input.nativeName}".`] };
  }

  async runJob(input: RunJobExecutionInput): Promise<RunJobExecutionResult> {
    this.jobRuns.push(structuredClone(input));
    const failure = this.failures.get(`job_run:${input.nativeName}`) ?? this.failures.get('job_run');
    if (failure) throw new Error(failure);

    const override = this.jobResults.get(input.nativeName);
    if (override) {
      return structuredClone(override);
    }

    const argsSummary = input.args.length > 0 ? ` with args [${input.args.join(', ')}]` : '';
    const executionName = `${input.nativeName}-exec-${this.jobRuns.length}`;
    return {
      exitCode: 0,
      executionName,
      logs: [
        `[${executionName}] Starting ${input.ownership} Job "${input.nativeName}" in ${input.projectId}/${input.region}${argsSummary}`,
        `[${executionName}] Execution completed with exit code 0.`,
      ],
    };
  }

  async listDatabaseBackups(projectId: string, instanceName: string): Promise<CloudSqlBackupSummary[]> {
    return this.successfulBackups
      .filter(backup => backup.projectId === projectId && backup.nativeName === instanceName)
      .map(({ id, type }) => ({ id, status: 'SUCCESSFUL', type }));
  }

  /** Test helper: seeds a Cloud SQL backup run that Soldeck did not create (for example an AUTOMATED one). */
  addDatabaseBackup(projectId: string, nativeName: string, id: string, type: 'ON_DEMAND' | 'AUTOMATED' = 'ON_DEMAND'): void {
    this.successfulBackups.push({ projectId, nativeName, id, type });
  }

  async deleteDatabaseBackup(
    input: DatabaseBackupDeleteExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupDeleteExecutionResult> {
    const find = () => this.successfulBackups.findIndex(backup =>
      backup.projectId === input.projectId && backup.nativeName === input.nativeName && backup.id === input.externalBackupId);
    const failure = this.failures.get(`db_backup_delete:${input.nativeName}`) ?? this.failures.get('db_backup_delete');
    try {
      await context.runCloudSqlStep('primary', {
        prepare: async () => {
          const index = find();
          if (index < 0) throw new DatabaseBackupNotFoundError(input.externalBackupId);
          assertDeletableBackupType(input.externalBackupId, this.successfulBackups[index].type);
        },
        submit: async () => {
          this.databaseBackupDeletes.push(structuredClone(input));
          if (failure) throw new CloudSqlSubmissionRejectedError(failure);
          const submissionError = this.submissionErrors.get(input.operationId);
          if (submissionError) throw submissionError;
          const index = find();
          if (index < 0) throw new DatabaseBackupNotFoundError(input.externalBackupId);
          this.successfulBackups.splice(index, 1);
          return { projectId: input.projectId, operationName: input.operationId };
        },
      });
    } catch (error) {
      if (error instanceof DatabaseBackupNotFoundError) {
        return { alreadyDeleted: true, logs: [backupAlreadyDeletedLog(input)] };
      }
      throw error;
    }
    return {
      alreadyDeleted: false,
      logs: [`Deleted on-demand Cloud SQL backup ${input.externalBackupId} on ${input.projectId}/${input.nativeName}.`],
    };
  }

  async createDatabaseBackup(input: DatabaseBackupExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseBackupExecutionResult> {
    const failure = this.failures.get(`db_backup:${input.nativeName}`) ?? this.failures.get('db_backup');
    await this.runFakeStep(context, input, input.projectId, () => {
      this.databaseBackups.push(structuredClone(input));
    }, failure);

    let backupId = this.backupIds.get(input.operationId);
    if (!backupId) {
      backupId = ++this.backupCounter;
      this.backupIds.set(input.operationId, backupId);
      this.successfulBackups.push({ projectId: input.projectId, nativeName: input.nativeName, id: String(backupId), type: 'ON_DEMAND' });
    }
    const externalBackupId = String(backupId);
    const sizeBytes = 1024 * 1024 * (128 + backupId);
    return {
      externalBackupId,
      sizeBytes,
      logs: [
        `Requested Cloud SQL backup for ${input.ownership} Database "${input.nativeName}" in ${input.projectId}/${input.region}.`,
        `Backup "${externalBackupId}" completed (${sizeBytes} bytes).`,
      ],
    };
  }

  async restoreDatabaseBackup(input: DatabaseRestoreExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseRestoreExecutionResult> {
    const failure =
      this.failures.get(`db_restore:${input.targetNativeName}`) ?? this.failures.get('db_restore');
    await this.runFakeStep(context, input, input.projectId, () => {
      this.databaseRestores.push(structuredClone(input));
    }, failure);

    return {
      restoredAt: new Date().toISOString(),
      logs: [
        `Restoring Database "${input.targetNativeName}" in Environment "${input.targetEnvironmentName}" from backup "${input.externalBackupId}".`,
        `Database "${input.targetNativeName}" restore completed successfully.`,
      ],
    };
  }

  async cloneDatabase(input: DatabaseCloneExecutionInput, context: DurableDatabaseExecutionContext): Promise<DatabaseCloneExecutionResult> {
    const failure =
      this.failures.get(`db_clone:${input.targetNativeName}`) ?? this.failures.get('db_clone');
    await this.runFakeStep(context, input, input.sourceProjectId, () => {
      this.databaseClones.push(structuredClone(input));
    }, failure);

    const progress = {
      ...(input.pointInTime ? { pointInTime: input.pointInTime } : {}),
      created: true as const,
      clonedAt: new Date().toISOString(),
      ownershipLabelCleanup: 'not_needed' as const,
      warnings: [],
      storageGrowthLimitGb: input.storageGrowthLimitGb ?? defaultDiskGrowthLimitGb(10),
    };
    await context.recordProgress(progress, []);
    return {
      ...progress,
      logs: [
        `Cloning ${input.sourceOwnership} Database "${input.sourceNativeName}" (${input.sourceProjectId}/${input.sourceRegion}) into "${input.targetNativeName}" (${input.targetProjectId}/${input.targetRegion}).`,
        `Database clone into Environment "${input.targetEnvironmentName}" completed successfully.`,
      ],
    };
  }

  private readonly serviceTraffic = new Map<string, LiveServiceTrafficSnapshot>();
  private readonly trafficOperations = new Map<string, number>();
  trafficPollDeferrals = 0;
  trafficLoseSubmission = false;
  trafficSkipMutation = false;
  trafficEtagConflict = false;

  seedServiceTraffic(projectId: string, region: string, nativeName: string, snapshot: LiveServiceTrafficSnapshot) {
    this.serviceTraffic.set(JSON.stringify([projectId, region, nativeName]), structuredClone(snapshot));
  }

  async readServiceTrafficState(projectId: string, region: string, nativeName: string): Promise<LiveServiceTrafficSnapshot> {
    const snapshot = this.serviceTraffic.get(JSON.stringify([projectId, region, nativeName]));
    if (!snapshot) throw new InvalidOperationError('Cloud Run Service not found.');
    return structuredClone(snapshot);
  }

  async pollCloudRunOperation(handle: CloudRunOperationHandle) {
    const remaining = this.trafficOperations.get(handle.operationName);
    if (remaining === undefined) return { done: true, error: 'Cloud Run operation not found.' };
    if (remaining === 0) return { done: true };
    this.trafficOperations.set(handle.operationName, remaining - 1);
    return { done: false };
  }

  async updateServiceTraffic(input: ServiceTrafficExecutionInput, context: DurableServiceTrafficExecutionContext): Promise<ServiceTrafficExecutionResult> {
    const { projectId, region, nativeName } = input;
    const read = () => this.readServiceTrafficState(projectId, region, nativeName);
    const { previousTraffic, snapshot } = await context.runCloudRunTrafficStep('service-traffic', {
      prepare: async () => prepareServiceTraffic(input, await read()),
      submit: async ({ finalTraffic, etag }) => {
        const live = await read();
        const failure = this.failures.get(`${input.operationType}:${nativeName}`) ?? this.failures.get(input.operationType);
        if (failure) throw new InvalidOperationError(failure);
        if (this.trafficEtagConflict || live.etag !== etag) throw new InvalidOperationError('Cloud Run Service etag changed.');
        if (!this.trafficSkipMutation) {
          this.seedServiceTraffic(projectId, region, nativeName, {
            ...live, etag: `updated-${input.operationId}`, reconciling: false, desiredTraffic: finalTraffic, effectiveTraffic: finalTraffic,
          });
        }
        if (this.trafficLoseSubmission) throw new OperationSubmissionUnknownError('Cloud Run submission outcome is unknown.');
        this.trafficOperations.set(input.operationId, this.trafficPollDeferrals);
        return { projectId, operationName: input.operationId };
      },
      verifySettled: async ({ finalTraffic }) => {
        const live = await read();
        if (live.reconciling) throw new OperationDeferredError('Cloud Run Service is still reconciling.', { state: 'postprocessing' });
        if (!settledServiceTrafficMatches(finalTraffic, live)) {
          throw new InvalidOperationError('Cloud Run traffic did not settle at the requested allocations.');
        }
        return live;
      },
    });
    return { previousTraffic, effectiveTraffic: snapshot.effectiveTraffic, desiredTraffic: snapshot.desiredTraffic,
      etag: snapshot.etag, logs: [`Verified traffic on "${nativeName}".`] };
  }

  async addExternalSecretVersion(input: ExternalSecretRotateInput): Promise<ExternalSecretRotateResult> {
    const failure =
      this.failures.get(`external_secret_rotate:${input.nativeName}`) ??
      this.failures.get('external_secret_rotate');
    if (failure) throw new Error(failure);

    const key = `${input.organizationId}/${input.projectId}/${input.nativeName}`;
    const next = (this.secretCounters.get(key) ?? 0) + 1;
    this.secretCounters.set(key, next);
    const version = String(next);
    this.secretRotations.push({
      organizationId: input.organizationId,
      externalResourceId: input.externalResourceId,
      nativeName: input.nativeName,
      projectId: input.projectId,
      version,
    });
    return { version };
  }
}
