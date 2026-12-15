import { backgroundHiddenTargets, backgroundWorkAllowed } from './background-work';
import { copiedDatabaseCheck } from './install-identity';
import { isDeepStrictEqual } from 'node:util';
import {
  candidateHealthTag, type CandidateHealthResult, type CandidateHealthTarget,
} from '../../core/src/candidate-health';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import { requireOverrides } from '../../core/src/overrides';
import type { StartedBy } from '../../core/src/started-by';
import { isUuid } from '../../core/src/applications';
import { isGoogleRefusal } from '../../core/src/gcp-permissions';
import { GitHubAppError } from '../../core/src/github-app';
import {
  githubConnectionAccount, githubConnectionExistsSql, hasGitHubConnection, requireGitHubConnection,
} from './github-app-installations';
import {
  DeploymentConflict, DeploymentNotFound, GitHubConnectionRequired, GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE,
  InvalidDeploymentConfig, parseCommitSha, parseDeploymentSource, rolloutModeFor,
  type Deployment, type DeploymentMode, type DeploymentSource, type DeploymentExecutionPort,
  type DeploymentSourceConfig, type GitProviderPort, type GitBranchPoll, type GitDeploymentSourceSummary,
  type GitWebhookDelivery,
} from '../../core/src/deployments';
import { parsePinnedImage, type ImageResolverPort } from '../../core/src/image-reference';
import { confirmsImage, imageDeploymentSource, imageForDeploy, pullThroughWarning } from './internal/image-deploy';
import {
  DEPLOYMENT_QUEUE, branchPollInterval, type BranchPollClaim, type DeploymentJob, type EnvironmentTarget,
  type Database, columns, summaryColumns, transaction, withClient, resourceLockKey, findEnvironment, findResource,
  findMigrationJob, findDeployment, publicDeployment, assertConnected, serviceLockKey, readPromotionControl,
  assertNoSubmittedServiceRollout, protectedServiceEnvironment, assertEnvironmentAvailableForDeployment, appendAudit,
  insertDeployment, executionFor,
} from './internal/deployment-records';

export interface DeploymentsOptions {
  /**
   * Reads registries to resolve an image tag to its digest (packages/gcp/src/image-resolver.ts):
   * Artifact Registry as the signed-in account, Docker Hub anonymously. Without it only an
   * Artifact Registry image by digest can be deployed, as before tags were supported.
   */
  imageResolver?: ImageResolverPort;
}

export function deployments(pool: Pool, boss: PgBoss, scope: string | ActorContext, options: DeploymentsOptions = {}) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const defaultActor = typeof scope === 'string' ? 'local operator' : scope.actor;
  // The Google account whose GitHub connections count for a change to a Git source. Null for work
  // that runs for no account (pushes, polling): it changes no source.
  const connectionAccount = githubConnectionAccount(scope);

  /**
   * A Git source that uses a GitHub App installation is changed only by a Google account with its
   * own connection to that installation. Deploying what is configured does not come through here.
   */
  async function assertOwnsSourceConnection(db: Database, current: { config: DeploymentSourceConfig } | undefined) {
    const installationId = current?.config.githubInstallationId;
    if (installationId && !(await hasGitHubConnection(db, organizationId, installationId, connectionAccount))) {
      throw new GitHubConnectionRequired();
    }
  }

  async function protectionName(client: PoolClient, environment: EnvironmentTarget, resource: Awaited<ReturnType<typeof findResource>>) {
    return environment.protectionTier === 'protected' ? environment.name
      : resource.type === 'service' ? protectedServiceEnvironment(client, organizationId, environment, resource.name) : undefined;
  }

  async function readSource(db: Database, resource: Awaited<ReturnType<typeof findResource>>) {
    const { rows: [source] } = await db.query<{ config: DeploymentSourceConfig; authorized: boolean }>(
      `SELECT config, COALESCE(config = protected_authorization, false) AS authorized
       FROM deployment_sources WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3`,
      [organizationId, resource.environmentId, resource.id],
    );
    return source;
  }

  async function configureGitSource(managedResourceId: string, input: unknown, environmentId?: string, confirmationText?: unknown,
    verifyGitHubSource?: (config: DeploymentSourceConfig & { githubInstallationId: string; githubRepositoryId: string }) => Promise<string | void>) {
    const config = parseDeploymentSource(input);
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    if (config.webhookMode && resource.type !== 'service') {
      throw new InvalidDeploymentConfig('Only Managed Services can stage candidates from Git pushes.');
    }
    let verifiedTip: string | void = undefined;
    const { githubInstallationId, githubRepositoryId } = config;
    // Both checks come before GitHub is asked anything: the installation the source uses now, and
    // the one being chosen, each need this account's own connection.
    await assertOwnsSourceConnection(pool, await readSource(pool, resource));
    if (githubInstallationId && githubRepositoryId) {
      if (resource.type !== 'service' || !verifyGitHubSource) {
        throw new InvalidDeploymentConfig('Choose a GitHub App repository and branch for a Managed Service.');
      }
      await requireGitHubConnection(pool, organizationId, githubInstallationId, connectionAccount);
      verifiedTip = await verifyGitHubSource({ ...config, githubInstallationId, githubRepositoryId });
    }
    return withClient(pool, client => transaction(client, async () => {
      const environment = await lockDeploymentEnvironment(client, resource);
      const protectedName = await protectionName(client, environment, resource);
      if (protectedName) {
        if (confirmationText !== protectedName || config.automaticDeploy === undefined) {
          throw new InvalidDeploymentConfig('Choose automatic deployment and enter the exact protected Environment name to authorize this source.');
        }
      }
      if (config.preDeployMigrationJobId) {
        if (config.preDeployMigrationJobId === managedResourceId) throw new InvalidDeploymentConfig('Choose a separate migration Job.');
        await findMigrationJob(client, scope, resource.environmentId, config.preDeployMigrationJobId);
      }
      const current = await readSource(client, resource);
      // Checked again under the lock: the source may have been changed since the check above.
      await assertOwnsSourceConnection(client, current);
      if (githubInstallationId && !config.pushDetection && (config.automaticDeploy || config.webhookMode)) {
        const saved = current?.config;
        const alreadyDetecting = saved?.githubInstallationId && (saved.automaticDeploy !== false || saved.webhookMode);
        config.pushDetection = alreadyDetecting ? saved.pushDetection ?? 'webhook' : 'poll';
      }
      const baseline = config.pushDetection === 'poll' ? parseCommitSha(verifiedTip) : null;
      const preservePoll = baseline !== null && current?.config.pushDetection === 'poll' &&
        current.config.repo === config.repo && current.config.branch === config.branch &&
        current.config.githubInstallationId === githubInstallationId && current.config.githubRepositoryId === githubRepositoryId;
      const saved = await client.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config,
        protected_authorization, github_installation_id, github_repository_id, branch_poll_tip, branch_poll_after)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NOT NULL THEN now() + ${branchPollInterval} END)
        ON CONFLICT (organization_id, environment_id, managed_resource_id)
        DO UPDATE SET config = EXCLUDED.config, protected_authorization = EXCLUDED.protected_authorization,
          github_installation_id = EXCLUDED.github_installation_id, github_repository_id = EXCLUDED.github_repository_id,
          branch_poll_tip = CASE WHEN $9 THEN deployment_sources.branch_poll_tip ELSE EXCLUDED.branch_poll_tip END,
          branch_poll_after = CASE WHEN $9 THEN LEAST(deployment_sources.branch_poll_after, EXCLUDED.branch_poll_after)
            ELSE EXCLUDED.branch_poll_after END,
          branch_poll_claim = NULL,
          last_branch_poll = CASE WHEN $9 THEN deployment_sources.last_branch_poll END,
          last_webhook_delivery = CASE
            WHEN deployment_sources.config->>'repo' = EXCLUDED.config->>'repo'
              AND deployment_sources.config->>'branch' = EXCLUDED.config->>'branch'
              AND deployment_sources.github_installation_id IS NOT DISTINCT FROM EXCLUDED.github_installation_id
              AND deployment_sources.github_repository_id IS NOT DISTINCT FROM EXCLUDED.github_repository_id
            THEN deployment_sources.last_webhook_delivery END
        WHERE deployment_sources.github_installation_id IS NULL OR EXCLUDED.github_installation_id IS NOT NULL`,
      [organizationId, resource.environmentId, resource.id, config, protectedName ? config : null,
        githubInstallationId ?? null, githubRepositoryId ?? null, baseline, preservePoll]);
      if (saved.rowCount === 0) throw new InvalidDeploymentConfig('Choose a repository from a connected GitHub App installation.');
      if (protectedName) {
        await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
          actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'deployment_source_authorized', 'approved', $6)`,
        [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, defaultActor,
          { managedResourceId: resource.id, protectedEnvironment: protectedName, source: config }]);
      }
      return config;
    }));
  }

  async function enqueue(client: PoolClient, environment: EnvironmentTarget, resourceId: string, source: DeploymentSource,
    commitSha: string, actor: string, delivery: string | null = null, mode: DeploymentMode = 'automatic', protectedGitAuthorized = false,
    branchPollId: string | null = null, startedBy?: StartedBy, acceptedOverrides: readonly string[] = []) {
    assertConnected(environment);
    await assertEnvironmentAvailableForDeployment(client, organizationId, environment.id, undefined, acceptedOverrides);
    const resource = await findResource(client, scope, resourceId, environment.id);
    let control: Awaited<ReturnType<typeof readPromotionControl>> | null = null;
    if (resource.type === 'service') {
      await assertNoSubmittedServiceRollout(client, organizationId, environment, resource.name);
      control = await readPromotionControl(client, organizationId, environment, resource.name);
    }
    if (mode === 'candidate' && (resource.type !== 'service' || !resource.provisioned)) {
      throw new DeploymentConflict('Choose a provisioned Managed Service to stage a candidate.');
    }
    return insertDeployment(client, boss, organizationId, environment, resourceId, source, commitSha, actor,
      delivery, mode, control && !control.paused ? control.generation : null, protectedGitAuthorized, branchPollId, startedBy,
      acceptedOverrides);
  }

  async function lockDeploymentEnvironment(client: PoolClient, resource: Awaited<ReturnType<typeof findResource>>, wait = true) {
    const initial = await findEnvironment(client, scope, resource.environmentId);
    if (resource.type === 'service') {
      const key = serviceLockKey(organizationId, initial, resource.name);
      if (wait) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      } else {
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
        );
        if (!lock?.acquired) throw new DeploymentConflict('The Service has an active Cloud Run update. Try again once it settles.');
      }
    }
    const environment = await findEnvironment(client, scope, resource.environmentId, true);
    if (initial.projectId !== environment.projectId || initial.region !== environment.region) {
      throw new DeploymentConflict('The project changed. Refresh before deploying.');
    }
    return environment;
  }

  async function triggerDeployment(managedResourceId: string, { commitSha, actor = defaultActor, mode = 'automatic',
    confirmationText, reviewedSource, confirmOverrides }: {
    commitSha?: unknown; actor?: string; mode?: unknown; confirmationText?: unknown; reviewedSource?: unknown;
    /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
    confirmOverrides?: ReadonlySet<string>;
  }, gitPort?: GitProviderPort, environmentId?: string) {
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    if (mode !== 'automatic' && mode !== 'candidate') throw new InvalidDeploymentConfig('Choose a deployment mode.');
    // Deploying the source as it is configured needs no GitHub connection of the signed-in account:
    // whoever made the connection decided that this repository deploys to this project.
    const source = await readSource(pool, resource);
    if (!source) throw new DeploymentConflict('Connect a Git source before deploying.');
    if (commitSha === undefined && !gitPort) throw new DeploymentConflict('Configure a Git provider to resolve the branch.');
    const resolve = () => gitPort?.resolveCommit(source.config.repo, source.config.branch, source.config);
    const sha = parseCommitSha(commitSha === undefined ? await resolve() : commitSha);
    // A commit named by the caller is new use of the installation unless this Service built it
    // before from the same repository through the same installation. An account without its own
    // connection deploys the configured branch or an earlier build again, not any commit of the
    // repository. An earlier deployment counts only when it produced an image (the code is then
    // already in the project): a row that failed before the build, or one made while the Service
    // had another source, proves nothing about this repository.
    const installationId = source.config.githubInstallationId;
    if (commitSha !== undefined && installationId &&
        !(await hasGitHubConnection(pool, organizationId, installationId, connectionAccount))) {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM deployments WHERE organization_id = $1 AND managed_resource_id = $2 AND commit_sha = $3
           AND image IS NOT NULL AND source_config->>'githubInstallationId' = $4 AND source_config->>'githubRepositoryId' = $5
         LIMIT 1`, [organizationId, resource.id, sha, installationId, source.config.githubRepositoryId ?? null]);
      if (!rowCount) throw new DeploymentConflict(GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE);
    }
    return withClient(pool, client => transaction(client, async () => {
      const environment = await lockDeploymentEnvironment(client, resource);
      const current = await readSource(client, resource);
      if (!current || JSON.stringify(parseDeploymentSource(current.config)) !== JSON.stringify(parseDeploymentSource(source.config))) {
        throw new DeploymentConflict('The Git source changed. Review it again before deploying.');
      }
      const protectedName = await protectionName(client, environment, resource);
      const copied = await copiedDatabaseCheck(client, organizationId, [environment.id]);
      // A Git source saved before the Environment became protected was never confirmed for it.
      const overrides = requireOverrides(confirmOverrides, [copied.warning, Boolean(protectedName) && !current.authorized && {
        code: 'protected_environment',
        message: `${protectedName} is a protected Environment and this Git source was never confirmed for it.`,
      }]).map(warning => warning.code);
      if (copied.warning) await copied.allow();
      if (protectedName) {
        if (mode === 'candidate' || !current.config.automaticDeploy) {
          if (confirmationText !== protectedName ||
              JSON.stringify(parseDeploymentSource(reviewedSource)) !== JSON.stringify(parseDeploymentSource(current.config))) {
            throw new InvalidDeploymentConfig('Review the Git source and its migration Job, then enter the exact protected Environment name.');
          }
        }
        if (commitSha !== undefined) throw new InvalidDeploymentConfig('Protected Git deploys resolve the current configured branch tip.');
      }
      // The confirmation checks above follow the requested mode; the queued mode does not:
      // a protected Service deployment always starts without traffic (`rolloutModeFor`).
      const deployment = await enqueue(client, environment, resource.id, current.config, sha, actor, null,
        rolloutModeFor(resource.type, Boolean(protectedName), mode), Boolean(protectedName), null, undefined, overrides);
      if (!deployment) throw new Error('Deployment could not be created.');
      return deployment;
    }));
  }

  /**
   * Stages an image as a new revision of a provisioned Managed Service. `imageInput` is what the
   * user typed: an image by digest, or by tag, which is resolved to its digest here, before any lock
   * is taken (`imageForDeploy`); the deployment runs the digest and records the tag. With `promote: true`
   * the deployment runs in `automatic` mode: the worker moves 100% of traffic to the new revision
   * through the same automatic promotion as Git deploys, which still stops when promotion is paused,
   * its generation changed, or live traffic moved. Every other check is the same in both modes.
   * In a protected Environment `promote: true` is an "Are you sure?" warning (`protected_environment`):
   * normally its candidates get traffic only through the confirmed traffic change. `expectedDigest`
   * is the digest the page showed for a tag: the tag is resolved again here, and another digest
   * refuses the request (`DeploymentConflict`), so what runs is what the person saw. Without it (a
   * script) the lookup made here decides.
   */
  async function stageImage(managedResourceId: string, imageInput: unknown, confirmationText: unknown, environmentId: string,
    promote: unknown = false, confirmOverrides?: ReadonlySet<string>, expectedDigest?: unknown) {
    if (typeof promote !== 'boolean') throw new InvalidDeploymentConfig('Choose whether the new revision gets traffic.');
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    if (resource.type === 'job') {
      // A Job has no traffic: deploying an image digest sets the image its next executions run,
      // through the same Job rollout as a Git deploy (the structural plan never manages the image).
      if (!resource.provisioned) throw new DeploymentConflict('Choose a provisioned Managed Job to deploy an image.');
      if (promote) throw new InvalidDeploymentConfig('A Job has no traffic to promote. Deploy the image without promote.');
    } else if (resource.type !== 'service' || !resource.provisioned) {
      throw new DeploymentConflict('Choose a provisioned Managed Service to stage a candidate.');
    }
    // The resource is found first: a registry is never asked about an image for a service the
    // account cannot reach.
    // `expectedDigest`: the digest the page showed. A tag that moved since is refused (HTTP 409).
    // A ghcr.io or quay.io image runs from Soldeck's remote repository in the environment's project and region.
    const located = await findEnvironment(pool, scope, resource.environmentId);
    const deploy = await imageForDeploy(imageInput, options.imageResolver, expectedDigest, located);
    return withClient(pool, client => transaction(client, async () => {
      const environment = await lockDeploymentEnvironment(client, resource);
      if (deploy.pullThrough && (environment.projectId !== located.projectId || environment.region !== located.region)) {
        throw new DeploymentConflict('The project changed. Refresh before deploying.');
      }
      const image = parsePinnedImage(deploy.image);
      const protectedName = await protectionName(client, environment, resource);
      // Protected environments normally move traffic only through the separate, confirmed traffic
      // change on the service's Deployments tab. Promoting straight away is the user's call.
      const copied = await copiedDatabaseCheck(client, organizationId, [environment.id]);
      const overrides = requireOverrides(confirmOverrides, [copied.warning, Boolean(protectedName && promote) && {
        code: 'protected_environment',
        message: `${protectedName} is a protected Environment. Deploying this image sends all traffic to it right away.`,
      }, pullThroughWarning(deploy)]).map(warning => warning.code);
      if (copied.warning) await copied.allow();
      if (protectedName ? confirmationText !== protectedName : !confirmsImage(confirmationText, deploy)) {
        throw new InvalidDeploymentConfig(protectedName
          ? 'Enter the exact protected Environment name to confirm staging.'
          : deploy.imageReference ? 'Enter the exact image reference to confirm staging.'
            : 'Enter the exact image digest reference to confirm staging.');
      }
      const deployment = await enqueue(client, environment, resource.id, imageDeploymentSource(deploy, image),
        '', defaultActor, null, promote || resource.type === 'job' ? 'automatic' : 'candidate', false, null, undefined, overrides);
      if (!deployment) throw new DeploymentConflict('The candidate could not be queued.');
      return deployment;
    }));
  }

  async function applyBranchPoll(claim: BranchPollClaim, sha: string) {
    if (claim.organizationId !== organizationId) throw new DeploymentNotFound('Git source not found.');
    return withClient(pool, client => transaction(client, async () => {
      await client.query("SET LOCAL lock_timeout = '2s'");
      const resource = await findResource(client, scope, claim.resourceId, claim.environmentId);
      if (!resource.provisioned || resource.type !== 'service') return null;
      const environment = await lockDeploymentEnvironment(client, resource, false);
      if (environment.disconnected) return null;
      const keys = [organizationId, environment.id, resource.id, claim.id];
      const { rows: [current] } = await client.query<{ config: DeploymentSourceConfig; authorized: boolean; tip: string | null }>(
        `SELECT ds.config, COALESCE(ds.config = ds.protected_authorization, false) AS authorized, ds.branch_poll_tip AS tip
         FROM deployment_sources ds
         JOIN github_app_installations i ON (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)
         WHERE ds.organization_id = $1 AND ds.environment_id = $2 AND ds.managed_resource_id = $3 AND ds.branch_poll_claim = $4
         FOR UPDATE OF ds FOR KEY SHARE OF i`, keys);
      if (!current || current.config.pushDetection !== 'poll' || !isDeepStrictEqual(current.config, claim.config)) return null;
      const protectedName = await protectionName(client, environment, resource);
      const mode = current.config.webhookMode ?? 'automatic';
      const canEnqueue = (!protectedName || current.authorized) && (mode === 'candidate' || current.config.automaticDeploy === true);
      const deployment = canEnqueue && current.tip !== null && current.tip !== sha
        ? await enqueue(client, environment, resource.id, current.config, sha, defaultActor, null,
          rolloutModeFor(resource.type, Boolean(protectedName), mode), Boolean(protectedName), claim.id,
          { kind: 'scheduled_sync', name: defaultActor, repository: current.config.repo, branch: current.config.branch })
        : null;
      await client.query(`UPDATE deployment_sources ds SET branch_poll_tip = $5, branch_poll_claim = NULL,
          last_branch_poll = ds.last_branch_poll || jsonb_build_object(
            'checkedAt', clock_timestamp(), 'commitSha', $6::text, 'status', 'succeeded',
            'errorCode', NULL, 'errorMessage', NULL, 'retryAt', GREATEST(ds.branch_poll_after, i.branch_poll_after))
        FROM github_app_installations i
        WHERE ds.organization_id = $1 AND ds.environment_id = $2 AND ds.managed_resource_id = $3
          AND ds.branch_poll_claim = $4 AND ds.config = $7 AND (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)`,
      [...keys, current.tip === null || deployment ? sha : current.tip, sha, claim.config]);
      return deployment;
    }));
  }

  async function handleGitWebhook(headers: Headers, rawBody: Uint8Array, gitPort: GitProviderPort,
    { durable = false, receivedAt }: { durable?: boolean; receivedAt?: string } = {}) {
    const push = await gitPort.verifyPush(headers, rawBody);
    if (!push) return [];
    const sha = parseCommitSha(push.commitSha);
    const delivery = createHash('sha256').update(rawBody).digest('hex');
    const received = receivedAt && Number.isFinite(Date.parse(receivedAt)) ? receivedAt : new Date().toISOString();
    let blocked = false;
    const deployments = await withClient(pool, client => transaction(client, async () => {
      const { rows } = await client.query<{ environmentId: string; resourceId: string }>(
        `SELECT ds.environment_id AS "environmentId", ds.managed_resource_id AS "resourceId"
         FROM deployment_sources ds
         WHERE ds.organization_id = $1 AND ds.config->>'repo' = $2 AND ds.config->>'branch' = $3
           AND ds.config->>'pushDetection' IS DISTINCT FROM 'poll'
           AND ds.github_installation_id IS NOT DISTINCT FROM $4::text
           AND ds.github_repository_id IS NOT DISTINCT FROM $5::text
         ORDER BY ds.environment_id, ds.managed_resource_id`,
        [organizationId, push.repo, push.branch, push.githubInstallationId ?? null, push.githubRepositoryId ?? null]);
      const queued: Deployment[] = [];
      let branchTip: Promise<string | null> | undefined;
      for (const source of rows) {
        const resource = await findResource(client, scope, source.resourceId, source.environmentId);
        const environment = await lockDeploymentEnvironment(client, resource);
        const current = await readSource(client, resource);
        if (!current || current.config.pushDetection === 'poll' || current.config.repo !== push.repo || current.config.branch !== push.branch ||
          current.config.githubInstallationId !== push.githubInstallationId || current.config.githubRepositoryId !== push.githubRepositoryId) continue;
        const protectedName = await protectionName(client, environment, resource);
        const mode = current.config.webhookMode ?? 'automatic';
        let outcome: GitWebhookDelivery['outcome'];
        let deploymentId: string | undefined;
        const { rows: [previous] } = await client.query<{ deploymentId: string | null }>(`SELECT id AS "deploymentId" FROM deployments
          WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND webhook_delivery = $4
          UNION ALL SELECT NULL FROM audit_log WHERE organization_id = $1 AND environment_id = $2
            AND action = 'git_webhook_superseded' AND details->>'managedResourceId' = $3::uuid::text AND details->>'delivery' = $4
          LIMIT 1`, [organizationId, environment.id, resource.id, delivery]);
        if (previous) {
          if (!previous.deploymentId) continue;
          outcome = 'duplicate';
          deploymentId = previous.deploymentId;
        } else if (protectedName && !current.authorized) {
          outcome = 'authorization_required';
        } else if (mode === 'automatic' && (current.config.automaticDeploy === false || (protectedName && !current.config.automaticDeploy))) {
          outcome = 'manual_only';
        } else if (!resource.provisioned) {
          outcome = 'blocked';
        } else if ((durable || push.githubInstallationId) &&
            await (branchTip ??= resolveWebhookBranchTip(gitPort, current.config)) !== sha) {
          outcome = await branchTip === null ? 'authorization_required' : 'superseded';
          if (outcome === 'superseded') {
            await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
              actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'git_webhook_superseded', 'superseded', $6)`,
            [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, push.actor,
              { managedResourceId: resource.id, delivery, repo: push.repo, branch: push.branch, commitSha: sha, receivedAt: received }]);
          }
        } else {
          try {
            // A push can reach the receiver after polling has already queued that commit.
            const polled = push.githubInstallationId && await client.query<{ id: string }>(`UPDATE deployments
              SET webhook_delivery = $4 WHERE id = (SELECT id FROM deployments
                WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3
                ORDER BY created_at DESC, id DESC LIMIT 1)
                AND branch_poll_id IS NOT NULL AND webhook_delivery IS NULL AND commit_sha = $5
                AND (source_config - 'pushDetection') = ($6::jsonb - 'pushDetection') RETURNING id`,
            [organizationId, environment.id, resource.id, delivery, sha, current.config]);
            if (polled && polled.rows[0]) {
              outcome = 'duplicate';
              deploymentId = polled.rows[0].id;
            } else {
              const deployment = await enqueue(client, environment, resource.id, current.config, sha, push.actor, delivery,
                rolloutModeFor(resource.type, Boolean(protectedName), mode), Boolean(protectedName), null,
                { kind: 'github_push', ...(push.sender ? { login: push.sender } : {}), repository: push.repo, branch: push.branch });
              outcome = deployment ? 'queued' : 'blocked';
              if (deployment) {
                queued.push(deployment);
                deploymentId = deployment.id;
              }
            }
          } catch (error) {
            if (!(error instanceof DeploymentConflict)) throw error;
            outcome = 'blocked';
            if (!environment.disconnected) blocked = true;
          }
        }
        await client.query(`UPDATE deployment_sources SET last_webhook_delivery = $4::jsonb || jsonb_build_object('receivedAt',
          CASE WHEN last_webhook_delivery->>'id' = $5 THEN (last_webhook_delivery->>'receivedAt')::timestamptz
            ELSE $6::timestamptz END)
          WHERE organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3
            AND (last_webhook_delivery IS NULL OR (last_webhook_delivery->>'id' = $5 AND last_webhook_delivery->>'outcome' <> 'queued')
              OR (last_webhook_delivery->>'id' <> $5 AND $4::jsonb->>'outcome' <> 'duplicate'
                AND (last_webhook_delivery->>'receivedAt')::timestamptz <= $6::timestamptz))`,
        [organizationId, environment.id, resource.id, { id: delivery, commitSha: sha, outcome, deploymentId }, delivery, received]);
      }
      return queued;
    }));
    if (durable && blocked) throw new DeploymentConflict('A verified Git push is waiting for a conflicting operation to finish.');
    return deployments;
  }

  async function recoverRollout(
    managedResourceId: string, deploymentId: unknown, resolution: unknown, confirmationText: unknown, environmentId: string,
  ) {
    if (typeof deploymentId !== 'string' || (resolution !== 'recheck' && resolution !== 'mark_failed')) {
      throw new InvalidDeploymentConfig('Choose a rollout recovery action.');
    }
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    return withClient(pool, client => transaction(client, async () => {
      if (resource.type === 'job') {
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [resourceLockKey(organizationId, resource.id)],
        );
        if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is checking the Job rollout. Try again once it settles.');
      }
      const environment = await lockDeploymentEnvironment(client, resource, false);
      const deployment = await findDeployment(client, scope, deploymentId);
      if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id) {
        throw new DeploymentNotFound('Deployment not found.');
      }
      const recoverable = resource.type === 'job' ? deployment.jobCheckpoint?.submitted
        : deployment.checkpoint && (deployment.checkpoint.submitted || deployment.errorMessage);
      // A try that stopped before anything reached Cloud Run (the queue tries it again on its own): it can
      // be ended, or tried again now, like a rollout awaiting recovery. Nothing in Cloud Run needs checking.
      const waitingToRetry = !recoverable && Boolean(deployment.errorMessage) &&
        (deployment.status === 'queued' || deployment.status === 'rolling_out') &&
        (resource.type === 'job' ? !deployment.jobCheckpoint?.submitted : !deployment.checkpoint);
      if ((!recoverable && !waitingToRetry) || (recoverable && deployment.status !== 'rolling_out') || deployment.completedAt) {
        throw new DeploymentConflict('This deployment has no rollout awaiting recovery.');
      }
      if (waitingToRetry && resource.type === 'service') {
        // The worker holds this lock while it tries the deployment.
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [resourceLockKey(organizationId, resource.id)],
        );
        if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is trying this deployment right now. Try again once it settles.');
      }
      const protectedName = await protectionName(client, environment, resource);
      if (resolution === 'mark_failed') {
        if (confirmationText !== (protectedName ?? resource.name)) {
          throw new InvalidDeploymentConfig('Enter the exact confirmation name after verifying the rollout in Cloud Run.');
        }
        const { rows: [failed] } = await client.query<Deployment>(
          `UPDATE deployments SET status = 'failed', completed_at = clock_timestamp()
           WHERE organization_id = $1 AND id = $2 RETURNING ${columns}`, [organizationId, deployment.id],
        );
        if (resource.type === 'service' && deployment.checkpoint?.phase === 'promote') {
          await client.query(
            `UPDATE deployments SET active = false WHERE organization_id = $1 AND managed_resource_id = $2 AND active`,
            [organizationId, resource.id],
          );
          await client.query(
            `INSERT INTO service_traffic_controls
               (organization_id, project_id, region, native_name, auto_promote_paused, promotion_generation, paused_reason, paused_at)
             VALUES ($1, $2, $3, $4, true, 1, 'rollout_recovery', clock_timestamp())
             ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE SET
               auto_promote_paused = true, promotion_generation = service_traffic_controls.promotion_generation + 1,
               paused_reason = EXCLUDED.paused_reason, paused_at = EXCLUDED.paused_at, updated_at = clock_timestamp()`,
            [organizationId, environment.projectId, environment.region, resource.name],
          );
        }
        await appendAudit(client, environment, { ...failed, actor: defaultActor }, 'deployment_rollout_abandoned');
        return failed;
      }
      const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
      await boss.send(DEPLOYMENT_QUEUE, payload, {
        retryLimit: 8, retryDelay: 15, retryBackoff: true,
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
      await appendAudit(client, environment, { ...deployment, actor: defaultActor }, 'deployment_rollout_recheck_requested');
      return publicDeployment(deployment);
    }));
  }

  async function recoverBuild(managedResourceId: string, deploymentId: unknown, resolution: unknown,
    confirmationText: unknown, buildId: unknown, environmentId: string) {
    if (typeof deploymentId !== 'string' || !['resume', 'attach', 'mark_failed'].includes(String(resolution))) {
      throw new InvalidDeploymentConfig('Choose a Cloud Build recovery action.');
    }
    if (resolution === 'attach' && (typeof buildId !== 'string' || !isUuid(buildId))) {
      throw new InvalidDeploymentConfig('Enter the Cloud Build ID shown in Google Cloud.');
    }
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    return withClient(pool, client => transaction(client, async () => {
      const key = resourceLockKey(organizationId, resource.id);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
      );
      if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is checking Cloud Build. Try again once it settles.');
      const environment = await lockDeploymentEnvironment(client, resource, false);
      const protectedName = await protectionName(client, environment, resource);
      const deployment = await findDeployment(client, scope, deploymentId);
      if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id) {
        throw new DeploymentNotFound('Deployment not found.');
      }
      if (deployment.status !== 'building' || !deployment.buildSubmitted) {
        throw new DeploymentConflict('This deployment has no Cloud Build submission awaiting recovery.');
      }
      if (resolution === 'resume' && !deployment.buildId) {
        throw new DeploymentConflict('Attach the Cloud Build ID before resuming.');
      }
      if (resolution === 'mark_failed') {
        if (confirmationText !== (protectedName ?? resource.name)) {
          throw new InvalidDeploymentConfig('Enter the exact confirmation name after verifying the build in Google Cloud.');
        }
        const { rows: [failed] } = await client.query<Deployment>(
          `UPDATE deployments SET status = 'failed', completed_at = clock_timestamp(),
            error_message = COALESCE(error_message, 'Cloud Build recovery closed by an operator.')
           WHERE organization_id = $1 AND id = $2 RETURNING ${summaryColumns}`, [organizationId, deployment.id],
        );
        await appendAudit(client, environment, { ...failed, actor: defaultActor }, 'deployment_build_abandoned');
        return failed;
      }
      if (resolution === 'attach') {
        await client.query('UPDATE deployments SET build_id = $3 WHERE organization_id = $1 AND id = $2',
          [organizationId, deployment.id, buildId]);
      }
      const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
      const jobId = await boss.send(DEPLOYMENT_QUEUE, payload, {
        retryLimit: 8, retryDelay: 15, retryBackoff: true,
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
      if (!jobId) throw new DeploymentConflict('The Cloud Build recovery could not be queued.');
      await appendAudit(client, environment, { ...deployment, actor: defaultActor }, 'deployment_build_recovery_requested',
        { resolution, buildId: resolution === 'attach' ? buildId : deployment.buildId });
      return publicDeployment(await findDeployment(client, scope, deployment.id));
    }));
  }

  async function recoverMigration(managedResourceId: string, deploymentId: unknown, input: {
    resolution: unknown; confirmationText: unknown; operationName: unknown; evidence: unknown;
  }, environmentId: string, recoveryPort?: Pick<DeploymentExecutionPort, 'verifyMigrationOperation' | 'readMigrationOperation'>) {
    if (typeof deploymentId !== 'string' || !['recheck', 'attach', 'mark_failed'].includes(String(input.resolution))) {
      throw new InvalidDeploymentConfig('Choose a migration recovery action.');
    }
    const resource = await findResource(pool, scope, managedResourceId, environmentId);
    return withClient(pool, client => transaction(client, async () => {
      const key = resourceLockKey(organizationId, resource.id);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
      );
      if (!lock?.acquired) throw new DeploymentConflict('The deployment worker is checking the migration. Try again once it settles.');
      const environment = await lockDeploymentEnvironment(client, resource, false);
      const deployment = await findDeployment(client, scope, deploymentId);
      if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id) {
        throw new DeploymentNotFound('Deployment not found.');
      }
      const migrationId = deployment.source.preDeployMigrationJobId;
      if (deployment.status !== 'migrating' || !deployment.migrationSubmittedAt || !migrationId) {
        throw new DeploymentConflict('This deployment has no migration submission awaiting recovery.');
      }
      const job = await findMigrationJob(client, scope, environment.id, migrationId);
      const protectedName = await protectionName(client, environment, resource);
      if (input.resolution === 'mark_failed') {
        if (input.confirmationText !== (protectedName ?? job.name) || typeof input.evidence !== 'string' ||
            input.evidence.trim().length < 8 || input.evidence.length > 512) {
          throw new InvalidDeploymentConfig('Enter the exact confirmation name and describe the provider evidence for ending migration recovery.');
        }
        const providerState = deployment.migrationOperationName
          ? await recoveryPort?.readMigrationOperation?.(executionFor(deployment, environment, resource), deployment.migrationOperationName)
            .catch(() => 'unavailable' as const)
          : 'unavailable';
        if (providerState === 'running') throw new DeploymentConflict('Cloud Run reports that this migration is still running.');
        if (providerState === 'terminal') throw new DeploymentConflict('Cloud Run has a verified terminal response. Recheck the migration to record its outcome.');
        const { rows: [failed] } = await client.query<Deployment>(
          `UPDATE deployments SET status = 'failed', completed_at = clock_timestamp(),
            error_message = 'Migration recovery closed after an operator reviewed provider evidence.'
           WHERE organization_id = $1 AND id = $2 RETURNING ${summaryColumns}`, [organizationId, deployment.id],
        );
        await appendAudit(client, environment, { ...failed, actor: defaultActor }, 'deployment_migration_abandoned', {
          migrationJobId: job.id, migrationJobName: job.name, operationName: deployment.migrationOperationName,
          providerState: providerState ?? 'unavailable', evidence: input.evidence.trim(),
        });
        return failed;
      }
      assertConnected(environment);
      if (input.resolution === 'attach') {
        if (deployment.migrationOperationName) throw new DeploymentConflict('A migration operation is already recorded. Recheck it.');
        if (!deployment.migrationCorrelationId || !recoveryPort?.verifyMigrationOperation) {
          throw new DeploymentConflict('This migration has no verifiable deployment marker. You can end recovery after reviewing what Google Cloud shows.');
        }
        if (input.confirmationText !== (protectedName ?? job.name) || typeof input.operationName !== 'string' ||
            !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/operations\/[a-zA-Z0-9_-]{1,200}$/.test(input.operationName)) {
          throw new InvalidDeploymentConfig('Enter the full Cloud Run operation name and the exact confirmation name.');
        }
        let verified: boolean;
        try {
          verified = await recoveryPort.verifyMigrationOperation(executionFor(deployment, environment, resource),
            job.name, input.operationName, deployment.migrationCorrelationId, deployment.migrationSubmittedAt);
        } catch (error) {
          // A permission, an API that is off, a quota or the sign-in: Google's own reason says what to do.
          if (isGoogleRefusal(error)) throw error;
          throw new DeploymentConflict('Could not verify the Cloud Run operation and execution. Check the name and access in Google Cloud.');
        }
        if (!verified) throw new DeploymentConflict('The Cloud Run operation is not correlated to this deployment and migration Job.');
        await client.query('UPDATE deployments SET migration_operation_name = $3 WHERE organization_id = $1 AND id = $2',
          [organizationId, deployment.id, input.operationName]);
      } else if (!deployment.migrationOperationName) {
        throw new DeploymentConflict('Attach the migration operation before rechecking.');
      }
      const payload: DeploymentJob = { organizationId, deploymentId: deployment.id };
      const jobId = await boss.send(DEPLOYMENT_QUEUE, payload, {
        retryLimit: 8, retryDelay: 15, retryBackoff: true,
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
      if (!jobId) throw new DeploymentConflict('The migration recovery could not be queued.');
      await appendAudit(client, environment, { ...deployment, actor: defaultActor }, 'deployment_migration_recheck_requested', {
        resolution: input.resolution, migrationJobId: job.id,
        operationName: input.resolution === 'attach' ? input.operationName : deployment.migrationOperationName,
      });
      return publicDeployment(await findDeployment(client, scope, deployment.id));
    }));
  }

  async function readCandidateHealthContext(client: PoolClient, resourceId: string, deploymentId: unknown, environmentId: string) {
    if (typeof deploymentId !== 'string') throw new DeploymentNotFound('Deployment not found.');
    const resource = await findResource(client, scope, resourceId, environmentId);
    const environment = await findEnvironment(client, scope, environmentId, true);
    const deployment = await findDeployment(client, scope, deploymentId);
    if (deployment.managedResourceId !== resource.id || deployment.environmentId !== environment.id ||
        deployment.status !== 'succeeded' ||
        !(deployment.rolloutOutcome === 'staged' || (!deployment.rolloutOutcome && deployment.mode === 'candidate')) || !deployment.revisionName ||
        resource.type !== 'service' || !resource.provisioned) {
      throw new DeploymentConflict('Choose a successfully staged Managed Service candidate.');
    }
    assertConnected(environment);
    const protectedName = await protectionName(client, environment, resource);
    const target: CandidateHealthTarget = {
      deploymentId, resourceId: resource.id, projectId: environment.projectId, region: environment.region,
      serviceName: resource.name, revision: deployment.revisionName, tag: candidateHealthTag(deployment.id),
    };
    return { target, environment, protectedName };
  }

  async function readCandidateHealthSnapshot(resourceId: string, deploymentId: unknown, environmentId: string) {
    return withClient(pool, client => transaction(client, () =>
      readCandidateHealthContext(client, resourceId, deploymentId, environmentId)));
  }

  async function candidateHealthTarget(resourceId: string, deploymentId: unknown, environmentId: string) {
    return (await readCandidateHealthSnapshot(resourceId, deploymentId, environmentId)).target;
  }

  async function checkCandidateHealth(
    resourceId: string, deploymentId: unknown, environmentId: string, probe: (target: CandidateHealthTarget) => Promise<CandidateHealthResult>,
  ) {
    const before = await readCandidateHealthSnapshot(resourceId, deploymentId, environmentId);
    // The Cloud Run adapter binds the request to a verified tag and checks the Service etag again before returning.
    const result = await probe(before.target);
    if (result.deploymentId !== before.target.deploymentId || result.revision !== before.target.revision) {
      throw new DeploymentConflict('The health result could not be bound to the staged revision.');
    }
    return withClient(pool, client => transaction(client, async () => {
      const after = await readCandidateHealthContext(client, resourceId, deploymentId, environmentId);
      if (!isDeepStrictEqual(before, after)) {
        throw new DeploymentConflict('The candidate target or protection changed during the health check.');
      }
      const { target, environment } = after;
      await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
        actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'deployment_candidate_health_checked', $6, $7)`,
      [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, defaultActor, result.status,
        { ...result, tag: target.tag, managedResourceId: target.resourceId }]);
      return result;
    }));
  }

  return {
    candidateHealthTarget, checkCandidateHealth, configureGitSource, triggerDeployment, handleGitWebhook, applyBranchPoll, stageImage,
    recoverRollout, recoverServiceRollout: recoverRollout, recoverBuild, recoverMigration,
    async getRollbackTarget(id: string) {
      const target = await findDeployment(pool, scope, id);
      const resource = await findResource(pool, scope, target.managedResourceId, target.environmentId);
      if (resource.type !== 'service') {
        throw new DeploymentConflict('Rollback is only supported for Cloud Run Services.');
      }
      if (!resource.provisioned || target.status !== 'succeeded' || (!target.revisionName && !target.baselineTraffic?.length)) {
        throw new DeploymentConflict('Choose a successful Deployment with a provisioned Service revision.');
      }
      return { managedResourceId: resource.id, revisionName: target.revisionName, baselineTraffic: target.baselineTraffic };
    },
    // Reads write nothing: a rollback whose web process stopped is recorded as failed by the
    // worker's sweep (`reconcileOrphanedRollbacksEverywhere`) and by the next write to its environment.
    async getDeployment(id: string) {
      return publicDeployment(await findDeployment(pool, scope, id, true));
    },
    async listProtectionNames(environmentId: string, managedResourceId?: string) {
      const environment = await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<{ id: string; name: string }>(`
        SELECT mr.id, COALESCE($6::text, protected_alias.name) AS name
        FROM managed_resources mr
        LEFT JOIN LATERAL (
          SELECT e.name FROM managed_resources other
          JOIN environments e ON (e.organization_id, e.id) = (other.organization_id, other.environment_id)
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
          WHERE other.organization_id = mr.organization_id AND ct.project_id = $4 AND ct.default_region = $5
            AND other.resource_type = 'service' AND other.name = mr.name AND e.protection_tier = 'protected'
          ORDER BY e.id LIMIT 1
        ) protected_alias ON mr.resource_type = 'service' AND $6::text IS NULL
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type IN ('service', 'job')
          AND ($3::uuid IS NULL OR mr.id = $3) AND COALESCE($6::text, protected_alias.name) IS NOT NULL`,
        [organizationId, environmentId, managedResourceId ?? null, environment.projectId, environment.region,
          environment.protectionTier === 'protected' ? environment.name : null]);
      return Object.fromEntries(rows.map(({ id, name }) => [id, name]));
    },
    async listSources(environmentId: string, managedResourceId?: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<GitDeploymentSourceSummary & { managedResourceId: string }>(`
        SELECT ds.managed_resource_id AS "managedResourceId", ds.config, job.name AS "migrationJobName",
          ds.last_webhook_delivery - 'id' AS "lastWebhookDelivery",
          CASE WHEN ds.last_branch_poll IS NOT NULL THEN
            jsonb_build_object('attemptedAt', ds.last_branch_poll->>'checkedAt', 'status', 'succeeded',
              'errorCode', NULL, 'errorMessage', NULL) || ds.last_branch_poll ||
            jsonb_build_object('retryAt', GREATEST(ds.branch_poll_after, i.branch_poll_after))
          END AS "lastBranchPoll",
          COALESCE(ds.config = ds.protected_authorization, false) AS authorized,
          CASE WHEN ds.github_installation_id IS NULL THEN NULL
            WHEN ${githubConnectionExistsSql('ds.organization_id', 'ds.github_installation_id', '$4::text')} THEN 'yours'
            ELSE 'other' END AS "githubConnection"
        FROM deployment_sources ds
        LEFT JOIN github_app_installations i ON (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)
        LEFT JOIN managed_resources job ON (job.organization_id, job.environment_id) = (ds.organization_id, ds.environment_id)
          AND job.id::text = ds.config->>'preDeployMigrationJobId' AND job.resource_type = 'job'
        WHERE ds.organization_id = $1 AND ds.environment_id = $2 AND ($3::uuid IS NULL OR ds.managed_resource_id = $3)`,
        [organizationId, environmentId, managedResourceId ?? null, connectionAccount]);
      return rows;
    },
    async listMigrationJobs(environmentId: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<{ id: string; name: string }>(`SELECT id, name FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'job' AND applied_spec IS NOT NULL
        ORDER BY name, id`, [organizationId, environmentId]);
      return rows;
    },
    async listDeployments(environmentId: string, managedResourceId?: string, beforeId?: string) {
      await findEnvironment(pool, scope, environmentId);
      if (managedResourceId !== undefined) await findResource(pool, scope, managedResourceId, environmentId);
      if (beforeId !== undefined && !isUuid(beforeId)) throw new InvalidDeploymentConfig('Choose a valid Deployment history cursor.');
      const { rows } = await pool.query<Deployment>(`SELECT ${summaryColumns} FROM deployments WHERE organization_id = $1
        AND environment_id = $2 AND ($3::uuid IS NULL OR managed_resource_id = $3)
        AND ($4::uuid IS NULL OR (created_at, id) < (
          SELECT created_at, id FROM deployments WHERE organization_id = $1 AND environment_id = $2 AND id = $4
        ))
        ORDER BY created_at DESC, id DESC LIMIT 100`, [organizationId, environmentId, managedResourceId ?? null, beforeId ?? null]);
      return rows;
    },
  };
}

export async function dispatchGitHubAppWebhook(pool: Pool, boss: PgBoss, headers: Headers, rawBody: Uint8Array,
  gitPort: GitProviderPort, receivedAt?: string) {
  const push = await gitPort.verifyPush(headers, rawBody);
  if (!push?.githubInstallationId || !push.githubRepositoryId) return [];
  const { rows: [owner] } = await pool.query<{ organizationId: string }>(
    'SELECT organization_id AS "organizationId" FROM github_app_installations WHERE id = $1', [push.githubInstallationId],
  );
  if (!owner) return [];
  const store = deployments(pool, boss, { actor: 'github-webhook', organizationId: owner.organizationId });
  return store.handleGitWebhook(headers, rawBody, gitPort, { durable: true, receivedAt });
}

export async function pollGitHubBranches(pool: Pool, boss: PgBoss, gitPort: GitProviderPort, signal: AbortSignal) {
  const queued: Deployment[] = [];
  // Signed out: GitHub is not asked and no deployment is queued. Due sources are polled after sign-in.
  if (!(await backgroundWorkAllowed(boss))) return { queued };
  // Sources in projects the signed-in account cannot reach are not polled: they stay due.
  const hidden = await backgroundHiddenTargets(boss);
  for (let count = 0; count < 10 && !signal.aborted; count++) {
    // Reserve one source before making a GitHub request. The next due time both rotates the
    // work across sources and lets another worker recover the reservation after a crash.
    const { rows: [claim] } = await pool.query<BranchPollClaim>(`WITH next AS (
      SELECT ds.organization_id, ds.environment_id, ds.managed_resource_id
      FROM deployment_sources ds
      JOIN managed_resources mr ON (mr.organization_id, mr.environment_id, mr.id) =
        (ds.organization_id, ds.environment_id, ds.managed_resource_id)
      JOIN github_app_installations i ON (i.organization_id, i.id) = (ds.organization_id, ds.github_installation_id)
      JOIN environments e ON (e.organization_id, e.id) = (ds.organization_id, ds.environment_id)
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
      WHERE ds.config->>'pushDetection' = 'poll' AND ds.branch_poll_after <= now()
        AND (i.branch_poll_after IS NULL OR i.branch_poll_after <= now()) AND ct.disconnected_at IS NULL
        AND NOT (ct.id = ANY($1::uuid[]))
        AND mr.resource_type = 'service' AND mr.applied_spec IS NOT NULL
        AND (ds.config->>'automaticDeploy' = 'true' OR ds.config->>'webhookMode' = 'candidate')
      ORDER BY ds.branch_poll_after, ds.organization_id, ds.environment_id, ds.managed_resource_id
      LIMIT 1 FOR UPDATE OF ds SKIP LOCKED
    )
    UPDATE deployment_sources ds SET branch_poll_after = now() + ${branchPollInterval}, branch_poll_claim = gen_random_uuid(),
      last_branch_poll = COALESCE(ds.last_branch_poll, '{}'::jsonb) || jsonb_build_object(
        'attemptedAt', clock_timestamp(), 'status', 'running', 'errorCode', NULL, 'errorMessage', NULL,
        'retryAt', now() + ${branchPollInterval})
    FROM next WHERE (ds.organization_id, ds.environment_id, ds.managed_resource_id) =
      (next.organization_id, next.environment_id, next.managed_resource_id)
    RETURNING ds.organization_id AS "organizationId", ds.environment_id AS "environmentId",
      ds.managed_resource_id AS "resourceId", ds.config, ds.branch_poll_claim AS id`, [hidden]);
    if (!claim || signal.aborted) break;
    try {
      const sha = parseCommitSha(await gitPort.resolveCommit(claim.config.repo, claim.config.branch, claim.config, signal));
      if (signal.aborted) break;
      const store = deployments(pool, boss, { actor: 'github-branch-poller', organizationId: claim.organizationId });
      const deployment = await store.applyBranchPoll(claim, sha);
      if (deployment) queued.push(deployment);
    } catch (error) {
      if (signal.aborted) break;
      await recordBranchPollFailure(pool, claim, error);
    }
  }
  return { queued };
}

async function recordBranchPollFailure(pool: Pool, claim: BranchPollClaim, error: unknown) {
  const upstreamStatus = error instanceof GitHubAppError ? error.status : null;
  const errorCode: NonNullable<GitBranchPoll['errorCode']> = upstreamStatus === 429 ? 'rate_limited'
    : upstreamStatus === 403 ? 'access_denied' : 'poll_failed';
  const messages = {
    rate_limited: 'GitHub rate limited the branch poll.',
    access_denied: 'GitHub denied access to the branch.',
    poll_failed: 'The GitHub branch could not be checked.',
  };
  const keys = [claim.organizationId, claim.environmentId, claim.resourceId, claim.id, claim.config];
  await withClient(pool, client => transaction(client, async () => {
    const condition = 'organization_id = $1 AND environment_id = $2 AND managed_resource_id = $3 AND branch_poll_claim = $4 AND config = $5';
    const current = await client.query(`SELECT 1 FROM deployment_sources WHERE ${condition} FOR UPDATE`, keys);
    if (!current.rowCount) return;
    if (error instanceof GitHubAppError && errorCode === 'rate_limited') {
      await client.query(`UPDATE github_app_installations SET branch_poll_after =
        GREATEST(branch_poll_after, now() + $3::integer * interval '1 millisecond') WHERE organization_id = $1 AND id = $2`,
      [claim.organizationId, claim.config.githubInstallationId, Math.min(error.retryAfterMs ?? 300_000, 86_400_000)]);
    }
    await client.query(`UPDATE deployment_sources SET branch_poll_claim = NULL,
      last_branch_poll = last_branch_poll || jsonb_build_object(
        'status', $6::text, 'errorCode', $7::text, 'errorMessage', $8::text,
        'retryAt', GREATEST(branch_poll_after, (SELECT branch_poll_after FROM github_app_installations
          WHERE organization_id = $1 AND id = $9)))
      WHERE ${condition}`,
    [...keys, errorCode === 'rate_limited' ? 'rate_limited' : 'failed', errorCode, messages[errorCode], claim.config.githubInstallationId]);
  }));
}

async function resolveWebhookBranchTip(gitPort: GitProviderPort, source: DeploymentSourceConfig) {
  try {
    return parseCommitSha(await gitPort.resolveCommit(source.repo, source.branch, source));
  } catch (error) {
    if (source.githubInstallationId && error instanceof GitHubAppError && error.status === 403) return null;
    throw new Error('Could not verify the current GitHub branch tip. The delivery can be retried.', { cause: error });
  }
}

export { DEPLOYMENT_QUEUE, DEPLOYMENT_QUEUE_OPTIONS, DEPLOYMENT_STARTED_BY_SQL, ensureDeploymentQueue, hasActiveServiceTrafficOperation, reconcileOrphanedRollbacks } from './internal/deployment-records';
export type { EnvironmentTarget } from './internal/deployment-records';

export { FIRST_IMAGE_PROTECTED_MESSAGE, firstImagePreviewNote, firstImageProtectionMessage, queueProvisionedFirstDeployment } from './internal/first-image-deployment';
export type { FirstDeployEnd, FirstImageDeployIntent } from './internal/first-image-deployment';

export { reconcileOrphanedRollbacksEverywhere, runDeploymentWorker } from './internal/deployment-worker';
