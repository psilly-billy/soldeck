import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ServiceTrafficTarget } from './operations';
import { isUuid } from './applications';
import type { GitHubAppClient } from './github-app';
import type { StartedBy } from './started-by';

export interface DeploymentSourceConfig {
  sourceType: 'git_cloud_build';
  automaticDeploy?: boolean;
  webhookMode?: 'candidate';
  pushDetection?: 'poll' | 'webhook';
  repo: string;
  branch: string;
  githubInstallationId?: string;
  githubRepositoryId?: string;
  buildStrategy: 'dockerfile' | 'buildpacks';
  preDeployMigrationJobId?: string;
}

export function isGitHubId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

export type DeploymentSource = DeploymentSourceConfig | {
  sourceType: 'image_digest';
  image: string;
  preDeployMigrationJobId?: undefined;
};

export type DeploymentMode = 'automatic' | 'candidate';

/**
 * The rollout mode a deployment is queued with. A Service deployment into a Protected Environment
 * always runs as a `candidate`: the new revision is deployed without traffic and promotion is the
 * separate, confirmed traffic change, whatever the client or the stored Git source asked for.
 * This holds for the first deployment of a new Service too: the revision Soldeck provisioned keeps
 * its traffic until someone promotes the new one. Jobs have no traffic, so they keep the
 * requested mode, and Standard Environments are unchanged.
 */
export function rolloutModeFor(resourceType: string, protectedEnvironment: boolean, requested: DeploymentMode): DeploymentMode {
  return protectedEnvironment && resourceType === 'service' ? 'candidate' : requested;
}

export interface GitWebhookDelivery {
  receivedAt: string;
  commitSha: string;
  outcome: 'queued' | 'duplicate' | 'manual_only' | 'authorization_required' | 'blocked' | 'superseded';
  deploymentId?: string;
}

export interface GitBranchPoll {
  checkedAt?: string;
  commitSha?: string;
  attemptedAt: string;
  status: 'running' | 'succeeded' | 'failed' | 'rate_limited';
  errorCode: 'access_denied' | 'rate_limited' | 'poll_failed' | null;
  errorMessage: string | null;
  retryAt: string | null;
}

/**
 * Whose GitHub connection a Git source uses. A GitHub connection belongs to the Google account
 * that made it (docs/adr/0007-github-connections-belong-to-a-google-account.md):
 * - `yours`: the signed-in Google account connected the source's GitHub App installation itself.
 * - `other`: another Google account did, or it was connected before Soldeck signed in with Google.
 *   The source keeps deploying, and this account cannot change it.
 */
export type GitHubConnectionOwner = 'yours' | 'other';

/**
 * What an account without its own connection is told, as the refusal and as the notice next to the
 * source. It never names the account that made the connection.
 */
export const GITHUB_CONNECTION_REQUIRED_MESSAGE = 'This GitHub connection was made by another Google account, or before ' +
  'Soldeck signed in with Google. Connect GitHub with this account to change the source. Deployments from it keep working.';

/** Deploying a commit the Service never deployed, through a GitHub connection the signed-in account did not make. */
export const GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE = 'This GitHub connection was made by another Google account, or before ' +
  'Soldeck signed in with Google. You can deploy the configured branch or a commit this service deployed before. ' +
  'Connect GitHub with this account to deploy another commit.';

export interface GitDeploymentSourceSummary {
  config: DeploymentSourceConfig;
  authorized: boolean;
  /** Set when the source uses a GitHub App installation; null or absent for a repository webhook source. */
  githubConnection?: GitHubConnectionOwner | null;
  migrationJobName?: string | null;
  lastWebhookDelivery?: GitWebhookDelivery | null;
  lastBranchPoll?: GitBranchPoll | null;
}
export type RolloutOutcome = 'staged' | 'promoted';
export type RolloutReason = 'promotion_paused' | 'promotion_changed' | 'traffic_changed' | 'tag_limit' | 'git_push_superseded'
  | 'protected_environment';

export interface ServiceRolloutCheckpoint {
  baseline: ServiceTrafficTarget[];
  phase: 'pin' | 'stage' | 'promote';
  etag: string;
  submitted?: boolean;
  operationName?: string;
}

export class BuildPending extends Error {}
export class BuildRejected extends Error {}
export class MigrationRejected extends Error {}

export interface StagedBuildSource {
  bucket: string;
  object: string;
  generation: string;
  directory: string;
}

export interface BuildHooks {
  submitted: boolean;
  buildId: string | null;
  stagedSource?: StagedBuildSource | null;
  saveIntent(stagedSource?: StagedBuildSource): Promise<void>;
  saveBuildId(buildId: string): Promise<void>;
}

export interface JobRolloutCheckpoint {
  image: string;
  etag: string;
  submitted: boolean;
  operationName?: string;
}

export interface JobRolloutHooks {
  checkpoint: JobRolloutCheckpoint | null;
  save(checkpoint: JobRolloutCheckpoint): Promise<void>;
  beforeMutation(): Promise<void>;
}

export class JobRolloutPending extends Error {}
export class JobRolloutRejected extends Error {}

export class ServiceRolloutPending extends Error {}
export class ServiceRolloutRejected extends Error {}

export interface ServiceRolloutHooks {
  checkpoint: ServiceRolloutCheckpoint | null;
  save(checkpoint: ServiceRolloutCheckpoint): Promise<void>;
  allowPromotion(): Promise<boolean>;
  /** Check authorization before submitting a provider update, including an unconfirmed retry. */
  beforeMutation?(): Promise<void>;
}

export interface Deployment {
  id: string;
  organizationId: string;
  environmentId: string;
  managedResourceId: string;
  /**
   * The Service or Job name recorded for `managedResourceId`, kept after it is removed so history
   * can say "web (removed)". Null when no name was ever recorded.
   */
  resourceName?: string | null;
  sourceType: DeploymentSource['sourceType'];
  mode?: DeploymentMode;
  rolloutOutcome?: RolloutOutcome | null;
  rolloutReason?: RolloutReason | null;
  image?: string | null;
  baselineTraffic?: ServiceTrafficTarget[] | null;
  rolloutSubmitted?: boolean;
  buildSubmitted?: boolean;
  migrationSubmitted?: boolean;
  migrationJobId?: string | null;
  migrationOperationKnown?: boolean;
  buildId?: string | null;
  buildStrategy?: DeploymentSourceConfig['buildStrategy'] | null;
  commitSha: string;
  actor: string;
  /** Who started it; null when it cannot be told from what was recorded. */
  startedBy?: StartedBy | null;
  status: 'queued' | 'building' | 'migrating' | 'rolling_out' | 'succeeded' | 'failed' | 'rolled_back';
  revisionName: string | null;
  active: boolean;
  buildLogs: string;
  migrationLogs: string;
  rolloutLogs: string;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface GitPush {
  repo: string;
  branch: string;
  commitSha: string;
  actor: string;
  /** GitHub login of the push sender, when the payload names one. */
  sender?: string;
  githubInstallationId?: string;
  githubRepositoryId?: string;
}

export interface GitProviderPort {
  resolveCommit(repo: string, branch: string, source?: DeploymentSourceConfig, signal?: AbortSignal): Promise<string>;
  verifyPush(headers: Headers, rawBody: Uint8Array): Promise<GitPush | null>;
}

export interface DeploymentExecution {
  deploymentId: string;
  organizationId: string;
  environmentId: string;
  projectId: string;
  region: string;
  managedResourceId: string;
  resourceName: string;
  resourceType: 'service' | 'job';
  source: DeploymentSource;
  commitSha: string;
}

export type DeploymentLog = (chunk: string) => Promise<void>;

/** Retried calls for the same deployment and phase must reuse the existing cloud operation. */
export interface DeploymentExecutionPort {
  verifyGitSourceAccess(execution: DeploymentExecution): Promise<void>;
  build(execution: DeploymentExecution, log: DeploymentLog, hooks?: BuildHooks): Promise<{ image: string }>;
  migrate(execution: DeploymentExecution, job: { id: string; name: string }, log: DeploymentLog,
    hooks?: { correlationId?: string; onOperationStarted?: (operationName: string) => Promise<void> }): Promise<void>;
  pollMigration?(execution: DeploymentExecution, operationName: string, log: DeploymentLog): Promise<void>;
  readMigrationOperation?(execution: DeploymentExecution, operationName: string): Promise<'running' | 'terminal' | 'unavailable'>;
  verifyMigrationOperation?(execution: DeploymentExecution, jobName: string, operationName: string,
    correlationId: string, submittedAt: Date): Promise<boolean>;
  rollout(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: JobRolloutHooks): Promise<{ revisionName: string }>;
  rolloutService(execution: DeploymentExecution, image: string, log: DeploymentLog,
    hooks: ServiceRolloutHooks): Promise<{ revisionName: string; promoted: boolean; reason?: RolloutReason }>;
}

export class InvalidDeploymentConfig extends Error {}
export class DeploymentNotFound extends Error {}
export class WebhookVerificationError extends Error {}
export class DeploymentConflict extends Error {}

/**
 * The signed-in Google account tried to change a Git source whose GitHub connection it did not
 * make. Answered like every `DeploymentConflict` (HTTP 409), with `GITHUB_CONNECTION_REQUIRED_MESSAGE`.
 */
export class GitHubConnectionRequired extends DeploymentConflict {
  constructor() {
    super(GITHUB_CONNECTION_REQUIRED_MESSAGE);
    this.name = 'GitHubConnectionRequired';
  }
}

export function parseDeploymentSource(input: unknown): DeploymentSourceConfig {
  const { sourceType, repo, branch, buildStrategy, preDeployMigrationJobId, automaticDeploy, webhookMode,
    githubInstallationId, githubRepositoryId, pushDetection } = input as Partial<DeploymentSourceConfig> ?? {};
  if (sourceType !== 'git_cloud_build' || typeof repo !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo)
    || /\/(?:\.|\.\.)$/.test(repo)) {
    throw new InvalidDeploymentConfig('Enter a GitHub repository as owner/repository.');
  }
  if (typeof branch !== 'string' || !branch || branch.length > 255 || branch === '@' ||
    /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(branch) ||
    branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new InvalidDeploymentConfig('Enter a valid Git branch.');
  }
  if (buildStrategy !== 'dockerfile' && buildStrategy !== 'buildpacks') {
    throw new InvalidDeploymentConfig('Choose Dockerfile or Buildpacks.');
  }
  if (preDeployMigrationJobId !== undefined && (typeof preDeployMigrationJobId !== 'string' || !isUuid(preDeployMigrationJobId))) {
    throw new InvalidDeploymentConfig('Choose a Managed Job for pre-deploy migration.');
  }
  if (automaticDeploy !== undefined && typeof automaticDeploy !== 'boolean') {
    throw new InvalidDeploymentConfig('Choose whether Git pushes deploy automatically.');
  }
  if (webhookMode !== undefined && (webhookMode !== 'candidate' || automaticDeploy !== false)) {
    throw new InvalidDeploymentConfig('Choose whether Git pushes stage a candidate or promote automatically.');
  }
  if ((githubInstallationId !== undefined || githubRepositoryId !== undefined) &&
      (!isGitHubId(githubInstallationId) || !isGitHubId(githubRepositoryId))) {
    throw new InvalidDeploymentConfig('Choose a repository from a connected GitHub App installation.');
  }
  if (pushDetection !== undefined && pushDetection !== 'webhook' && pushDetection !== 'poll') {
    throw new InvalidDeploymentConfig('Choose polling or webhook delivery for Git pushes.');
  }
  if (pushDetection === 'poll' && (!githubInstallationId || (automaticDeploy !== true && webhookMode !== 'candidate'))) {
    throw new InvalidDeploymentConfig('Polling requires a GitHub App source configured to deploy automatically or stage candidates.');
  }
  return { sourceType, repo: repo.toLowerCase(), branch, buildStrategy, preDeployMigrationJobId,
    ...(githubInstallationId !== undefined ? { githubInstallationId, githubRepositoryId } : {}),
    ...(automaticDeploy === undefined ? {} : { automaticDeploy }),
    ...(webhookMode === undefined ? {} : { webhookMode }),
    ...(pushDetection === undefined ? {} : { pushDetection }) };
}

export function parseApprovedImageDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/.test(value) ||
      value.split('/').some(part => part === '.' || part === '..' || !part)) {
    throw new InvalidDeploymentConfig('Enter an Artifact Registry image digest with a sha256 digest.');
  }
  return value;
}

export function parseCommitSha(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value) || /^0+$/.test(value)) {
    throw new InvalidDeploymentConfig('Enter a full Git commit SHA.');
  }
  return value.toLowerCase();
}

export class GitHubProviderAdapter implements GitProviderPort {
  constructor(private readonly secret: string, private readonly token?: string,
    private readonly app?: GitHubAppClient, private readonly webhookMode: 'repository' | 'app' = 'repository') {}

  async resolveCommit(repo: string, branch: string, source?: DeploymentSourceConfig, signal?: AbortSignal) {
    if (source?.githubInstallationId || source?.githubRepositoryId) {
      if (!this.app || !source.githubInstallationId || !source.githubRepositoryId) {
        throw new InvalidDeploymentConfig('Configure GitHub App access for this repository.');
      }
      return (await this.app.branch(source.githubInstallationId, source.githubRepositoryId, repo, branch, signal)).commitSha;
    }
    const response = await fetch('https://api.github.com/repos/' + repo + '/branches/' + encodeURIComponent(branch), {
      headers: this.token ? { Authorization: 'Bearer ' + this.token } : {},
      cache: 'no-store',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new InvalidDeploymentConfig('GitHub could not resolve the configured branch.');
    return parseCommitSha((await response.json()).commit?.sha);
  }

  async verifyPush(headers: Headers, rawBody: Uint8Array): Promise<GitPush | null> {
    const signature = headers.get('x-hub-signature-256') ?? '';
    const expected = 'sha256=' + createHmac('sha256', this.secret).update(rawBody).digest('hex');
    if (!this.secret || !/^sha256=[a-fA-F0-9]{64}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature.toLowerCase()), Buffer.from(expected))) {
      throw new WebhookVerificationError('GitHub signature verification failed.');
    }
    if (headers.get('x-github-event') !== 'push') return null;
    const body = JSON.parse(Buffer.from(rawBody).toString('utf8'));
    const installationId = body?.installation?.id;
    const repositoryId = body?.repository?.id;
    if (this.webhookMode === 'app' && (!Number.isSafeInteger(installationId) || installationId <= 0 ||
        !Number.isSafeInteger(repositoryId) || repositoryId <= 0)) return null;
    if (this.webhookMode === 'repository' && body?.installation !== undefined) return null;
    if (body?.deleted || typeof body?.ref !== 'string' || !body.ref.startsWith('refs/heads/')) return null;
    const source = parseDeploymentSource({
      sourceType: 'git_cloud_build', repo: body.repository?.full_name, branch: body.ref.slice(11), buildStrategy: 'dockerfile',
    });
    return { repo: source.repo, branch: source.branch, commitSha: parseCommitSha(body.after),
      ...(this.webhookMode === 'app' ? { githubInstallationId: String(installationId), githubRepositoryId: String(repositoryId) } : {}),
      actor: typeof body.sender?.login === 'string' ? 'github:' + body.sender.login : 'github',
      ...(typeof body.sender?.login === 'string' && body.sender.login ? { sender: body.sender.login } : {}) };
  }
}

export class FakeGitProviderAdapter extends GitHubProviderAdapter {
  readonly commits = new Map<string, string>();
  constructor(secret = 'test-webhook-secret') { super(secret); }
  override async resolveCommit(repo: string, branch: string) {
    const commit = this.commits.get(repo + ':' + branch);
    if (!commit) throw new InvalidDeploymentConfig('No commit is configured for this branch.');
    return commit;
  }
}

export class FakeDeploymentExecutionAdapter implements DeploymentExecutionPort {
  readonly calls: { phase: 'build' | 'migrate' | 'rollout'; execution: DeploymentExecution }[] = [];
  migrationError?: Error;

  async verifyGitSourceAccess(_execution: DeploymentExecution): Promise<void> {}

  async build(execution: DeploymentExecution, log: DeploymentLog) {
    this.calls.push({ phase: 'build', execution });
    await log('Built ' + execution.commitSha + '\n');
    return { image: 'image:' + execution.commitSha };
  }

  async migrate(execution: DeploymentExecution, job: { name: string }, log: DeploymentLog) {
    this.calls.push({ phase: 'migrate', execution });
    await log('Ran ' + job.name + '\n');
    if (this.migrationError) throw new MigrationRejected(this.migrationError.message);
  }

  async rollout(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks?: JobRolloutHooks) {
    if (hooks && !hooks.checkpoint?.submitted) await hooks.beforeMutation();
    this.calls.push({ phase: 'rollout', execution });
    await log('Rolled out ' + image + '\n');
    return { revisionName: execution.resourceName + '-' + execution.deploymentId.slice(0, 8) };
  }

  async rolloutService(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks) {
    await hooks.beforeMutation?.();
    const result = await this.rollout(execution, image, log);
    return { ...result, promoted: await hooks.allowPromotion() };
  }

}

export class UnconfiguredDeploymentExecutionAdapter implements DeploymentExecutionPort {
  async verifyGitSourceAccess(): Promise<never> { throw new DeploymentConflict('Configure GitHub App access.'); }
  async build(): Promise<never> { throw new DeploymentConflict('Configure Cloud Build execution.'); }
  async migrate(): Promise<never> { throw new DeploymentConflict('Configure Job execution.'); }
  async rollout(): Promise<never> { throw new DeploymentConflict('Configure Cloud Run deployment execution.'); }
  async rolloutService(): Promise<never> { throw new DeploymentConflict('Configure Cloud Run deployment execution.'); }
}
