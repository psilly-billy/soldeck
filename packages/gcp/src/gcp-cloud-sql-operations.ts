// Day-2 operations on Cloud SQL: start, stop, resize, replicas, backups, restores and clones into
// another environment, each submitted as one Cloud SQL operation and followed to its end.
import type { DatabaseRecoveryWindow } from '../../core/src/database-admin';
import { assertDatabaseRecoveryWindow, parseDatabasePointInTime } from '../../core/src/database-recovery';
import { createHash } from 'node:crypto';
import {
  CloudSqlSubmissionRejectedError,
  CloudSqlTerminalOperationError,
  InvalidOperationError,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  parseDatabaseInstanceName,
  parseDatabaseTransferParameters,
  type CloudSqlBackupSummary,
  type CloudSqlOperationHandle,
  type CloudSqlOperationSnapshot,
  type DatabaseBackupExecutionInput,
  type DatabaseBackupExecutionResult,
  type DatabaseCloneExecutionInput,
  type DatabaseCloneExecutionResult,
  type DatabaseOperationExecutionInput,
  type DatabaseOperationExecutionResult,
  type DatabaseRestoreExecutionInput,
  type DatabaseBackupDeleteExecutionInput,
  type DatabaseBackupDeleteExecutionResult,
  assertDeletableBackupType,
  backupAlreadyDeletedLog,
  DatabaseBackupNotFoundError,
  type DatabaseRestoreExecutionResult,
  type DurableDatabaseExecutionContext,
  defaultDiskGrowthLimitGb,
} from '@soldeck/core';
import { GcpCredentialsError } from './gcp-user-credentials';
import { type GcpOpsAdapterOptions, GcpUserTokenProvider } from './gcp-token-provider';
import {
  type CloudSqlBackupRunResource,
  type CloudSqlInstanceResource,
  type CloudSqlOperation,
  type CloudSqlRecoveryConfiguration,
  type ComputeNetworkResource,
  type ServiceNetworkingConnectionResource,
  isSoldeckManaged,
  SOLDECK_ENV_LABEL,
  SOLDECK_MANAGED_BY_LABEL,
} from './gcp-resource-shapes';
import { DEFINITIVE_REJECTION_STATUSES, GcpApiError } from './gcp-api-error';

export async function readCloudSqlRecoveryWindow(
  tokens: GcpUserTokenProvider, projectId: string, instanceUrl: string,
  configuration?: CloudSqlRecoveryConfiguration,
): Promise<DatabaseRecoveryWindow> {
  const window: DatabaseRecoveryWindow = {
    // Only MySQL reports a binary log, and on MySQL it is what point-in-time recovery reads.
    enabled: configuration?.pointInTimeRecoveryEnabled === true || configuration?.binaryLogEnabled === true,
    transactionLogRetentionDays: configuration?.transactionLogRetentionDays ?? null,
    earliestRecoveryTime: null,
    latestRecoveryTime: null,
    boundsSource: 'unknown',
    checkedAt: new Date().toISOString(),
  };
  if (!window.enabled) return window;
  try {
    const bounds = await tokens.requestJson<{ earliestRecoveryTime?: string; latestRecoveryTime?: string }>(
      projectId, instanceUrl + '/getLatestRecoveryTime',
    );
    const earliestRecoveryTime = parseDatabasePointInTime(bounds.earliestRecoveryTime) ?? null;
    const latestRecoveryTime = parseDatabasePointInTime(bounds.latestRecoveryTime) ?? null;
    return { ...window, earliestRecoveryTime, latestRecoveryTime,
      boundsSource: earliestRecoveryTime || latestRecoveryTime ? 'provider' : 'unknown' };
  } catch (error) {
    if (error instanceof GcpCredentialsError ||
        (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) throw error;
    return window;
  }
}

const TARGET_NETWORK_NOT_READY_MESSAGE =
  'Target environment networking is not ready. Provision a Managed Database or configure the target VPC and Private Services Access connection before cloning.';

class CloneLabelCleanupNotNeeded extends Error {}
class CloneLabelCleanupWarning extends Error {}

/**
 * The storage growth limit to give a clone: the one asked for, or the default for its disk size, never
 * below that size (0 stays no limit). Cloud SQL copies the source's setting, "no limit" too. Undefined
 * when the clone already has it or its disk does not grow by itself.
 */
function cloneGrowthLimit(clone: CloudSqlInstanceResource, requested: number | undefined): number | undefined {
  if (clone.settings?.storageAutoResize !== true) return undefined;
  const size = Number(clone.settings.dataDiskSizeGb);
  const knownSize = Number.isFinite(size) && size > 0 ? size : 0;
  const wanted = requested ?? defaultDiskGrowthLimitGb(knownSize || 10);
  const limit = wanted === 0 ? 0 : Math.max(wanted, knownSize);
  return Number(clone.settings.storageAutoResizeLimit ?? 0) === limit ? undefined : limit;
}

function describeGrowthLimit(limit: number) {
  return limit === 0 ? 'no limit' : `${limit} GB`;
}

function environmentNetworkName(organizationId: string, environmentId: string): string {
  const hash = createHash('sha256')
    .update(`${organizationId}/${environmentId}`)
    .digest('hex')
    .slice(0, 20);
  return `soldeck-${hash}`;
}

function parseGlobalNetworkRef(raw: string | undefined): { project: string; name: string } | null {
  if (!raw) return null;
  const match = raw.trim().match(/(?:^|\/)projects\/([^/]+)\/global\/networks\/([^/?#]+)$/);
  return match ? { project: match[1], name: match[2] } : null;
}

/**
 * The Cloud SQL half of the Day-2 operations adapter (`GcpDay2OperationsAdapter` adds Cloud Run,
 * Storage and Secret Manager). Abstract: it is half an adapter, so it cannot be made on its own.
 */
export abstract class GcpCloudSqlOperations {
  protected readonly tokenProvider: GcpUserTokenProvider;

  constructor(options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
  }

  private async submitCloudSqlMutation(
    projectId: string,
    url: string,
    init: RequestInit,
    action: string,
  ): Promise<CloudSqlOperationHandle> {
    let op: CloudSqlOperation;
    try {
      op = await this.tokenProvider.requestJson<CloudSqlOperation>(projectId, url, init);
    } catch (error) {
      if (error instanceof GcpCredentialsError) {
        throw new CloudSqlSubmissionRejectedError(`Cloud SQL ${action} did not start. ${error.message}`, 'SIGN_IN_REQUIRED');
      }
      if (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status)) {
        if (error.status === 409) {
          throw new CloudSqlSubmissionRejectedError(
            `Cloud SQL ${action} could not start because another operation is already running on this instance. Wait for it to finish and try again.`,
            '409',
          );
        }
        if (error.status === 403 || error.status === 401) {
          throw new CloudSqlSubmissionRejectedError(
            `Google Cloud refused the Cloud SQL ${action}. ${error.message}`,
            String(error.status),
          );
        }
        throw new CloudSqlSubmissionRejectedError(
          `Cloud SQL ${action} was rejected (HTTP ${error.status}). Check the instance configuration and try again.`,
          String(error.status),
        );
      }
      throw new OperationSubmissionUnknownError(
        `Cloud SQL ${action} submission outcome could not be confirmed due to a transient or transport error. Inspect Cloud SQL operation history before retrying.`,
      );
    }

    if (typeof op?.name !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(op.name)) {
      throw new OperationSubmissionUnknownError(
        `Cloud SQL ${action} returned an accepted response without a valid operation handle. Inspect Cloud SQL operation history before retrying.`,
      );
    }

    return { projectId, operationName: op.name };
  }

  async getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot> {
    const encodedProject = encodeURIComponent(handle.projectId);
    const encodedName = encodeURIComponent(handle.operationName);
    const op = await this.tokenProvider.requestJson<CloudSqlOperation>(
      handle.projectId,
      `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/operations/${encodedName}`,
    );

    if (op.status === 'PENDING' || op.status === 'RUNNING') {
      return { status: op.status, handle };
    }
    if (op.status === 'DONE') {
      const errors = (op.error?.errors ?? []).map(err => ({
        code: typeof err.code === 'string' && err.code.trim() ? err.code.trim() : 'CLOUD_SQL_ERROR',
        message: typeof err.message === 'string' && err.message.trim() ? err.message.trim() : 'Cloud SQL operation failed.',
      }));
      return {
        status: 'DONE',
        handle,
        ...(op.endTime ? { endTime: op.endTime } : {}),
        errors,
      };
    }

    throw new OperationDeferredError(
      'Cloud SQL returned an unrecognized operation status; will retry reconciliation.',
      { state: 'polling', providerOperation: handle },
    );
  }

  private async matchesProjectNetwork(
    rawRef: string | undefined,
    expectedProjectId: string,
    expectedNetworkName: string,
    resolveProjectNumber: () => Promise<string | null>,
  ): Promise<boolean> {
    const parsed = parseGlobalNetworkRef(rawRef);
    if (!parsed || parsed.name !== expectedNetworkName) return false;
    if (parsed.project === expectedProjectId) return true;
    if (!/^\d+$/.test(parsed.project)) return false;
    const projectNumber = await resolveProjectNumber();
    return projectNumber !== null && parsed.project === projectNumber;
  }

  private createProjectNumberResolver(projectId: string, selfLink?: string): () => Promise<string | null> {
    let cachedProjectNumber: string | null | undefined;
    const encodedProject = encodeURIComponent(projectId);
    return async (): Promise<string | null> => {
      if (cachedProjectNumber !== undefined) return cachedProjectNumber;
      const fromSelfLink = parseGlobalNetworkRef(selfLink);
      if (fromSelfLink && /^\d+$/.test(fromSelfLink.project)) {
        cachedProjectNumber = fromSelfLink.project;
        return cachedProjectNumber;
      }
      try {
        const project = await this.tokenProvider.requestJson<{ projectNumber?: string }>(
          projectId,
          `https://cloudresourcemanager.googleapis.com/v1/projects/${encodedProject}`,
        );
        cachedProjectNumber = project.projectNumber ? String(project.projectNumber) : null;
      } catch (error) {
        if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) {
          throw new InvalidOperationError(
            `Unable to verify target environment VPC networking in project "${projectId}": Google Cloud refused it for your Google account. ${error.message}`,
          );
        }
        cachedProjectNumber = null;
      }
      return cachedProjectNumber;
    };
  }

  private async verifyTargetNetworkReady(projectId: string, networkName: string): Promise<void> {
    const encodedProject = encodeURIComponent(projectId);
    const encodedNetwork = encodeURIComponent(networkName);

    let network: ComputeNetworkResource;
    try {
      network = await this.tokenProvider.requestJson<ComputeNetworkResource>(
        projectId,
        `https://compute.googleapis.com/compute/v1/projects/${encodedProject}/global/networks/${encodedNetwork}`,
      );
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) {
        throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
      }
      if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) {
        throw new InvalidOperationError(
          `Unable to verify target environment VPC networking in project "${projectId}": Google Cloud refused it for your Google account. ${error.message}`,
        );
      }
      throw new InvalidOperationError(
        `Could not verify target environment VPC networking in project "${projectId}". Check Compute Engine API access and try again.`,
      );
    }

    const expectedNetworkRef = `projects/${projectId}/global/networks/${networkName}`;
    let connectionsResponse: { connections?: ServiceNetworkingConnectionResource[] };
    try {
      connectionsResponse = await this.tokenProvider.requestJson<{
        connections?: ServiceNetworkingConnectionResource[];
      }>(
        projectId,
        `https://servicenetworking.googleapis.com/v1/services/servicenetworking.googleapis.com/connections?network=${encodeURIComponent(expectedNetworkRef)}`,
      );
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) {
        throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
      }
      if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) {
        throw new InvalidOperationError(
          `Unable to verify target environment Private Services Access in project "${projectId}": Google Cloud refused it for your Google account. ${error.message}`,
        );
      }
      throw new InvalidOperationError(
        `Could not verify target environment Private Services Access in project "${projectId}". Check Service Networking API access and try again.`,
      );
    }

    const resolveProjectNumber = this.createProjectNumberResolver(projectId, network.selfLink);

    const peerings = network.peerings ?? [];
    for (const connection of connectionsResponse.connections ?? []) {
      const hasRanges = Array.isArray(connection.reservedPeeringRanges) && connection.reservedPeeringRanges.length > 0;
      if (!hasRanges || !connection.peering) continue;
      const networkMatches = await this.matchesProjectNetwork(
        connection.network,
        projectId,
        networkName,
        resolveProjectNumber,
      );
      if (!networkMatches) continue;
      const matchingPeering = peerings.find(p => p.name === connection.peering);
      if (matchingPeering?.state === 'ACTIVE') {
        return;
      }
    }

    throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
  }

  async inspectExternalReplica(projectId: string, instanceName: string): Promise<string> {
    const url = 'https://sqladmin.googleapis.com/v1/projects/' + encodeURIComponent(projectId) +
      '/instances/' + encodeURIComponent(instanceName);
    const replica = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(projectId, url);
    if (isSoldeckManaged(replica.settings?.userLabels) ||
        replica.instanceType !== 'READ_REPLICA_INSTANCE' || !replica.masterInstanceName) {
      throw new InvalidOperationError('Select an external Cloud SQL read replica with a primary instance.');
    }
    return replica.masterInstanceName;
  }

  async executeDatabaseOperation(
    input: DatabaseOperationExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseOperationExecutionResult> {
    const projectId = input.projectId;
    const instance = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(input.nativeName)}`;
    const action = input.operationType.slice(3);
    let url = `${instance}/${action}`;
    let method = 'POST';
    let body: object | undefined;

    try {
      await context.runCloudSqlStep('primary', {
        prepare: async () => {
          switch (input.operationType) {
            case 'db_start':
            case 'db_stop':
              url = instance;
              method = 'PATCH';
              body = { settings: { activationPolicy: input.operationType === 'db_start' ? 'ALWAYS' : 'NEVER' } };
              break;
            case 'db_promote_replica':
              if (input.ownership !== 'external' ||
                  await this.inspectExternalReplica(projectId, input.nativeName) !== input.masterInstanceName) {
                throw new InvalidOperationError('The read replica primary changed before promotion.');
              }
              url = instance + '/promoteReplica';
              break;
            case 'db_restart':
              break;
            case 'db_failover': {
              const { state, settings } = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(projectId, instance);
              if (settings?.activationPolicy === 'NEVER') {
                throw new InvalidOperationError('Start the Cloud SQL instance before requesting failover.');
              }
              if (state !== 'RUNNABLE') {
                throw new InvalidOperationError('Failover requires a Cloud SQL instance in the RUNNABLE state.');
              }
              if (settings?.availabilityType !== 'REGIONAL') {
                throw new InvalidOperationError('Failover requires a regional high-availability Cloud SQL instance.');
              }
              if (!settings.settingsVersion || !/^\d+$/.test(settings.settingsVersion)) {
                throw new InvalidOperationError('Cloud SQL did not provide a settings version for failover.');
              }
              body = { failoverContext: { settingsVersion: settings.settingsVersion } };
              break;
            }
            case 'db_export':
            case 'db_import': {
              const { gsUri, fileType, databaseName, ...csvOptions } = parseDatabaseTransferParameters(input);
              const { serviceAccountEmailAddress } = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(projectId, instance);
              if (!serviceAccountEmailAddress) {
                throw new InvalidOperationError('Cloud SQL did not provide an instance service account for the storage transfer.');
              }
              const bucket = gsUri.slice('gs://'.length).split('/')[0];
              const exporting = input.operationType === 'db_export';
              const role = exporting ? 'roles/storage.objectCreator' : 'roles/storage.objectViewer';
              try {
                await context.ensureTemporaryBucketGrant({ projectId, bucket, member: `serviceAccount:${serviceAccountEmailAddress}`, role });
              } catch (error) {
                if (error instanceof InvalidOperationError) throw error;
                const bucketPurpose = exporting ? 'destination' : 'source';
                throw new InvalidOperationError(
                  `Could not grant ${role} to the Cloud SQL instance service account on the ${bucketPurpose} bucket "${bucket}". Your Google account needs storage.buckets.setIamPolicy on that bucket.`,
                );
              }
              const tableName = 'tableName' in csvOptions ? csvOptions.tableName : undefined;
              const selectTable = tableName?.split('.').map(identifier => `"${identifier}"`).join('.');
              body = exporting
                ? {
                    exportContext: {
                      uri: gsUri, fileType, databases: [databaseName],
                      ...(selectTable && { csvExportOptions: { selectQuery: `SELECT * FROM ${selectTable}` } }),
                    },
                  }
                : {
                    importContext: {
                      uri: gsUri, fileType, database: databaseName,
                      ...(tableName && { csvImportOptions: { table: tableName } }),
                    },
                  };
              break;
            }
          }
        },
        submit: () => this.submitCloudSqlMutation(
          projectId,
          url,
          { method, ...(body && { body: JSON.stringify(body) }) },
          action,
        ),
      });
    } catch (error) {
      if (
        error instanceof OperationDeferredError ||
        error instanceof OperationSubmissionUnknownError ||
        error instanceof CloudSqlSubmissionRejectedError ||
        error instanceof InvalidOperationError
      ) {
        throw error;
      }
      if (error instanceof CloudSqlTerminalOperationError) {
        throw new CloudSqlTerminalOperationError(
          `Cloud SQL ${action} failed. Check Cloud SQL operation history and this project's permissions.`,
          [],
          error.handle,
        );
      }
      if (error instanceof GcpApiError && error.status === 403) {
        throw new InvalidOperationError(
          `Google Cloud refused the Cloud SQL ${action} for your Google account. ${error.message}`,
        );
      }
      throw new InvalidOperationError(`Cloud SQL ${action} failed. Check Cloud SQL operation history and this project's permissions.`);
    }
    return { logs: [`Completed ${action} for Cloud SQL instance "${input.nativeName}".`] };
  }

  async listDatabaseBackups(projectId: string, instanceName: string): Promise<CloudSqlBackupSummary[]> {
    const url = new URL(`https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/backupRuns`);
    const seen = new Set<string>();
    const backups: CloudSqlBackupSummary[] = [];
    while (true) {
      const response = await this.tokenProvider.requestJson<{
        items?: CloudSqlBackupRunResource[];
        nextPageToken?: string;
      }>(projectId, url.toString());
      for (const item of response.items ?? []) {
        const id = typeof item.id === 'string' || Number.isSafeInteger(item.id) ? String(item.id) : '';
        backups.push({
          id,
          status: item.status ?? 'UNKNOWN',
          type: item.type?.trim() || 'UNKNOWN',
          ...(item.description ? { description: item.description } : {}),
          ...(item.startTime ? { startTime: item.startTime } : {}),
          ...(item.endTime ? { endTime: item.endTime } : {}),
        });
      }
      if (!response.nextPageToken) return backups;
      if (seen.has(response.nextPageToken)) {
        throw new InvalidOperationError(`Cloud SQL backup pagination cycle for ${projectId}/${instanceName}.`);
      }
      seen.add(response.nextPageToken);
      url.searchParams.set('pageToken', response.nextPageToken);
    }
  }

  async createDatabaseBackup(
    input: DatabaseBackupExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupExecutionResult> {
    const encodedProject = encodeURIComponent(input.projectId);
    const encodedInstance = encodeURIComponent(input.nativeName);
    const marker = `Soldeck on-demand backup (${input.operationId})`;

    await context.runCloudSqlStep('primary', {
      submit: () => this.submitCloudSqlMutation(
        input.projectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedInstance}/backupRuns`,
        { method: 'POST', body: JSON.stringify({ description: marker }) },
        'backup',
      ),
    });

    let backups: CloudSqlBackupSummary[];
    try {
      backups = await this.listDatabaseBackups(input.projectId, input.nativeName);
    } catch (error) {
      if (error instanceof InvalidOperationError) {
        throw new InvalidOperationError(
          `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. ${error.message} Inspect Cloud SQL backup history before retrying.`,
        );
      }
      throw new OperationDeferredError(
        `Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName} completed, but backup history could not be read yet; will retry verification.`,
        { state: 'postprocessing' },
      );
    }

    const matches = backups.filter(backup => backup.description === marker);
    if (matches.length > 1) {
      throw new OperationSubmissionUnknownError(
        `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. Multiple backup runs matched the marker. Inspect Cloud SQL backup history before retrying.`,
      );
    }
    const match = matches[0];
    if (!match) {
      throw new OperationDeferredError(
        `Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName} completed, waiting for the verified backup run to become visible.`,
        { state: 'postprocessing' },
      );
    }
    if (!/^[1-9][0-9]*$/.test(match.id)) {
      throw new InvalidOperationError(
        `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. The matching backup run ID is invalid. Inspect Cloud SQL backup history before retrying.`,
      );
    }
    if (match.status === 'PENDING' || match.status === 'RUNNING' || match.status === 'ENQUEUED') {
      throw new OperationDeferredError(
        `Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName} is still finalizing (${match.status}); will retry verification.`,
        { state: 'postprocessing' },
      );
    }
    if (match.status !== 'SUCCESSFUL') {
      throw new InvalidOperationError(
        `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. The matching backup run has status ${match.status}. Inspect Cloud SQL backup history before retrying.`,
      );
    }

    return {
      externalBackupId: match.id,
      sizeBytes: 0,
      logs: [
        `Requested Cloud SQL backup for ${input.ownership} Database "${input.nativeName}" in ${input.projectId}/${input.region}.`,
        `Backup "${match.id}" completed.`,
      ],
    };
  }

  /**
   * Deletes one on-demand backup run: GET backupRuns/{id} immediately before DELETE (refusing anything
   * not ON_DEMAND), then DELETE and wait for the Cloud SQL operation. A backup run that is already gone
   * (404 on the read or on the DELETE) finishes as success with `alreadyDeleted`.
   */
  async deleteDatabaseBackup(
    input: DatabaseBackupDeleteExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupDeleteExecutionResult> {
    if (!/^[1-9][0-9]*$/.test(input.externalBackupId)) {
      throw new InvalidOperationError('Select a valid Cloud SQL backup ID.');
    }
    const backupRunUrl = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/instances/${encodeURIComponent(input.nativeName)}/backupRuns/${encodeURIComponent(input.externalBackupId)}`;
    try {
      await context.runCloudSqlStep('primary', {
        prepare: async () => {
          let run: CloudSqlBackupRunResource & { instance?: string };
          try {
            run = await this.tokenProvider.requestJson<CloudSqlBackupRunResource & { instance?: string }>(input.projectId, backupRunUrl);
          } catch (error) {
            if (error instanceof GcpApiError && error.status === 404) throw new DatabaseBackupNotFoundError(input.externalBackupId);
            throw error;
          }
          if (String(run.id ?? '') !== input.externalBackupId ||
              (run.instance !== undefined && run.instance !== input.nativeName)) {
            throw new InvalidOperationError(
              `Cloud SQL returned a different backup run for ${input.externalBackupId} on ${input.projectId}/${input.nativeName}. Refresh the backup list.`,
            );
          }
          assertDeletableBackupType(input.externalBackupId, run.type);
        },
        submit: async () => {
          try {
            return await this.submitCloudSqlMutation(input.projectId, backupRunUrl, { method: 'DELETE' }, 'backup delete');
          } catch (error) {
            if (error instanceof CloudSqlSubmissionRejectedError && error.code === '404') {
              throw new DatabaseBackupNotFoundError(input.externalBackupId);
            }
            throw error;
          }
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
      logs: [
        `Deleted on-demand Cloud SQL backup ${input.externalBackupId} of ${input.ownership} Database "${input.nativeName}" in ${input.projectId}.`,
      ],
    };
  }

  async restoreDatabaseBackup(
    input: DatabaseRestoreExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseRestoreExecutionResult> {
    const encodedProject = encodeURIComponent(input.projectId);
    const encodedInstance = encodeURIComponent(input.targetNativeName);

    const completed = await context.runCloudSqlStep('primary', {
      prepare: async () => {
        const backups = await this.listDatabaseBackups(input.sourceProjectId, input.sourceNativeName);
        const matches = backups.filter(backup => backup.id === input.externalBackupId);
        if (!/^[1-9][0-9]*$/.test(input.externalBackupId) || matches.length !== 1 || matches[0].status !== 'SUCCESSFUL') {
          throw new InvalidOperationError(
            `Cloud SQL backup ${input.externalBackupId} is unavailable or unsuccessful on ${input.sourceProjectId}/${input.sourceNativeName}. Refresh the source backup list before retrying.`,
          );
        }
      },
      submit: () => this.submitCloudSqlMutation(
        input.projectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedInstance}/restoreBackup`,
        {
          method: 'POST',
          body: JSON.stringify({
            restoreBackupContext: {
              backupRunId: input.externalBackupId,
              project: input.sourceProjectId,
              instanceId: input.sourceNativeName,
            },
          }),
        },
        'restore',
      ),
    });

    return {
      restoredAt: completed.endTime ?? new Date().toISOString(),
      logs: [
        `Restoring Database "${input.targetNativeName}" in Environment "${input.targetEnvironmentName}" from backup "${input.externalBackupId}".`,
        `Database "${input.targetNativeName}" restore completed successfully.`,
      ],
    };
  }

  async cloneDatabase(
    input: DatabaseCloneExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseCloneExecutionResult> {
    const encodedSourceProject = encodeURIComponent(input.sourceProjectId);
    const encodedSourceInstance = encodeURIComponent(input.sourceNativeName);

    const destinationInstanceName = parseDatabaseInstanceName(input.targetNativeName);
    if (input.targetProjectId === input.sourceProjectId && destinationInstanceName === input.sourceNativeName) {
      throw new InvalidOperationError('Cannot clone a Database onto itself.');
    }
    if (input.targetRegion !== input.sourceRegion) {
      throw new InvalidOperationError(
        `Cross-region Cloud SQL cloning (${input.sourceRegion} → ${input.targetRegion}) is not supported by this workflow. Choose a target Environment in ${input.sourceRegion}.`,
      );
    }

    const expectedNetworkName = environmentNetworkName(input.organizationId, input.targetEnvironmentId);
    const expectedNetworkRef = `projects/${input.targetProjectId}/global/networks/${expectedNetworkName}`;
    const sameProjectSameEnvManaged =
      input.sourceOwnership === 'managed' &&
      input.sourceProjectId === input.targetProjectId &&
      input.sourceEnvironmentId !== null &&
      input.sourceEnvironmentId === input.targetEnvironmentId;

    const sourceUrl = 'https://sqladmin.googleapis.com/v1/projects/' + encodedSourceProject +
      '/instances/' + encodedSourceInstance;
    let cloneContext: Record<string, string> = { destinationInstanceName };

    const completed = await context.runCloudSqlStep('primary', {
      prepare: async () => {
        await this.verifyTargetNetworkReady(input.targetProjectId, expectedNetworkName);

        const sourceInstance = sameProjectSameEnvManaged || input.pointInTime
          ? await this.tokenProvider.requestJson<CloudSqlInstanceResource>(input.sourceProjectId, sourceUrl)
          : undefined;
        if (input.pointInTime) {
          const window = await readCloudSqlRecoveryWindow(
            this.tokenProvider, input.sourceProjectId, sourceUrl, sourceInstance?.settings?.backupConfiguration,
          );
          assertDatabaseRecoveryWindow(input.pointInTime, window);
        }

        let destinationContext: Record<string, string>;
        if (sameProjectSameEnvManaged) {
          const resolveProjectNumber = this.createProjectNumberResolver(input.targetProjectId);
          const sourceMatches = await this.matchesProjectNetwork(
            sourceInstance?.settings?.ipConfiguration?.privateNetwork,
            input.targetProjectId,
            expectedNetworkName,
            resolveProjectNumber,
          );
          if (!sourceMatches) {
            throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
          }
          destinationContext = { destinationInstanceName };
        } else {
          destinationContext = {
            destinationInstanceName,
            ...(input.targetProjectId !== input.sourceProjectId
              ? { destinationProject: input.targetProjectId }
              : {}),
            destinationNetwork: expectedNetworkRef,
          };
        }
        cloneContext = { ...destinationContext, ...(input.pointInTime ? { pointInTime: input.pointInTime } : {}) };
      },
      submit: () => this.submitCloudSqlMutation(
        input.sourceProjectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodedSourceProject}/instances/${encodedSourceInstance}/clone`,
        {
          method: 'POST',
          body: JSON.stringify({ cloneContext }),
        },
        'clone',
      ),
    });

    const clonedAt = completed.endTime ?? new Date().toISOString();
    const baseResult = {
      ...(input.pointInTime ? { pointInTime: input.pointInTime } : {}),
      sourceOwnership: input.sourceOwnership,
      sourceDatabaseId: input.sourceDatabaseId,
      sourceDatabaseName: input.sourceNativeName,
      targetProjectId: input.targetProjectId,
      targetInstanceName: destinationInstanceName,
      created: true as const,
      clonedAt,
    };

    const logs = [
      `Cloning ${input.sourceOwnership} Database "${input.sourceNativeName}" (${input.sourceProjectId}/${input.sourceRegion}) into "${destinationInstanceName}" (${input.targetProjectId}/${input.targetRegion}).`,
    ];

    await context.recordProgress(
      { ...baseResult, ownershipLabelCleanup: 'pending', warnings: [] },
      [`Cloud SQL created clone "${destinationInstanceName}" in ${input.targetProjectId}/${input.targetRegion}; checking inherited ownership labels.`],
    );

    const destination = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(input.targetProjectId)}/instances/${encodeURIComponent(destinationInstanceName)}`;
    const cleanupWarning = (message: string): DatabaseCloneExecutionResult => ({
      ...baseResult,
      ownershipLabelCleanup: 'failed',
      warnings: [{ code: 'CLONE_OWNERSHIP_LABEL_CLEANUP_FAILED', message }],
      logs: [
        ...logs,
        `Cloud SQL created clone "${destinationInstanceName}" in Environment "${input.targetEnvironmentName}".`,
        `Warning: ${message}`,
      ],
    });

    // The same PATCH removes inherited ownership labels and sets the clone's storage growth limit.
    // On a resumed run prepare does not run again: labels count as inherited, the limit is read back below.
    let labelsInherited = true;
    let growthLimit: number | undefined;
    let keptLimit: number | undefined;
    try {
      await context.runCloudSqlStep('clone_label_cleanup', {
        prepare: async () => {
          let cloned: CloudSqlInstanceResource;
          try {
            cloned = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(
              input.targetProjectId,
              destination,
            );
          } catch {
            throw new CloneLabelCleanupWarning(
              `Cloud SQL created clone "${destinationInstanceName}", but Soldeck could not read its labels to verify inherited ownership removal, nor set its storage growth limit. Inspect labels and the storage growth limit in Cloud SQL.`,
            );
          }
          labelsInherited = isSoldeckManaged(cloned.settings?.userLabels ?? {});
          growthLimit = cloneGrowthLimit(cloned, input.storageGrowthLimitGb);
          keptLimit = cloned.settings?.storageAutoResize === true ? Number(cloned.settings.storageAutoResizeLimit ?? 0) : undefined;
          if (!labelsInherited && growthLimit === undefined) {
            throw new CloneLabelCleanupNotNeeded();
          }
        },
        submit: () => this.submitCloudSqlMutation(
          input.targetProjectId,
          destination,
          {
            method: 'PATCH',
            body: JSON.stringify({
              settings: {
                ...(labelsInherited ? {
                  userLabels: {
                    [SOLDECK_MANAGED_BY_LABEL]: null,
                    [SOLDECK_ENV_LABEL]: null,
                    'soldeck-org': null,
                    // A clone must not claim the source's install either.
                    'soldeck-install': null,
                  },
                } : {}),
                // int64 in the Cloud SQL Admin API, sent as a string.
                ...(growthLimit === undefined ? {} : { storageAutoResizeLimit: String(growthLimit) }),
              },
            }),
          },
          'clone label cleanup',
        ),
      });
    } catch (error) {
      if (error instanceof CloneLabelCleanupNotNeeded) {
        return {
          ...baseResult,
          ownershipLabelCleanup: 'not_needed',
          warnings: [],
          ...(keptLimit === undefined ? {} : { storageGrowthLimitGb: keptLimit }),
          logs: [
            ...logs,
            ...(keptLimit === undefined ? [] : [`Storage growth limit of the clone: ${describeGrowthLimit(keptLimit)}.`]),
            `Database clone "${destinationInstanceName}" into Environment "${input.targetEnvironmentName}" completed successfully.`,
          ],
        };
      }
      if (error instanceof OperationDeferredError || error instanceof OperationSubmissionUnknownError) {
        throw error;
      }
      if (error instanceof CloneLabelCleanupWarning) {
        return cleanupWarning(error.message);
      }
      if (
        error instanceof CloudSqlTerminalOperationError ||
        error instanceof CloudSqlSubmissionRejectedError ||
        error instanceof InvalidOperationError
      ) {
        return cleanupWarning(
          `Cloud SQL created clone "${destinationInstanceName}", but removing inherited Soldeck ownership labels failed. Remove the managed-by, soldeck-org, soldeck-env, and soldeck-install labels in Cloud SQL if needed.`
          + (growthLimit === undefined ? '' : ` Its storage growth limit was not set to ${describeGrowthLimit(growthLimit)} either; set it in Cloud SQL.`),
        );
      }
      // Unexpected errors (e.g., durable handle-persistence failure or lease loss) must propagate
      // so the operation stays running and retains its reservation rather than reporting success.
      throw error;
    }

    // Verify labels were actually cleared after the cleanup PATCH reached DONE.
    let appliedLimit: number | undefined;
    try {
      const verified = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(
        input.targetProjectId,
        destination,
      );
      if (isSoldeckManaged(verified.settings?.userLabels ?? {})) {
        return cleanupWarning(
          `Cloud SQL created clone "${destinationInstanceName}", but Soldeck ownership labels remain present after cleanup. Remove them manually in Cloud SQL.`,
        );
      }
      appliedLimit = verified.settings?.storageAutoResize === true ? Number(verified.settings.storageAutoResizeLimit ?? 0) : undefined;
    } catch {
      return cleanupWarning(
        `Cloud SQL created clone "${destinationInstanceName}" and label cleanup completed, but Soldeck could not re-read the clone to verify labels. Inspect labels in Cloud SQL.`,
      );
    }

    return {
      ...baseResult,
      ownershipLabelCleanup: labelsInherited ? 'succeeded' : 'not_needed',
      warnings: [],
      ...(appliedLimit === undefined ? {} : { storageGrowthLimitGb: appliedLimit }),
      logs: [
        ...logs,
        ...(appliedLimit === undefined ? [] : [`Storage growth limit of the clone: ${describeGrowthLimit(appliedLimit)}.`]),
        `Database clone "${destinationInstanceName}" into Environment "${input.targetEnvironmentName}" completed successfully${labelsInherited ? ' (inherited ownership labels removed)' : ''}.`,
      ],
    };
  }

}
