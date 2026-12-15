import { GITHUB_APP_NOT_SET_UP } from './components/services/github-app-setup';
import { readJsonBody } from './json-body';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { isUuid } from '../../../packages/core/src/applications';
import { GcpDeploymentExecutionAdapter } from '@soldeck/gcp/gcp-deployment-adapter';
import { InvalidCandidateHealthPath, parseCandidateHealthPath, type CandidateHealthResult, type CandidateHealthTarget } from '../../../packages/core/src/candidate-health';
import { GcpCandidateHealthAdapter } from '@soldeck/gcp/gcp-candidate-health';
import {
  DeploymentConflict, DeploymentNotFound, GitHubProviderAdapter, InvalidDeploymentConfig,
  type GitProviderPort,
} from '../../../packages/core/src/deployments';
import { InvalidOperationError, OperationNotFound, parseServiceTrafficTargets, pinnedTrafficMapsMatch } from '../../../packages/core/src/operations';
import type { ActorContext } from '../../../packages/core/src/actor';
import { deployments } from '../../../packages/db/src/deployments';
import { GitHubAppError, githubAppClientFromEnv } from '@soldeck/core/github-app';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { googleErrorResponse } from './gcp-refusal-response';
import { getOperationsService, type GetOperationsService } from './operations-api';
import { getImageResolver, getRuntime } from './runtime';
import { githubAppSetupAvailable } from './github-app-api';

type GetDeployments = (actor: ActorContext) => Promise<ReturnType<typeof deployments>>;

export async function getDeployments(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  // A tag given to "Deploy image" is resolved to its digest as the signed-in account (or anonymously on Docker Hub).
  return deployments(pool, boss, actor, { imageResolver: getImageResolver() });
}

/**
 * Reads the tip of a configured branch for a deploy started here. Pushes never arrive at the web
 * app (it listens on this computer only): the worker receives them through Pub/Sub or by polling.
 */
function github() {
  let app;
  try { app = githubAppClientFromEnv(); } catch { /* A repository connected without the GitHub App is read with the token. */ }
  return new GitHubProviderAdapter('', process.env.SOLDECK_GITHUB_TOKEN, app);
}

function baseDeploymentError(error: unknown): Response | null {
  if (error instanceof InvalidDeploymentConfig) return jsonNoStore({ error: error.message }, { status: 400 });
  if (error instanceof DeploymentNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
  if (error instanceof DeploymentConflict) return jsonNoStore({ error: error.message }, { status: 409 });
  // Google refused a read the request made (checking a migration operation): its reason.
  return googleErrorResponse(error);
}

const answer = (
  run: () => Promise<unknown>,
  extraErrors?: (error: unknown) => Response | null,
) => respond(run, {
  failure: 'Deployment request failed. Try again.',
  errors: error => extraErrors?.(error) ?? baseDeploymentError(error),
});

const candidateHealth = new GcpCandidateHealthAdapter();
const migrationVerifier = process.env.SOLDECK_USE_FAKE_CLOUD === 'true' ? undefined : new GcpDeploymentExecutionAdapter();

async function checkCandidate(target: CandidateHealthTarget, path: string): Promise<CandidateHealthResult> {
  if (process.env.SOLDECK_USE_FAKE_CLOUD === 'true') {
    return { deploymentId: target.deploymentId, revision: target.revision, path, checkedAt: new Date().toISOString(),
      status: 'unavailable', detail: 'Candidate health checks require a connected Cloud Run Service.' };
  }
  return candidateHealth.check(target, path);
}

function acceptsJson(request: Request) {
  return request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
}

function unsupportedMediaType() {
  return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
}

export function listDeployments(environmentId: string, request: Request, get: GetDeployments = getDeployments) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isUuid(environmentId)) throw new DeploymentNotFound('Environment not found.');
    const store = await get(actor);
    const params = new URL(request.url).searchParams;
    const resourceId = params.get('managedResourceId') ?? undefined;
    const cursor = params.get('before') ?? undefined;
    const [history, sources, protectionNames, migrationJobs] = await Promise.all([
      store.listDeployments(environmentId, resourceId, cursor),
      cursor ? [] : store.listSources(environmentId, resourceId),
      cursor ? {} : store.listProtectionNames(environmentId, resourceId),
      resourceId && !cursor ? store.listMigrationJobs(environmentId) : [],
    ]);
    let webhookUrl: string | undefined;
    const configuredUrl = process.env.SOLDECK_GITHUB_WEBHOOK_URL?.trim();
    const webhookRepository = process.env.SOLDECK_GITHUB_WEBHOOK_REPOSITORY?.trim().toLowerCase();
    const webhookUrlRestricted = Boolean(webhookRepository && sources[0] && sources[0].config.repo !== webhookRepository);
    if (resourceId && !cursor && configuredUrl && !webhookUrlRestricted) {
      const parsed = URL.parse(configuredUrl);
      if (parsed?.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
        webhookUrl = parsed.href;
      }
    }
    return { deployments: history, sources, protectionNames, migrationJobs, webhookUrl,
      githubAppAvailable: resourceId && !cursor ? githubAppSetupAvailable() : undefined,
      webhookUrlRestricted: resourceId && !cursor ? webhookUrlRestricted : undefined,
      nextCursor: history.length === 100 ? history.at(-1)?.id : undefined };
  });
}

export function postDeployment(
  environmentId: string,
  request: Request,
  get: GetDeployments = getDeployments,
  git: GitProviderPort = github(),
  candidateProbe = checkCandidate,
  getOperations: GetOperationsService = getOperationsService,
) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isUuid(environmentId)) throw new DeploymentNotFound('Environment not found.');
    if (!acceptsJson(request)) return unsupportedMediaType();
    const { body, confirmed } = splitConfirmOverrides(await readJsonBody(request));
    if (!body || typeof body.managedResourceId !== 'string') throw new InvalidDeploymentConfig('Choose a Managed Service or Job.');
    const store = await get(actor);
    if (body.action === 'configure') return jsonNoStore(await store.configureGitSource(
      body.managedResourceId, body.source, environmentId, body.confirmationText, async config => {
        const app = githubAppClientFromEnv();
        if (!app) throw new GitHubAppError(GITHUB_APP_NOT_SET_UP, 503);
        return (await app.branch(config.githubInstallationId, config.githubRepositoryId, config.repo, config.branch)).commitSha;
      },
    ), { status: 202 });
    if (body.action === 'stage_image') return jsonNoStore(await store.stageImage(
      body.managedResourceId, body.image, body.confirmationText, environmentId, body.promote ?? false, confirmed, body.expectedDigest,
    ), { status: 202 });
    if (body.action === 'recover_rollout') return jsonNoStore(await store.recoverRollout(
      body.managedResourceId, body.deploymentId, body.resolution, body.confirmationText, environmentId,
    ), { status: 202 });
    if (body.action === 'recover_build') return jsonNoStore(await store.recoverBuild(
      body.managedResourceId, body.deploymentId, body.resolution, body.confirmationText, body.buildId, environmentId,
    ), { status: 202 });
    if (body.action === 'recover_migration') return jsonNoStore(await store.recoverMigration(
      body.managedResourceId, body.deploymentId, {
        resolution: body.resolution, confirmationText: body.confirmationText, operationName: body.operationName, evidence: body.evidence,
      }, environmentId, migrationVerifier,
    ), { status: 202 });
    if (body.action === 'candidate_health_tag') {
      const target = await store.candidateHealthTarget(body.managedResourceId, body.deploymentId, environmentId);
      const operation = await (await getOperations(actor, confirmed)).requestCandidateHealthTag(target.resourceId, target.deploymentId,
        body.enabled, { expectedTraffic: body.expectedTraffic, expectedEtag: body.expectedEtag,
          expectedDesiredTraffic: body.expectedDesiredTraffic });
      return jsonNoStore(operation, { status: 202 });
    }
    if (body.action === 'candidate_health') {
      const path = parseCandidateHealthPath(body.path);
      return jsonNoStore(await store.checkCandidateHealth(body.managedResourceId, body.deploymentId, environmentId,
        target => candidateProbe(target, path)));
    }
    if (body.action !== 'deploy') throw new InvalidDeploymentConfig('Choose a deployment action.');
    return jsonNoStore(await store.triggerDeployment(body.managedResourceId, { commitSha: body.commitSha, actor: actor.actor, mode: body.mode, confirmationText: body.confirmationText, reviewedSource: body.reviewedSource, confirmOverrides: confirmed }, git, environmentId), { status: 202 });
  }, error => {
    if (error instanceof GitHubAppError && error.status !== 500) {
      return jsonNoStore({ error: error.message }, { status: error.status });
    }
    if (error instanceof InvalidOperationError || error instanceof InvalidCandidateHealthPath) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    return null;
  });
}

export function viewDeployment(id: string, get: GetDeployments = getDeployments, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).getDeployment(id);
  });
}

export function rollbackDeployment(
  id: string,
  request: Request,
  get: GetDeployments = getDeployments,
  getOperations: GetOperationsService = getOperationsService,
) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!acceptsJson(request)) return unsupportedMediaType();
    const { body, confirmed } = splitConfirmOverrides(await readJsonBody(request));
    const store = await get(actor);
    const target = await store.getRollbackTarget(id);
    if (typeof body?.expectedEtag !== 'string' || !body.expectedEtag.trim()) {
      throw new InvalidDeploymentConfig('Review live traffic and provide its expected etag before requesting rollback.');
    }
    if (target.baselineTraffic?.length && !pinnedTrafficMapsMatch(
      parseServiceTrafficTargets(body?.expectedBaselineTraffic), target.baselineTraffic,
    )) {
      throw new InvalidDeploymentConfig('The recorded traffic baseline changed. Review it again before requesting rollback.');
    }
    return jsonNoStore(await (await getOperations(actor, confirmed)).requestServiceRollback('managed', target.managedResourceId, {
      mode: target.baselineTraffic?.length ? 'restore_deployment_baseline' : 'single_revision',
      deploymentId: id,
      revisionName: target.revisionName,
      expectedTraffic: body?.expectedTraffic,
      expectedEtag: body?.expectedEtag,
    }), { status: 202 });
  }, error => {
    if (error instanceof InvalidOperationError) return jsonNoStore({ error: error.message }, { status: 400 });
    if (error instanceof OperationNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    return null;
  });
}
