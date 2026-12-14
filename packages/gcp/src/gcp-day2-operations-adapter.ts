// Day-2 operations: Cloud Run traffic and job runs, temporary bucket grants for a database transfer and
// Secret Manager versions, on top of the Cloud SQL operations (gcp-cloud-sql-operations.ts).
import {
  CloudRunOperationNotFoundError,
  InvalidOperationError,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  prepareServiceTraffic,
  type CloudRunOperationHandle,
  type DurableServiceTrafficExecutionContext,
  type LiveServiceTrafficSnapshot,
  type ServiceTrafficExecutionInput,
  type ServiceTrafficExecutionResult,
  settledServiceTrafficMatches,
  type Day2OperationsPort,
  type TemporaryBucketGrant,
  type ExternalSecretRotateInput,
  type ExternalSecretRotateResult,
  type RunJobExecutionInput,
  type RunJobExecutionResult,
  type SecretValuePort,
  type SecretValueTarget,
} from '@soldeck/core';
import { GcpCredentialsError } from './gcp-user-credentials';
import type { GcpOpsAdapterOptions, GcpUserTokenProvider } from './gcp-token-provider';
import {
  type CloudRunExecutionResource,
  type CloudRunRevisionResource,
  type CloudRunServiceResource,
  type LongRunningOperation,
  type StorageIamPolicy,
  shortResourceName,
} from './gcp-resource-shapes';
import { DEFINITIVE_REJECTION_STATUSES, GcpApiError } from './gcp-api-error';
import { cloudRunServiceUrl, observeCloudRunTraffic, pollCloudRunOperation, readyCloudRunRevision } from './gcp-cloud-run';
import { fetchCloudLogPage } from './gcp-cloud-logging';
import { GcpCloudSqlOperations } from './gcp-cloud-sql-operations';

export type { CloudSqlBackupSummary } from '../../core/src/operations';

export class GcpDay2OperationsAdapter extends GcpCloudSqlOperations implements Day2OperationsPort, SecretValuePort {
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;

  constructor(options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    super(options, tokenProvider);
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 450;
  }

  async readServiceTrafficState(projectId: string, region: string, nativeName: string): Promise<LiveServiceTrafficSnapshot> {
    const url = cloudRunServiceUrl(projectId, region, nativeName);
    const [service, revisions] = await Promise.all([
      this.tokenProvider.requestJson<CloudRunServiceResource>(projectId, url),
      this.tokenProvider.requestJson<{ revisions?: CloudRunRevisionResource[] }>(projectId, `${url}/revisions?pageSize=100`),
    ]);
    return {
      etag: service.etag,
      reconciling: service.reconciling === true,
      latestReadyRevision: shortResourceName(service.latestReadyRevision) || undefined,
      readyRevisions: (revisions.revisions ?? []).filter(readyCloudRunRevision).map(revision => shortResourceName(revision.name)),
      desiredTraffic: observeCloudRunTraffic(service.traffic),
      effectiveTraffic: observeCloudRunTraffic(service.trafficStatuses),
    };
  }

  async pollCloudRunOperation(handle: CloudRunOperationHandle) {
    try {
      const op = await this.tokenProvider.requestJson<LongRunningOperation<Record<string, unknown>>>(
        handle.projectId, `https://run.googleapis.com/v2/${handle.operationName}`,
      );
      return { done: op.done === true, error: op.error ? op.error.message ?? 'Cloud Run operation failed.' : undefined, response: op.response };
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) {
        throw new CloudRunOperationNotFoundError('Cloud Run did not find the recorded operation.');
      }
      throw error;
    }
  }

  async updateServiceTraffic(input: ServiceTrafficExecutionInput, context: DurableServiceTrafficExecutionContext): Promise<ServiceTrafficExecutionResult> {
    const { projectId, region, nativeName } = input;
    const url = cloudRunServiceUrl(projectId, region, nativeName);
    const read = () => this.readServiceTrafficState(projectId, region, nativeName);
    const { previousTraffic, snapshot } = await context.runCloudRunTrafficStep('service-traffic', {
      prepare: async () => {
        const live = await read();
        const missing = [...new Set(input.desiredTraffic.map(target => target.revision))]
          .filter(revision => !live.readyRevisions.includes(revision));
        await Promise.all(missing.map(async revision => {
          try {
            const resource = await this.tokenProvider.requestJson<CloudRunRevisionResource>(
              projectId, `${url}/revisions/${encodeURIComponent(revision)}`,
            );
            if (readyCloudRunRevision(resource)) live.readyRevisions.push(revision);
          } catch (error) {
            if (!(error instanceof GcpApiError && error.status === 404)) throw error;
          }
        }));
        if (!live.etag) throw new InvalidOperationError('Cloud Run did not return a Service etag.');
        return prepareServiceTraffic(input, live);
      },
      submit: async ({ finalTraffic, etag }) => {
        try {
          const op = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunServiceResource>>(
            projectId, `${url}?updateMask=traffic`, {
              method: 'PATCH',
              body: JSON.stringify({
                etag,
                traffic: finalTraffic.map(target => ({ ...target, type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' })),
              }),
            },
          );
          if (!op.name) throw new OperationSubmissionUnknownError('Cloud Run did not return an operation handle.');
          return { projectId, operationName: op.name };
        } catch (error) {
          if (error instanceof GcpApiError && [409, 412].includes(error.status)) {
            throw new InvalidOperationError('Cloud Run rejected the traffic update because the Service changed or is busy. Refresh before retrying.');
          }
          if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status))) {
            throw new InvalidOperationError(error.message);
          }
          throw error;
        }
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
      etag: snapshot.etag, logs: [`Verified traffic on Cloud Run Service "${nativeName}".`] };
  }

  private bucketIamUrl(bucket: string) {
    return `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/iam`;
  }

  private readBucketPolicy(grant: TemporaryBucketGrant) {
    return this.tokenProvider.requestJson<StorageIamPolicy>(grant.projectId,
      `${this.bucketIamUrl(grant.bucket)}?optionsRequestedPolicyVersion=3`);
  }

  async inspectBucketTransferGrant(grant: TemporaryBucketGrant) {
    const { projectId, bucket, role, member } = grant;
    const [metadata, project] = await Promise.all([
      this.tokenProvider.requestJson<{
        projectNumber?: string;
        iamConfiguration?: { uniformBucketLevelAccess?: { enabled?: boolean } };
      }>(projectId,
        `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}?fields=projectNumber,iamConfiguration`),
      this.tokenProvider.requestJson<{ projectNumber?: string }>(projectId,
        `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`),
    ]);
    if (!project.projectNumber || !metadata.projectNumber ||
        String(metadata.projectNumber) !== String(project.projectNumber)) {
      throw new InvalidOperationError('Choose a Cloud Storage bucket in the database Cloud Project.');
    }
    const uniformBucketLevelAccess = metadata.iamConfiguration?.uniformBucketLevelAccess?.enabled === true;
    if (!uniformBucketLevelAccess) return { uniformBucketLevelAccess, hasUnconditionalGrant: false };
    const policy = await this.readBucketPolicy(grant);
    return {
      uniformBucketLevelAccess,
      hasUnconditionalGrant: policy.bindings?.some(binding =>
        binding.role === role && !binding.condition && binding.members.includes(member)) ?? false,
    };
  }

  ensureOwnedBucketTransferGrant(grant: TemporaryBucketGrant, title: string, expression: string) {
    return this.updateOwnedBucketTransferGrant(grant, title, expression, true);
  }

  removeOwnedBucketTransferGrant(grant: TemporaryBucketGrant, title: string, expression: string) {
    return this.updateOwnedBucketTransferGrant(grant, title, expression, false);
  }

  private async updateOwnedBucketTransferGrant(grant: TemporaryBucketGrant, title: string, expression: string, add: boolean) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let policy: StorageIamPolicy;
      try {
        policy = await this.readBucketPolicy(grant);
      } catch (error) {
        if (!add && error instanceof GcpApiError && error.status === 404) return;
        throw error;
      }
      const bindings = policy.bindings ?? [];
      const owned = bindings.find(binding => binding.role === grant.role &&
        binding.condition?.title === title && binding.condition.expression === expression &&
        binding.members.includes(grant.member));
      if (Boolean(owned) === add) return;
      if (!policy.etag) throw new InvalidOperationError('Cloud Storage did not provide an IAM policy etag for the bucket.');
      if (add) {
        bindings.push({ role: grant.role, members: [grant.member], condition: { title, expression } });
      } else if (owned) {
        owned.members = owned.members.filter(member => member !== grant.member);
        if (!owned.members.length) bindings.splice(bindings.indexOf(owned), 1);
      }
      try {
        await this.tokenProvider.requestJson<StorageIamPolicy>(grant.projectId, this.bucketIamUrl(grant.bucket), {
          method: 'PUT',
          body: JSON.stringify({ ...policy, version: 3, bindings }),
        });
        return;
      } catch (error) {
        if (!(error instanceof GcpApiError)) throw error;
        if (!add && error.status === 404) return;
        if (![409, 412].includes(error.status) || attempt === 2) throw error;
      }
    }
  }

  async runJob(input: RunJobExecutionInput): Promise<RunJobExecutionResult> {
    const encodedProject = encodeURIComponent(input.projectId);
    const encodedRegion = encodeURIComponent(input.region);
    const encodedName = encodeURIComponent(input.nativeName);

    const body =
      input.args.length > 0
        ? { overrides: { containerOverrides: [{ args: input.args }] } }
        : {};

    const op = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      input.projectId,
      `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}:run`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );

    const completed = await pollCloudRunOperation(
      this.tokenProvider,
      input.projectId,
      op,
      this.pollIntervalMs,
      this.maxPollAttempts,
    );

    const executionName = shortResourceName(
      completed.response?.name ??
        (typeof completed.metadata?.name === 'string' ? completed.metadata.name : undefined),
    );
    const failed = (completed.response?.failedCount ?? 0) > 0;
    const exitCode = failed ? 1 : 0;

    let fetchedLogs: string[] = [];
    if (executionName) {
      const entries = await fetchCloudLogPage(
        this.tokenProvider,
        input.projectId,
        `resource.type="cloud_run_job" AND resource.labels.job_name="${input.nativeName}" AND labels."run.googleapis.com/execution_name"="${executionName}"`,
        50,
      ).then(page => page.entries).catch(() => []);
      fetchedLogs = entries.map(entry => `[${entry.severity}] ${entry.message}`);
    }

    return {
      exitCode,
      ...(executionName ? { executionName } : {}),
      logs: [
        `Executed ${input.ownership} Cloud Run Job "${input.nativeName}" (${executionName || 'completed'}) with exit code ${exitCode}.`,
        ...fetchedLogs,
      ],
    };
  }

  async addExternalSecretVersion(
    input: ExternalSecretRotateInput,
  ): Promise<ExternalSecretRotateResult> {
    return this.addSecretVersion(input.projectId, input.nativeName, input.secretValue);
  }

  async writeVersion(target: SecretValueTarget, value: string): Promise<{ version: string }> {
    return this.addSecretVersion(target.projectId, target.name, value);
  }

  private async addSecretVersion(
    projectId: string,
    secretName: string,
    secretValue: string,
  ): Promise<{ version: string }> {
    const encodedProject = encodeURIComponent(projectId);
    const encodedSecret = encodeURIComponent(secretName);
    const encodedPayload = Buffer.from(secretValue, 'utf8').toString('base64');

    const response = await this.tokenProvider.requestJson<{ name?: string }>(
      projectId,
      `https://secretmanager.googleapis.com/v1/projects/${encodedProject}/secrets/${encodedSecret}:addVersion`,
      {
        method: 'POST',
        body: JSON.stringify({
          payload: {
            data: encodedPayload,
          },
        }),
      },
      [secretValue],
    );

    const version = shortResourceName(response.name);
    if (!version) {
      throw new GcpApiError(
        `Secret Manager did not return a version identifier for "${secretName}".`,
        500,
        'secretmanager.googleapis.com',
      );
    }
    return { version };
  }
}
