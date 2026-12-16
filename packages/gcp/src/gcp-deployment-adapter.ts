// Deployments: building an image with Cloud Build, rolling it out to a Cloud Run service or job, and
// running a migration job.
import { createHash } from 'node:crypto';
import type { GitHubAppClient } from '@soldeck/core/github-app';
import {
  ImageLookupError, isCloudRunReportOf, parseImageReference, parsePinnedImage, pullThroughRepositoryOfDeployment,
} from '@soldeck/core/image-reference';
import { RegistryImageResolver } from './image-resolver';
import { ensurePullThroughRepository } from './pull-through-repository';
import {
  isValidCloudRunRevisionName,
  InvalidOperationError,
  soldeckArtifactRepository,
  parseServiceTrafficTargets,
  BuildPending,
  BuildRejected,
  MigrationRejected,
  DeploymentConflict,
  type BuildHooks,
  type StagedBuildSource,
  JobRolloutPending,
  JobRolloutRejected,
  type JobRolloutHooks,
  ServiceRolloutPending,
  type RolloutReason,
  ServiceRolloutRejected,
  type ServiceRolloutCheckpoint,
  type ServiceRolloutHooks,
  type ServiceTrafficTarget,
  effectiveTrafficMatches,
  desiredTrafficConfigurationsMatch,
  type DeploymentExecution,
  type DeploymentExecutionPort,
  type DeploymentLog,
} from '@soldeck/core';
import { GcpCredentialsError } from './gcp-user-credentials';
import { isTransientAnswer } from './transient-read';
import { stageGitHubAppSource } from './github-app-build-source';
import { type GcpOpsAdapterOptions, GcpUserTokenProvider } from './gcp-token-provider';
import { DEFINITIVE_REJECTION_STATUSES, GcpApiError } from './gcp-api-error';
import {
  type CloudRunExecutionResource,
  type CloudRunJobResource,
  type CloudRunRevisionResource,
  type CloudRunServiceResource,
  type LongRunningOperation,
  type StorageIamPolicy,
  shortResourceName,
  sleep,
} from './gcp-resource-shapes';
import {
  cloudRunServiceUrl,
  migrationExecutionOutcome,
  observeCloudRunTraffic,
  pollCloudRunOperation,
  readyCloudRunRevision,
} from './gcp-cloud-run';

interface CloudBuildSource {
  gitSource?: { url?: string; revision?: string };
  storageSource?: Partial<Omit<StagedBuildSource, 'directory'>>;
}

interface CloudBuildResource {
  tags?: string[];
  images?: string[];
  steps?: { name?: string; entrypoint?: string; args?: string[]; dir?: string }[];
  source?: CloudBuildSource;
  id?: string;
  status?:
    | 'STATUS_UNKNOWN'
    | 'PENDING'
    | 'QUEUED'
    | 'WORKING'
    | 'SUCCESS'
    | 'FAILURE'
    | 'INTERNAL_ERROR'
    | 'TIMEOUT'
    | 'CANCELLED'
    | 'EXPIRED';
  statusDetail?: string;
  logUrl?: string;
  results?: {
    images?: Array<{ name?: string; digest?: string }>;
  };
}

interface GcpDeploymentAdapterOptions extends GcpOpsAdapterOptions {
  /** Returns log lines for changes it made on the way (APIs turned on). */
  prepareImageBuild?: (projectId: string, region: string) => Promise<readonly string[] | void>;
  githubApp?: Pick<GitHubAppClient, 'repositoryToken'>;
  githubAppSourceBucket?: string;
  githubAppSourceBucketProject?: string;
  githubArchiveFetch?: typeof fetch;
  /**
   * Image cleanup around every rollout of an image (image-cleanup.ts). `beforeRollout` removes
   * Soldeck's "unused" mark from the image before a revision or job can use it; when it throws,
   * nothing is rolled out. `afterRollout` runs after the rollout, also when it failed (it may have
   * created the revision first), and returns log lines; it never fails the deploy.
   */
  imageCleanup?: {
    beforeRollout(execution: DeploymentExecution, image: string): Promise<readonly string[] | void>;
    afterRollout(execution: DeploymentExecution, image: string): Promise<readonly string[]>;
  };
}

const githubSourceBucketLabel = 'soldeck-github-app-source';
const githubSourceRetentionDays = 3;

interface GitHubSourceBucket {
  softDeletePolicy?: { retentionDurationSeconds?: string };
  projectNumber?: string;
  labels?: Record<string, string>;
  iamConfiguration?: {
    publicAccessPrevention?: string;
    uniformBucketLevelAccess?: { enabled?: boolean };
  };
  lifecycle?: { rule?: Array<{
    action: { type: string };
    condition: Record<string, unknown>;
  }> };
}

function isPrivateGitHubSourceBucket(bucket: GitHubSourceBucket): boolean {
  return bucket.iamConfiguration?.publicAccessPrevention === 'enforced' &&
    bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled === true;
}

export class GcpDeploymentExecutionAdapter implements DeploymentExecutionPort {
  private readonly tokenProvider: GcpUserTokenProvider;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  /** Registry reads, only to prove a candidate's image once its template moved on (`candidateRunsImage`). */
  private images?: RegistryImageResolver;

  constructor(private readonly options: GcpDeploymentAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 450;
  }

  private async githubRepositoryToken(execution: DeploymentExecution) {
    if (execution.source.sourceType !== 'git_cloud_build') return;
    const { githubInstallationId, githubRepositoryId, repo } = execution.source;
    if (!githubInstallationId && !githubRepositoryId) return;
    const { githubApp } = this.options;
    if (!githubApp || !githubInstallationId || !githubRepositoryId) {
      throw new DeploymentConflict('Configure GitHub App access for this deployment.');
    }
    return githubApp.repositoryToken(githubInstallationId, githubRepositoryId, repo);
  }

  async verifyGitSourceAccess(execution: DeploymentExecution): Promise<void> {
    await this.githubRepositoryToken(execution);
  }

  async prepareGitHubSourceBucket(execution: Pick<DeploymentExecution, 'projectId' | 'region'>): Promise<string> {
    const { projectId, region } = execution;
    const { githubAppSourceBucket, githubAppSourceBucketProject } = this.options;
    const shared = Boolean(githubAppSourceBucket && !githubAppSourceBucketProject);
    const bucket = githubAppSourceBucket && (shared || projectId === githubAppSourceBucketProject)
      ? githubAppSourceBucket
      : `${projectId}-github-app-source`;

    const project = encodeURIComponent(projectId);
    const bucketsUrl = 'https://storage.googleapis.com/storage/v1/b';
    const bucketUrl = `${bucketsUrl}/${encodeURIComponent(bucket)}`;
    const readBucket = () => this.tokenProvider.requestJson<GitHubSourceBucket>(projectId, bucketUrl);
    if (shared) {
      let existing: GitHubSourceBucket;
      try {
        existing = await readBucket();
      } catch (error) {
        if (error instanceof GcpApiError && error.status === 403) {
          throw new GcpApiError(`Your Google account doesn't have storage.buckets.get on the shared source bucket "${bucket}", so Soldeck cannot check its privacy settings.`, error.status, bucketUrl);
        }
        if (error instanceof GcpApiError && error.status === 404) {
          throw new GcpApiError(`The configured shared source bucket "${bucket}" is missing. Restore it or configure project-managed source storage.`, error.status, bucketUrl);
        }
        throw error;
      }
      if (!isPrivateGitHubSourceBucket(existing)) {
        throw new DeploymentConflict('The shared GitHub App source bucket requires enforced public access prevention and uniform bucket-level access.');
      }
      return bucket;
    }

    const prefix = `soldeck-github-app/${projectId}/`;
    const [target, identity] = await Promise.all([
      this.tokenProvider.requestJson<{ projectNumber?: string }>(projectId,
        `https://cloudresourcemanager.googleapis.com/v1/projects/${project}`),
      this.tokenProvider.requestJson<{ serviceAccountEmail?: string }>(projectId,
        `https://cloudbuild.googleapis.com/v1/projects/${project}/locations/global/defaultServiceAccount`),
    ]);
    const projectNumber = target.projectNumber;
    const email = identity.serviceAccountEmail?.split('/').at(-1);
    if (!projectNumber || !/^\d+$/.test(projectNumber) ||
        (email !== `${projectNumber}@cloudbuild.gserviceaccount.com` &&
          email !== `${projectNumber}-compute@developer.gserviceaccount.com`)) {
      throw new DeploymentConflict('Could not identify the default Cloud Build service account in the target Cloud Project.');
    }

    let metadata: GitHubSourceBucket;
    try {
      metadata = await readBucket();
    } catch (error) {
      if (!(error instanceof GcpApiError) || error.status !== 404) throw error;
      try {
        metadata = await this.tokenProvider.requestJson<GitHubSourceBucket>(projectId, `${bucketsUrl}?project=${project}`, {
          method: 'POST',
          body: JSON.stringify({
            name: bucket,
            location: region,
            labels: { 'soldeck-purpose': githubSourceBucketLabel },
            iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
            lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: githubSourceRetentionDays, matchesPrefix: [prefix] } }] },
            softDeletePolicy: { retentionDurationSeconds: '0' },
          }),
        });
      } catch (createError) {
        if (!(createError instanceof GcpApiError) || createError.status !== 409) throw createError;
        metadata = await readBucket();
      }
    }

    if (String(metadata.projectNumber) !== projectNumber ||
        metadata.labels?.['soldeck-purpose'] !== githubSourceBucketLabel ||
        !isPrivateGitHubSourceBucket(metadata) ||
        (metadata.softDeletePolicy?.retentionDurationSeconds ?? '0') !== '0' ||
        metadata.lifecycle?.rule?.length !== 1 ||
        !metadata.lifecycle.rule.some(({ action, condition }) => action.type === 'Delete' &&
          condition.age === githubSourceRetentionDays && Object.keys(condition).length === 2 &&
          Array.isArray(condition.matchesPrefix) && condition.matchesPrefix.includes(prefix))) {
      throw new DeploymentConflict('The configured GitHub App source bucket does not match the managed bucket ownership, privacy, or lifecycle settings.');
    }

    const role = 'roles/storage.objectViewer';
    const member = `serviceAccount:${email}`;
    const condition = {
      title: 'soldeck-github-app-build-source',
      expression: `resource.name.startsWith(${JSON.stringify(`projects/_/buckets/${bucket}/objects/${prefix}`)})`,
    };
    const iamUrl = `${bucketUrl}/iam`;
    for (let attempt = 1; ; attempt++) {
      const policy = await this.tokenProvider.requestJson<StorageIamPolicy>(projectId,
        `${iamUrl}?optionsRequestedPolicyVersion=3`);
      const bindings = policy.bindings ?? [];
      const grant = bindings.find(binding => binding.role === role &&
        binding.condition?.title === condition.title && binding.condition.expression === condition.expression);
      if (grant?.members.includes(member)) return bucket;
      if (!policy.etag) throw new Error('Cloud Storage did not provide a source bucket IAM policy etag.');
      if (grant) grant.members.push(member);
      else bindings.push({ role, members: [member], condition });

      try {
        await this.tokenProvider.requestJson<StorageIamPolicy>(projectId, iamUrl, {
          method: 'PUT',
          body: JSON.stringify({ ...policy, version: 3, bindings }),
        });
        return bucket;
      } catch (error) {
        if (!(error instanceof GcpApiError) || ![409, 412].includes(error.status) || attempt === 3) throw error;
      }
    }
  }

  async build(execution: DeploymentExecution, log: DeploymentLog, hooks?: BuildHooks): Promise<{ image: string }> {
    if (execution.source.sourceType !== 'git_cloud_build') throw new Error('Cloud Build needs a Git source.');
    const shortSha = execution.commitSha.slice(0, 12);
    const tag = `soldeck-deploy-${execution.deploymentId}`;
    const targetImage = `${execution.region}-docker.pkg.dev/${execution.projectId}/${soldeckArtifactRepository()}/${execution.resourceName}:${execution.deploymentId}`;
    const { githubRepositoryId } = execution.source;
    let staged: StagedBuildSource | undefined;
    let buildId = hooks?.buildId;
    const repositoryToken = await this.githubRepositoryToken(execution);
    if (!buildId && !hooks?.submitted && this.options.prepareImageBuild) {
      await log('Checking build APIs, image storage and build access before submitting Cloud Build.\n');
      for (const note of await this.options.prepareImageBuild(execution.projectId, execution.region) ?? []) await log(`${note}
`);
    }
    if (repositoryToken && githubRepositoryId) {
      const { githubArchiveFetch } = this.options;
      if (buildId) {
        if (!hooks?.stagedSource) throw new BuildPending('The Cloud Build submission is missing its stored source generation.');
        staged = hooks.stagedSource;
      } else if (!hooks?.submitted) {
        const githubAppSourceBucket = await this.prepareGitHubSourceBucket(execution);
        staged = await stageGitHubAppSource(execution, githubRepositoryId, repositoryToken,
          githubAppSourceBucket, this.tokenProvider, githubArchiveFetch);
      }
    }
    if (!buildId && hooks?.submitted) {
      throw new BuildPending(`Cloud Build submission is unconfirmed. Look for ${tag} in Google Cloud Build before recovering this Deployment.`);
    }
    const source: CloudBuildSource = staged
      ? { storageSource: { bucket: staged.bucket, object: staged.object, generation: staged.generation } }
      : { gitSource: { url: `https://github.com/${execution.source.repo}.git`, revision: execution.commitSha } };
    const buildBody =
      execution.source.buildStrategy === 'buildpacks'
        ? {
            source,
            steps: [
              {
                name: 'gcr.io/k8s-skaffold/pack',
                entrypoint: 'pack',
                args: ['build', targetImage, '--builder=gcr.io/buildpacks/builder:latest'],
                ...(staged ? { dir: staged.directory } : {}),
              },
            ],
            images: [targetImage],
            tags: ['soldeck', tag],
          }
        : {
            source,
            steps: [
              {
                name: 'gcr.io/cloud-builders/docker',
                args: ['build', '-t', targetImage, '.'],
                ...(staged ? { dir: staged.directory } : {}),
              },
            ],
            images: [targetImage],
            tags: ['soldeck', tag],
          };

    const buildsUrl = `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(execution.projectId)}/builds`;
    let current: CloudBuildResource;
    if (buildId) {
      current = await this.tokenProvider.requestJson<CloudBuildResource>(
        execution.projectId, `${buildsUrl}/${encodeURIComponent(buildId)}`,
      );
      const actualSource = current.source;
      const matchesSource = staged
        ? actualSource?.storageSource?.bucket === staged.bucket && actualSource.storageSource.object === staged.object &&
          actualSource.storageSource.generation === staged.generation
        : actualSource?.gitSource?.revision === execution.commitSha && actualSource.gitSource.url === source.gitSource?.url;
      const [expectedStep] = buildBody.steps;
      const actualStep = current.steps?.[0];
      if (current.steps?.length !== 1 || actualStep?.name !== expectedStep.name ||
        (actualStep.entrypoint || '') !== ('entrypoint' in expectedStep ? expectedStep.entrypoint : '') ||
        JSON.stringify(actualStep.args) !== JSON.stringify(expectedStep.args) ||
        (staged && actualStep.dir !== staged.directory) ||
        (!current.tags?.includes(tag) && (staged || !current.tags?.includes(`soldeck-deploy-${execution.deploymentId.slice(0, 8)}`))) ||
        !current.images?.includes(targetImage) || !matchesSource) {
        throw new BuildPending(`Cloud Build ${buildId} does not match the expected Git commit, build strategy, and image. Verify the build in Google Cloud.`);
      }
    } else {
      await log(
        `Triggering Cloud Build (${execution.source.buildStrategy}) for ${execution.source.repo}@${shortSha} in ${execution.projectId}...
`,
      );
      await this.tokenProvider.getAccessToken(execution.projectId);
      if (staged) await hooks?.saveIntent(staged);
      else await hooks?.saveIntent();
      const started = await this.tokenProvider.requestJson<{
        id?: string;
        metadata?: { build?: CloudBuildResource };
      }>(execution.projectId, buildsUrl, { method: 'POST', body: JSON.stringify(buildBody) }).catch(error => {
        if (hooks && error instanceof GcpApiError && [400, 401, 403, 404, 422].includes(error.status)) {
          throw new BuildRejected(error.message);
        }
        throw error;
      });
      buildId = started.metadata?.build?.id ?? started.id;
      if (!buildId) {
        throw new BuildPending(`Cloud Build did not return a build ID. Look for ${tag} in Google Cloud Build.`);
      }
      await hooks?.saveBuildId(buildId);
      await log(`Cloud Build ${buildId} queued.
`);
      current = started.metadata?.build ?? { id: buildId, status: 'QUEUED' };
    }

    let attempts = 0;

    while (
      current.status === undefined ||
      current.status === 'STATUS_UNKNOWN' ||
      current.status === 'PENDING' ||
      current.status === 'QUEUED' ||
      current.status === 'WORKING'
    ) {
      if (attempts >= this.maxPollAttempts) {
        throw new GcpApiError(`Timed out waiting for Cloud Build ${buildId}.`, 504, buildId);
      }
      attempts += 1;
      await sleep(this.pollIntervalMs);
      current = await this.tokenProvider.requestJson<CloudBuildResource>(
        execution.projectId,
        `${buildsUrl}/${encodeURIComponent(buildId)}`,
      );
    }

    if (current.status !== 'SUCCESS') {
      const detail = current.statusDetail ? `: ${current.statusDetail}` : '';
      await log(`Cloud Build ${buildId} failed (${current.status}${detail}).\n`);
      if (hooks) throw new BuildRejected(`Cloud Build ${buildId} ended with status ${current.status}${detail}.`);
      throw new GcpApiError(
        `Cloud Build ${buildId} ended with status ${current.status}${detail}.`,
        500,
        `cloudbuild/${buildId}`,
      );
    }

    const result = current.results?.images?.find(image => image.name === targetImage);
    if (!result?.digest || !/^sha256:[a-f0-9]{64}$/.test(result.digest)) {
      throw new BuildRejected('Cloud Build did not return the digest of the published image.');
    }
    const builtImage = `${targetImage.slice(0, targetImage.lastIndexOf(':'))}@${result.digest}`;
    await log(`Cloud Build ${buildId} succeeded. Image: ${builtImage}\n`);
    return { image: builtImage };
  }

  async migrate(
    execution: DeploymentExecution,
    job: { id: string; name: string },
    log: DeploymentLog,
    hooks?: { correlationId?: string; onOperationStarted?: (operationName: string) => Promise<void> },
  ): Promise<void> {
    const encodedProject = encodeURIComponent(execution.projectId);
    const encodedRegion = encodeURIComponent(execution.region);
    const encodedJob = encodeURIComponent(job.name);

    await log(`Starting pre-deploy migration Job "${job.name}" in ${execution.projectId}/${execution.region}...\n`);

    const jobUrl = `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedJob}`;
    const overridePermission = 'run.jobs.runWithOverrides';
    const supported = hooks?.correlationId
      ? await this.tokenProvider.requestJson<{ permissions?: string[] }>(execution.projectId, jobUrl + ':testIamPermissions', {
        method: 'POST', body: JSON.stringify({ permissions: [overridePermission] }), signal: AbortSignal.timeout(30_000),
      }).catch(error => {
        // A refusal means the account may not run the Job with overrides: it runs without the
        // correlation variable. A check that could not be answered (429 or 5xx after its retries)
        // stops here instead of starting the Job on a guess.
        if (error instanceof GcpApiError && isTransientAnswer(error.status)) throw error;
        return null;
      })
      : null;
    const body = hooks?.correlationId && supported?.permissions?.includes(overridePermission)
      ? { overrides: { containerOverrides: [{ env: [{ name: 'SOLDECK_MIGRATION_CORRELATION_ID', value: hooks.correlationId }] }] } }
      : {};
    const op = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      execution.projectId, jobUrl + ':run', { method: 'POST', body: JSON.stringify(body) },
    ).catch(error => {
      if (error instanceof GcpCredentialsError ||
          (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status))) {
        throw new MigrationRejected(error.message);
      }
      throw error;
    });

    if (op.name && hooks?.onOperationStarted) await hooks.onOperationStarted(op.name);
    await this.waitForMigration(execution.projectId, op, log, `Job "${job.name}"`);
  }

  async pollMigration(execution: DeploymentExecution, operationName: string, log: DeploymentLog): Promise<void> {
    await log(`Resuming pre-deploy migration operation ${operationName}...\n`);
    await this.waitForMigration(execution.projectId, { name: operationName }, log, `operation ${operationName}`);
  }

  async readMigrationOperation(execution: DeploymentExecution, operationName: string) {
    if (!/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/operations\/[a-zA-Z0-9_-]+$/.test(operationName)) {
      return 'unavailable' as const;
    }
    const current = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      execution.projectId, 'https://run.googleapis.com/v2/' + operationName,
      { signal: AbortSignal.timeout(10_000), redirect: 'error' },
    );
    const state = migrationExecutionOutcome(current);
    return state === 'failed' || state === 'succeeded' ? 'terminal' as const : state;
  }

  async verifyMigrationOperation(execution: DeploymentExecution, jobName: string, operationName: string,
    correlationId: string, submittedAt: Date) {
    const { projectId, region } = execution;
    const match = /^projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\/operations\/([a-zA-Z0-9_-]+)$/.exec(operationName);
    if (!match || match[2] !== region) return false;
    const path = `/locations/${region}/jobs/${jobName}`;
    const base = 'https://run.googleapis.com/v2/';
    const request = { signal: AbortSignal.timeout(10_000), redirect: 'error' as const };
    const job = await this.tokenProvider.requestJson<CloudRunJobResource>(projectId, base + 'projects/' + projectId + path, request);
    const canonicalProject = job.name?.endsWith(path) ? job.name.split('/')[1] : undefined;
    if (!canonicalProject || (canonicalProject !== projectId && !/^\d+$/.test(canonicalProject)) ||
        (match[1] !== projectId && match[1] !== canonicalProject)) return false;
    const operation = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      projectId, base + operationName, request,
    );
    const linkedExecution = operation.response?.name ?? operation.metadata?.name;
    if (typeof linkedExecution !== 'string') return false;
    const [, project, , location, , jobComponent, , runName] = linkedExecution.split('/');
    if (linkedExecution !== `projects/${project}/locations/${location}/jobs/${jobComponent}/executions/${runName}` ||
        (project !== projectId && project !== canonicalProject) || location !== region || jobComponent !== jobName ||
        !/^[a-z0-9-]{1,127}$/.test(runName)) return false;
    const run = await this.tokenProvider.requestJson<CloudRunExecutionResource>(projectId, base + linkedExecution, request);
    return (run.name === linkedExecution ||
      run.name === `projects/${canonicalProject}${path}/executions/${runName}`) &&
      !!run.createTime && Date.parse(run.createTime) >= submittedAt.getTime() - 5000 &&
      !!run.template?.containers?.some(container => container.env?.some(variable =>
        variable.name === 'SOLDECK_MIGRATION_CORRELATION_ID' && variable.value === correlationId));
  }

  private async waitForMigration(
    projectId: string,
    operation: LongRunningOperation<CloudRunExecutionResource>,
    log: DeploymentLog,
    label: string,
  ): Promise<void> {
    const completed = await pollCloudRunOperation(
      this.tokenProvider,
      projectId,
      operation,
      this.pollIntervalMs,
      this.maxPollAttempts,
      false,
    );
    if (completed.error) throw new MigrationRejected(completed.error.message ?? 'Cloud Run reported that the migration failed.');

    const executionName = shortResourceName(
      completed.response?.name ?? (typeof completed.metadata?.name === 'string' ? completed.metadata.name : undefined),
    );
    const outcome = migrationExecutionOutcome(completed);
    if (outcome === 'failed') {
      await log(`Pre-deploy migration ${label} failed (${executionName}).\n`);
      throw new MigrationRejected(`Pre-deploy migration ${label} failed in execution ${executionName}.`);
    }

    if (outcome !== 'succeeded') {
      throw new DeploymentConflict('Cloud Run did not verify a successful migration Job execution.');
    }

    await log(`Pre-deploy migration ${label} completed (${executionName || 'done'}).\n`);
  }

  async rollout(
    execution: DeploymentExecution,
    image: string,
    log: DeploymentLog,
    hooks: JobRolloutHooks,
  ): Promise<{ revisionName: string }> {
    if (execution.resourceType === 'service') throw new Error('Managed Service rollouts require a durable candidate checkpoint.');
    if (!hooks.checkpoint?.submitted) await this.preparePullThrough(execution, hooks.checkpoint?.image ?? image, log);
    for (const line of await this.options.imageCleanup?.beforeRollout(execution, hooks.checkpoint?.image ?? image) ?? []) await log(`${line}\n`);
    try {
      return await this.rolloutJob(execution, image, log, hooks);
    } finally {
      await this.afterImageRollout(execution, hooks.checkpoint?.image ?? image, log);
    }
  }

  /**
   * Before Cloud Run is told an image that is pulled through Soldeck's remote repository in the
   * execution's project and region (`soldeck-ghcr`, docs/adr/0020): the repository must be there.
   * Only for a pull-through deploy (the user gave a ghcr.io or quay.io reference): an Artifact Registry
   * image given by its own address is deployed as it is, whatever its repository is called.
   * It is created only when the user approved it with this deploy (`createPullThroughRepository`); a
   * missing one without approval fails the deploy with a plain message, and nothing is created. A
   * repository that could not be read or created yet (Google did not answer, or asked to slow down)
   * leaves the deploy waiting to try again: nothing was sent to Cloud Run, and the worker ends the
   * deployment as failed when its last try ends that way. A refusal that is final fails it at once.
   */
  private async preparePullThrough(execution: DeploymentExecution, image: string, log: DeploymentLog) {
    const reference = execution.source?.sourceType === 'image_digest' ? execution.source.imageReference : undefined;
    const target = pullThroughRepositoryOfDeployment(image, reference);
    if (!target) return;
    if (target.projectId !== execution.projectId || target.region !== execution.region) {
      throw new DeploymentConflict(`The image ${image} is in Soldeck's repository of another project or region. `
        + 'Deploy it again from this environment.');
    }
    const create = execution.source.sourceType === 'image_digest' && execution.source.createPullThroughRepository === true;
    try {
      const created = await ensurePullThroughRepository(this.tokenProvider, target, create,
        { pollIntervalMs: this.pollIntervalMs, maxPollAttempts: Math.min(this.maxPollAttempts, 120) });
      if (created) await log(`${created}\n`);
    } catch (error) {
      if (error instanceof ImageLookupError && ['unavailable', 'rate_limited', 'timeout'].includes(error.code)) {
        throw execution.resourceType === 'service' ? new ServiceRolloutPending(error.message) : new JobRolloutPending(error.message);
      }
      throw new DeploymentConflict(error instanceof Error ? error.message : String(error));
    }
  }

  /** Image cleanup after a rollout, whatever its outcome: log lines only, never a failure of the deploy. */
  private async afterImageRollout(execution: DeploymentExecution, image: string, log: DeploymentLog) {
    if (!this.options.imageCleanup) return;
    try {
      for (const line of await this.options.imageCleanup.afterRollout(execution, image)) await log(`${line}\n`);
    } catch (error) {
      await log(`Image cleanup could not check the images after this deploy: ${error instanceof Error ? error.message : String(error)}
`);
    }
  }

  private async rolloutJob(
    execution: DeploymentExecution,
    image: string,
    log: DeploymentLog,
    hooks: JobRolloutHooks,
  ): Promise<{ revisionName: string }> {
    // As for a Service: a Job runs only a pinned image, never a tag that may move (image-reference.ts).
    parsePinnedImage(image);
    const { projectId, resourceName } = execution;
    const url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(execution.region)}/jobs/${encodeURIComponent(resourceName)}`;
    const read = () => this.tokenProvider.requestJson<CloudRunJobResource>(projectId, url);
    const complete = async () => {
      // An image deploy has no commit: the image's digest names the update instead (never a bare "name-").
      const revisionName = `${resourceName}-${execution.commitSha.slice(0, 8) || /@sha256:([a-f0-9]{8})/.exec(image)?.[1] || 'image'}`;
      await log(`Updated Cloud Run Job "${resourceName}" (${revisionName}).\n`);
      return { revisionName };
    };

    let checkpoint = hooks.checkpoint;
    let operation: LongRunningOperation<CloudRunJobResource> | undefined;
    let pendingMessage = 'Cloud Run has not verified the requested Job image.';
    if (checkpoint?.submitted) {
      if (checkpoint.operationName) operation = { name: checkpoint.operationName };
    } else {
      const live = await read();
      const containers = live.template?.template?.containers;
      if (!live.etag || !containers?.length) {
        throw new JobRolloutPending('Cloud Run did not return the Job etag and containers needed to update its image.');
      }
      if (!checkpoint) {
        checkpoint = { image, etag: live.etag, submitted: false };
        await hooks.save(checkpoint);
      }
      const targetImage = checkpoint.image;
      await log(`Updating Cloud Run Job "${resourceName}" image to ${checkpoint.image}...\n`);
      await hooks.beforeMutation();
      checkpoint = { ...checkpoint, submitted: true };
      await hooks.save(checkpoint);
      try {
        operation = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunJobResource>>(
          // jobs.patch has no update mask: it replaces the whole Job. Send the Job as just read
          // (Cloud Run ignores its output-only fields) with only the first container's image changed.
          projectId, url, {
            method: 'PATCH',
            body: JSON.stringify({
              ...live,
              etag: checkpoint.etag,
              template: {
                ...live.template,
                template: {
                  ...live.template?.template,
                  containers: containers.map((container, index) =>
                    index === 0 ? { ...container, image: targetImage } : container),
                },
              },
            }),
          },
        );
      } catch (error) {
        if (error instanceof GcpCredentialsError ||
          (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status))) {
          throw new JobRolloutRejected(error.message);
        }
        if (error instanceof Error) pendingMessage = error.message;
      }
      if (operation?.name) {
        try {
          await hooks.save({ ...checkpoint, operationName: operation.name });
        } catch {
          throw new JobRolloutPending('Cloud Run accepted the Job update, but its operation name could not be saved.');
        }
      }
    }

    let terminalError: NonNullable<LongRunningOperation<CloudRunJobResource>['error']> | undefined;
    if (operation) {
      const terminal = await pollCloudRunOperation(this.tokenProvider, projectId, operation, this.pollIntervalMs, this.maxPollAttempts, false)
        .catch((error: unknown) => {
          if (error instanceof Error) pendingMessage = error.message;
        });
      if (terminal && !terminal.error) return complete();
      terminalError = terminal?.error;
      if (terminalError) pendingMessage = terminalError.message ?? 'Cloud Run rejected the Job update.';
    }

    const live = await read().catch(() => undefined);
    const liveImage = live?.template?.template?.containers?.[0]?.image;
    if (live && live.reconciling !== true && liveImage && live.terminalCondition?.state === 'CONDITION_SUCCEEDED' &&
        liveImage === checkpoint.image) {
      return complete();
    }
    if (terminalError && live && live.reconciling !== true && liveImage &&
        (liveImage !== checkpoint.image || live.terminalCondition?.state === 'CONDITION_FAILED')) {
      throw new JobRolloutRejected(pendingMessage);
    }
    throw new JobRolloutPending(pendingMessage);
  }

  async rolloutService(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks):
    Promise<{ revisionName: string; promoted: boolean; reason?: RolloutReason }> {
    if (!hooks.checkpoint?.submitted) await this.preparePullThrough(execution, image, log);
    for (const line of await this.options.imageCleanup?.beforeRollout(execution, image) ?? []) await log(`${line}\n`);
    try {
      return await this.rolloutServiceRevision(execution, image, log, hooks);
    } finally {
      await this.afterImageRollout(execution, image, log);
    }
  }

  /**
   * True when the registry lists `reported`'s digest as the image `image` or one of its linux/amd64 images
   * (RegistryImageResolver.cloudRunDigests); false when it does not, or could not be asked.
   */
  private async candidateRunsImage(image: string, reported: string): Promise<boolean> {
    try {
      const digests = await (this.images ??= new RegistryImageResolver(this.options)).cloudRunDigests(parseImageReference(image));
      return digests.includes(reported.slice(reported.indexOf('@') + 1));
    } catch {
      return false;
    }
  }

  private async rolloutServiceRevision(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks):
    Promise<{ revisionName: string; promoted: boolean; reason?: RolloutReason }> {
    const { projectId, region, resourceName, deploymentId } = execution;
    const url = cloudRunServiceUrl(projectId, region, resourceName);
    const revisionName = `${resourceName}-${createHash('sha256').update(deploymentId).digest('hex').slice(0, 13)}`;
    if (!isValidCloudRunRevisionName(revisionName)) throw new Error('The candidate revision name is invalid.');
    if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('The candidate requires an immutable image digest.');
    const read = () => this.tokenProvider.requestJson<CloudRunServiceResource>(projectId, url);
    const readCandidate = async () => {
      try {
        return await this.tokenProvider.requestJson<CloudRunRevisionResource>(projectId, `${url}/revisions/${revisionName}`);
      } catch (error) {
        if (error instanceof GcpApiError && error.status === 404) return null;
        throw error;
      }
    };
    let checkpoint = hooks.checkpoint;
    let live: CloudRunServiceResource;
    try { live = await read(); }
    catch (error) {
      if (checkpoint?.submitted) throw new ServiceRolloutPending('Cloud Run could not be read to recover the submitted rollout.');
      throw error;
    }
    const isPinned = (service: CloudRunServiceResource, traffic: ServiceTrafficTarget[]) => {
      const desired = observeCloudRunTraffic(service.traffic);
      const effective = observeCloudRunTraffic(service.trafficStatuses);
      return !service.reconciling && desired.every(entry => entry.type === 'revision' && entry.revision) &&
        desiredTrafficConfigurationsMatch(traffic, desired) &&
        effectiveTrafficMatches(traffic, effective, shortResourceName(service.latestReadyRevision));
    };
    if (!checkpoint) {
      if (live.reconciling || !live.etag) throw new Error('Cloud Run Service is still reconciling. Try again once it settles.');
      const latestReady = shortResourceName(live.latestReadyRevision);
      const effective = observeCloudRunTraffic(live.trafficStatuses);
      const configured = observeCloudRunTraffic(live.traffic);
      const observed = configured.length ? configured : effective;
      const pinned = new Map<string, ServiceTrafficTarget>();
      for (const entry of observed) {
        const revision = entry.revision ?? (entry.type === 'latest' ? latestReady : undefined);
        if (!revision || entry.type === 'unknown') throw new Error('Cloud Run did not identify the revision for an active traffic allocation.');
        const key = JSON.stringify([revision, entry.tag]);
        const existing = pinned.get(key);
        if (existing) existing.percent += entry.percent;
        else pinned.set(key, { type: 'revision', revision, percent: entry.percent, ...(entry.tag ? { tag: entry.tag } : {}) });
      }
      const baseline = parseServiceTrafficTargets([...pinned.values()]);
      if (!effectiveTrafficMatches(baseline, effective, latestReady)) {
        throw new Error('Desired traffic differs from effective traffic. Wait for Cloud Run to settle.');
      }
      checkpoint = { baseline, phase: 'pin', etag: live.etag };
      await hooks.save(checkpoint);
    }
    const baseline = checkpoint.baseline;
    const promotedTraffic: ServiceTrafficTarget[] = [
      { type: 'revision', revision: revisionName, percent: 100 },
      ...baseline.filter(target => target.tag).map(target => ({ ...target, percent: 0 })),
    ];
    const transition = async (phase: ServiceRolloutCheckpoint['phase']) => {
      if (!live.etag) throw new ServiceRolloutPending('Cloud Run did not return the etag needed to continue rollout.');
      checkpoint = { baseline, phase, etag: live.etag };
      await hooks.save(checkpoint);
    };
    const apply = async (
      step: ServiceRolloutCheckpoint,
      updateMask: string,
      body: object,
      verified: () => Promise<boolean>,
      canSubmit: () => Promise<boolean> = async () => true,
    ) => {
      let uncertain = Boolean(step.submitted);
      try {
        if (await verified()) return;
        let operation: LongRunningOperation<CloudRunServiceResource>;
        if (step.operationName) {
          operation = { name: step.operationName };
        } else {
          if (live.reconciling || live.etag !== step.etag) {
            if (!step.submitted) throw new InvalidOperationError('Cloud Run changed during staging. Refresh before trying again.');
            throw new ServiceRolloutPending('Cloud Run changed after Soldeck sent this rollout. Choose "Recheck rollout" to check the service before the rollout continues.');
          }
          if (!await canSubmit()) throw new ServiceRolloutPending('Automatic promotion changed after submission. Recheck the live traffic before releasing the rollout lock.');
          await hooks.beforeMutation?.();
          await hooks.save({ ...step, submitted: true });
          uncertain = true;
          try {
            operation = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunServiceResource>>(
              projectId, `${url}?updateMask=${updateMask}`,
              { method: 'PATCH', body: JSON.stringify({ etag: step.etag, ...body }) },
            );
          } catch (error) {
            if (!step.submitted && (error instanceof GcpCredentialsError ||
                (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status)))) {
              throw new ServiceRolloutRejected(error.message);
            }
            throw error;
          }
          if (operation.name) await hooks.save({ ...step, submitted: true, operationName: operation.name });
        }
        const terminal = await pollCloudRunOperation(this.tokenProvider, projectId, operation, this.pollIntervalMs, this.maxPollAttempts, false);
        if (terminal.error) throw new ServiceRolloutRejected(terminal.error.message ?? 'Cloud Run rejected the rollout step.');
        live = await read();
        if (!await verified()) throw new ServiceRolloutPending('Cloud Run has not verified the requested rollout state.');
      } catch (error) {
        if (error instanceof InvalidOperationError || error instanceof ServiceRolloutRejected || error instanceof ServiceRolloutPending) throw error;
        if (!uncertain || (typeof error === 'object' && error && 'severity' in error && 'code' in error)) throw error;
        throw new ServiceRolloutPending(error instanceof Error ? error.message : 'Cloud Run rollout state could not be verified.');
      }
    };
    const trafficBody = (traffic: ServiceTrafficTarget[]) =>
      traffic.map(target => ({ ...target, type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' }));

    if (checkpoint.phase === 'pin') {
      await apply(checkpoint, 'traffic', { traffic: trafficBody(baseline) }, async () => isPinned(live, baseline));
      await log('Pinned serving traffic to its current revisions.\n');
      await transition('stage');
    }
    if (checkpoint.phase === 'stage') {
      if (!checkpoint.submitted && !isPinned(live, baseline)) {
        throw new InvalidOperationError('Service traffic changed before the candidate revision was staged.');
      }
      const containers = live.template?.containers ?? [];
      if (!containers.length) throw new ServiceRolloutPending('Cloud Run did not return the Service containers.');
      await apply(checkpoint, 'template.revision,template.containers', {
        template: { revision: revisionName, containers: containers.map((container, index) => index === 0 ? { ...container, image } : container) },
      }, async () => {
        if (!isPinned(live, baseline)) return false;
        const revision = await readCandidate();
        if (!revision || !readyCloudRunRevision(revision)) return false;
        const reported = revision.containers?.[0]?.image;
        // A Docker Hub image, or an image index, comes back as the linux/amd64 image Cloud Run pulled (isCloudRunReportOf).
        // The candidate then runs the image set only while the template that made it (named by this deployment) holds it.
        if (reported === image) return true;
        if (!isCloudRunReportOf(image, reported)) return false;
        if (shortResourceName(live.template?.revision) === revisionName && live.template?.containers?.[0]?.image === image) return true;
        // The template moved on (someone deployed from the Google Cloud console meanwhile): the registry must
        // then list the reported digest in the image set. Not read means not verified yet.
        return this.candidateRunsImage(image, reported!);
      });
      await log(`Candidate revision "${revisionName}" is ready with 0% traffic.
`);
      if (!await hooks.allowPromotion()) return { revisionName, promoted: false };
      await transition('promote');
    }
    if (!checkpoint.submitted && !await hooks.allowPromotion()) return { revisionName, promoted: false };
    if (!checkpoint.submitted && !isPinned(live, baseline)) {
      return { revisionName, promoted: false, reason: 'traffic_changed' satisfies RolloutReason };
    }
    if (promotedTraffic.length > 10) {
      return { revisionName, promoted: false, reason: 'tag_limit' satisfies RolloutReason };
    }
    await apply(checkpoint, 'traffic', { traffic: trafficBody(promotedTraffic) }, async () => isPinned(live, promotedTraffic), hooks.allowPromotion);
    await log(`Promoted revision "${revisionName}" to 100% traffic.
`);
    return { revisionName, promoted: true };
  }

}
