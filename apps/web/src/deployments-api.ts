import { JsonBodyTooLarge, readJsonBody } from './json-body';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { isUuid } from '../../../packages/core/src/applications';
import { GcpDeploymentExecutionAdapter } from '../../worker/src/gcp-ops-adapter';
import { InvalidCandidateHealthPath, parseCandidateHealthPath, type CandidateHealthResult, type CandidateHealthTarget } from '../../../packages/core/src/candidate-health';
import { GcpCandidateHealthAdapter } from '../../worker/src/gcp-candidate-health';
import {
  DeploymentConflict, DeploymentNotFound, GitHubProviderAdapter, InvalidDeploymentConfig, WebhookVerificationError,
  type GitProviderPort,
} from '../../../packages/core/src/deployments';
import { InvalidOperationError, OperationNotFound, parseServiceTrafficTargets, pinnedTrafficMapsMatch } from '../../../packages/core/src/operations';
import type { ActorContext } from '../../../packages/core/src/actor';
import { deployments } from '../../../packages/db/src/deployments';
import { DEFAULT_ORGANIZATION_ID } from '@soldeck/db';
import { GitHubAppError, githubAppClientFromEnv } from '@soldeck/core/github-app';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getOperationsService, type GetOperationsService } from './operations-api';
import { getRuntime } from './runtime';
import { githubAppSetupAvailable } from './github-app-api';

type GetDeployments = (actor: ActorContext) => Promise<ReturnType<typeof deployments>>;

export async function getDeployments(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return deployments(pool, boss, actor);
}

function github() {
  let app;
  try { app = githubAppClientFromEnv(); } catch { /* Existing repository webhooks can still use legacy credentials. */ }
  return new GitHubProviderAdapter(process.env.SOLDECK_GITHUB_WEBHOOK_SECRET ?? '', process.env.SOLDECK_GITHUB_TOKEN, app);
}

async function respond(run: () => Promise<unknown>, status = 200) {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof JsonBodyTooLarge) return jsonNoStore({ error: error.message }, { status: 413 });
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    const code = error instanceof InvalidDeploymentConfig ? 400
      : error instanceof WebhookVerificationError ? 401
      : error instanceof DeploymentNotFound ? 404
      : error instanceof DeploymentConflict ? 409 : 500;
    return jsonNoStore({ error: code === 500 ? 'Deployment request failed. Try again.' : (error as Error).message }, { status: code });
  }
}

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
  return respond(async () => {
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

export async function postDeployment(
  environmentId: string,
  request: Request,
  get: GetDeployments = getDeployments,
  git: GitProviderPort = github(),
  candidateProbe = checkCandidate,
  getOperations: GetOperationsService = getOperationsService,
) {
  try {
    const actor = await authorizeRequest(request);
    if (!isUuid(environmentId)) throw new DeploymentNotFound('Environment not found.');
    if (!acceptsJson(request)) return unsupportedMediaType();
    const { body, confirmed } = splitConfirmOverrides(await readJsonBody(request));
    if (!body || typeof body.managedResourceId !== 'string') throw new InvalidDeploymentConfig('Choose a Managed Service or Job.');
    const store = await get(actor);
    if (body.action === 'configure') return jsonNoStore(await store.configureGitSource(
      body.managedResourceId, body.source, environmentId, body.confirmationText, async config => {
        const app = githubAppClientFromEnv();
        if (!app) throw new GitHubAppError('GitHub App is unavailable. Check the GitHub App settings in the Soldeck configuration.', 503);
        return (await app.branch(config.githubInstallationId, config.githubRepositoryId, config.repo, config.branch)).commitSha;
      },
    ), { status: 202 });
    if (body.action === 'stage_image') return jsonNoStore(await store.stageImage(
      body.managedResourceId, body.image, body.confirmationText, environmentId, body.promote ?? false, confirmed,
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
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof JsonBodyTooLarge) return jsonNoStore({ error: error.message }, { status: 413 });
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    const code = error instanceof GitHubAppError ? error.status
      : error instanceof InvalidDeploymentConfig || error instanceof InvalidOperationError || error instanceof InvalidCandidateHealthPath ? 400
      : error instanceof WebhookVerificationError ? 401
      : error instanceof DeploymentNotFound ? 404
      : error instanceof DeploymentConflict ? 409 : 500;
    return jsonNoStore({ error: code === 500 ? 'Deployment request failed. Try again.' : (error as Error).message }, { status: code });
  }
}

export function viewDeployment(id: string, get: GetDeployments = getDeployments, request?: Request) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).getDeployment(id);
  });
}

export async function rollbackDeployment(
  id: string,
  request: Request,
  get: GetDeployments = getDeployments,
  getOperations: GetOperationsService = getOperationsService,
) {
  try {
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
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof JsonBodyTooLarge) return jsonNoStore({ error: error.message }, { status: 413 });
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    const code = error instanceof InvalidDeploymentConfig || error instanceof InvalidOperationError ? 400
      : error instanceof WebhookVerificationError ? 401
      : error instanceof DeploymentNotFound || error instanceof OperationNotFound ? 404
      : error instanceof DeploymentConflict ? 409 : 500;
    return jsonNoStore({ error: code === 500 ? 'Deployment request failed. Try again.' : (error as Error).message }, { status: code });
  }
}

const legacyWebhookBodyLimit = 1_048_576;

function webhookBodyTooLarge() {
  return jsonNoStore({ error: 'GitHub webhook body exceeds 1 MiB.' }, { status: 413 });
}

async function readLegacyWebhookBody(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > legacyWebhookBodyLimit) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function handleGitHubWebhook(
  request: Request,
  get: GetDeployments = getDeployments,
  git: GitProviderPort = github(),
) {
  if (!acceptsJson(request)) return unsupportedMediaType();
  if (!/^sha256=[a-fA-F0-9]{64}$/.test(request.headers.get('x-hub-signature-256') ?? '')) {
    return jsonNoStore({ error: 'Missing or invalid GitHub webhook signature.' }, { status: 401 });
  }
  if (!request.headers.get('x-github-event')?.trim()) {
    return jsonNoStore({ error: 'Missing GitHub webhook event.' }, { status: 400 });
  }
  if (Number(request.headers.get('content-length')) > legacyWebhookBodyLimit) return webhookBodyTooLarge();
  let rawBody: Uint8Array | null;
  try {
    rawBody = await readLegacyWebhookBody(request.body);
  } catch {
    return jsonNoStore({ error: 'GitHub webhook body could not be read.' }, { status: 400 });
  }
  if (!rawBody) return webhookBodyTooLarge();
  const webhookActor: ActorContext = {
    actor: 'github-webhook',
    organizationId: DEFAULT_ORGANIZATION_ID,
  };
  return respond(async () => {
    return { deployments: await (await get(webhookActor)).handleGitWebhook(request.headers, rawBody, git) };
  }, 202);
}
