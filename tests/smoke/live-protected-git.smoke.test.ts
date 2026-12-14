/** Run with vitest.live.config.ts, SOLDECK_LIVE_PROTECTED_GIT_SMOKE=true, and
 * the sandbox project and region. SOLDECK_LIVE_GITHUB_EVENT_DIR must contain
 * body.bin, headers.json, and secret from a signed GitHub push to the fixture branch.
 * Runs as the signed-in Google account (Application Default Credentials). */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { postDeployment } from '../../apps/web/src/deployments-api';
import { confirmOperationHandler, createOperationHandler } from '../../apps/web/src/operations-api';
import { GcpApiError } from '../../packages/gcp/src/gcp-api-error';
import { GcpDay2OperationsAdapter } from '../../packages/gcp/src/gcp-day2-operations-adapter';
import { GcpDeploymentExecutionAdapter } from '../../packages/gcp/src/gcp-deployment-adapter';
import { GcpUserTokenProvider } from '../../packages/gcp/src/gcp-token-provider';
import type { ActorContext } from '../../packages/core/src/actor';
import { GitHubProviderAdapter, WebhookVerificationError, type Deployment, type DeploymentSourceConfig } from '../../packages/core/src/deployments';
import { applications, DEFAULT_ORGANIZATION_ID, LOCAL_DATABASE_URL } from '../../packages/db/src/index';
import { deployments, runDeploymentWorker } from '../../packages/db/src/deployments';
import { day2Operations, runOperationsWorker } from '../../packages/db/src/operations';
import { createHarness } from '../harness';
import { createAdminConnection } from '../test-database';
import { ALLOWED_LIVE_PROJECT_ID, ALLOWED_LIVE_REGION } from './live-database-guard';

const enabled = process.env.SOLDECK_LIVE_SMOKE_CONFIG === 'true' && process.env.SOLDECK_LIVE_PROTECTED_GIT_SMOKE === 'true';
// The GitHub repository the signed push in SOLDECK_LIVE_GITHUB_EVENT_DIR came from, as owner/name.
const repo = process.env.SOLDECK_LIVE_GITHUB_REPOSITORY?.trim() || 'example-owner/example-repo';
const branch = 'protected-deploy-test';
const helloImage = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:9654ebfdd31387ad4c1b79ca025ce55ed157d55abb29bdd6ec2231f754d8da0e';
const jobImage = 'docker.io/library/alpine@sha256:2d8a11041a92082ba21e364dec73559ce44f1de69b60fa68315f6d3774e59117';

test.skipIf(!enabled)('stages, approves, and automatically deploys protected Git builds in the sandbox', async () => {
  const project = ALLOWED_LIVE_PROJECT_ID;
  const region = ALLOWED_LIVE_REGION;
  if (process.env.SOLDECK_LIVE_SMOKE_PROJECT_ID !== project || process.env.SOLDECK_LIVE_SMOKE_REGION !== region) {
    throw new Error('Protected Git smoke is limited to the dedicated Soldeck sandbox and region.');
  }
  const eventDir = process.env.SOLDECK_LIVE_GITHUB_EVENT_DIR;
  if (!eventDir) throw new Error('Provide the captured GitHub push in SOLDECK_LIVE_GITHUB_EVENT_DIR.');
  const [rawBody, rawHeaders, secret] = await Promise.all([
    readFile(join(eventDir, 'body.bin')), readFile(join(eventDir, 'headers.json'), 'utf8'), readFile(join(eventDir, 'secret'), 'utf8'),
  ]);
  const headers = new Headers(JSON.parse(rawHeaders));
  headers.set('content-type', 'application/json');
  const git = new GitHubProviderAdapter(secret.trim());
  const push = await git.verifyPush(headers, rawBody);
  expect(push).toMatchObject({ repo, branch, commitSha: await git.resolveCommit(repo, branch) });

  const runId = randomUUID();
  const name = 'sd-git-' + runId.replaceAll('-', '').slice(0, 16);
  const jobName = name + '-noop';
  const base = `https://run.googleapis.com/v2/projects/${project}/locations/${region}`;
  const serviceUrl = `${base}/services/${name}`;
  const jobUrl = `${base}/jobs/${jobName}`;
  const artifactBase = 'https://artifactregistry.googleapis.com/v1';
  const artifactParent = `projects/${project}/locations/${region}`;
  const packageName = `${artifactParent}/repositories/soldeck/packages/${name}`;
  const packageUrl = `${artifactBase}/${packageName}`;
  const provider = new GcpUserTokenProvider();
  const adapter = new GcpDeploymentExecutionAdapter({}, provider);
  const traffic = new GcpDay2OperationsAdapter({}, provider);
  const readTraffic = () => traffic.readServiceTrafficState(project, region, name);
  const labels = { 'soldeck-smoke-run': runId };
  const submittedResources: string[] = [];
  let buildAttempted = false;
  const org = DEFAULT_ORGANIZATION_ID;
  // Soldeck has no roles: both labels act as the signed-in Google account.
  type Role = 'operator' | 'admin';
  const actors = {
    operator: { actor: 'operator@smoke.test', organizationId: org },
    admin: { actor: 'admin@smoke.test', organizationId: org },
  } as const;

  async function waitForOperation(operationName: string | undefined) {
    expect(operationName).toMatch(new RegExp(`^projects/(?:${project}|\\d+)/locations/${region}/operations/[\\w-]+$`));
    await expect.poll(async () => {
      const operation = await traffic.pollCloudRunOperation({ projectId: project, operationName: operationName! });
      if (operation.error) return operation.error;
      return operation.done;
    }, { timeout: 90_000, interval: 1000 }).toBe(true);
  }

  async function provision(url: string, kind: 'job' | 'service', body: object) {
    await expect(provider.requestJson(project, url)).rejects.toMatchObject({ status: 404 });
    submittedResources.push(url);
    const operation = await provider.requestJson<{ name?: string }>(project, `${base}/${kind}s?${kind}Id=${kind === 'job' ? jobName : name}`, {
      method: 'POST', redirect: 'error', body: JSON.stringify({ ...body, labels }),
    });
    await waitForOperation(operation.name);
  }

  vi.stubEnv('TEST_DATABASE_URL', LOCAL_DATABASE_URL);
  try {
    await expect(provider.requestJson(project, packageUrl)).rejects.toMatchObject({ status: 404 });
    await provision(serviceUrl, 'service', { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY', template: {
      scaling: { minInstanceCount: 0, maxInstanceCount: 1 }, containers: [{ image: helloImage }],
    } });
    await provision(jobUrl, 'job', { template: { taskCount: 1, template: { maxRetries: 0, timeout: '30s',
      containers: [{ image: jobImage, command: ['/bin/sh'], args: ['-c', 'exit 0'] }],
    } } });
    const baseline = await readTraffic();
    expect(baseline.latestReadyRevision).toBeTruthy();
    console.info('Created protected Git smoke Service and Job', { name, jobName });

    const harness = await createHarness();
    const { pool, boss } = harness;
    const database = new URL(pool.options.connectionString!).pathname.slice(1);
    try {
      const cloud = await harness.targets.register({ projectId: project, displayName: name, defaultRegion: region });
      const apps = applications(pool, org);
      const app = await apps.createApplication({ name });
      const environment = await apps.createEnvironment(app.id, { name, cloudTargetId: cloud.id, protectionTier: 'protected' });
      const resourceId = randomUUID();
      const jobId = randomUUID();
      await pool.query(`INSERT INTO managed_resources (id, organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $3, $4, 'service', $5, '{}', '{}', 'healthy'), ($2, $3, $4, 'job', $6, '{}', '{}', 'healthy')`,
      [resourceId, jobId, org, environment.id, name, jobName]);
      const get = async (actor: ActorContext) => deployments(pool, boss, actor);
      const getOperations = async (actor: ActorContext) => day2Operations(pool, boss, actor, traffic);
      const store = await get(actors.admin);
      const operations = await getOperations(actors.admin);
      const request = (_role: Role, body: unknown) => new Request('http://127.0.0.1', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const post = (role: Role, body: object) => postDeployment(environment.id, request(role, { managedResourceId: resourceId, ...body }), get, git);
      // A push reaches the store the way the worker's Pub/Sub receiver hands it over: headers and the raw body.
      const webhookStore = deployments(pool, boss, { actor: 'github-webhook', organizationId: org });
      const deliver = (eventHeaders: Headers) => webhookStore.handleGitWebhook(eventHeaders, new Uint8Array(rawBody), git);
      const source: DeploymentSourceConfig = { sourceType: 'git_cloud_build', repo, branch, buildStrategy: 'dockerfile',
        automaticDeploy: true, preDeployMigrationJobId: jobId };
      const configuration = { action: 'configure', source, confirmationText: name };
      expect((await post('operator', configuration)).status).toBe(403);
      expect((await post('admin', { ...configuration, confirmationText: 'wrong-name' })).status).toBe(400);
      expect(await deliver(headers)).toEqual([]);
      const configured = await post('admin', configuration);
      expect(configured.status).toBe(202);
      const reviewedSource = await configured.json();
      const stage = { action: 'deploy', mode: 'candidate', reviewedSource, confirmationText: name };
      expect((await post('operator', stage)).status).toBe(403);
      expect((await post('admin', { ...stage, commitSha: push!.commitSha })).status).toBe(400);

      await runDeploymentWorker(pool, boss, adapter);
      await runOperationsWorker(pool, boss, traffic);
      async function finished(deployment: Deployment) {
        console.info('Protected Git deployment queued', { id: deployment.id, commit: deployment.commitSha, mode: deployment.mode });
        await expect.poll(async () => {
          const current = await store.getDeployment(deployment.id);
          return ['failed', 'succeeded'].includes(current.status);
        }, { timeout: 240_000, interval: 1500 }).toBe(true);
        const result = await store.getDeployment(deployment.id);
        expect(result.status, JSON.stringify({ error: result.errorMessage, buildLogs: result.buildLogs,
          migrationLogs: result.migrationLogs, rolloutLogs: result.rolloutLogs })).toBe('succeeded');
        expect(result).toMatchObject({ buildId: expect.any(String), image: expect.stringMatching(/@sha256:[a-f0-9]{64}$/),
          migrationJobId: jobId, migrationOperationKnown: true, migrationLogs: expect.stringContaining(jobName) });
        console.info('Verified real build, migration, and Cloud Run revision', { name, deploymentId: result.id,
          buildId: result.buildId, revision: result.revisionName, image: result.image, outcome: result.rolloutOutcome });
        return result;
      }

      buildAttempted = true;
      const stagedResponse = await post('admin', stage);
      const stagedBody: Deployment = await stagedResponse.json();
      expect(stagedResponse.status, JSON.stringify(stagedBody)).toBe(202);
      expect(stagedBody.commitSha).toBe(push!.commitSha);
      const staged = await finished(stagedBody);
      expect(staged).toMatchObject({ mode: 'candidate', rolloutOutcome: 'staged', active: false });
      const current = await readTraffic();
      const liveRevision = () => readTraffic().then(snapshot => snapshot.effectiveTraffic.filter(target => target.percent > 0)
        .map(({ revision, percent }) => ({ revision, percent })));
      expect(await liveRevision()).toEqual([{ revision: baseline.latestReadyRevision, percent: 100 }]);
      const requested = await createOperationHandler(request('operator', {
        operationType: 'service_traffic_update', ownership: 'managed', resourceId,
        expectedEtag: current.etag, expectedDesiredTraffic: current.desiredTraffic, expectedTraffic: current.effectiveTraffic,
        desiredTraffic: [{ type: 'revision', revision: staged.revisionName, percent: 100 }],
      }), getOperations);
      const approval = await requested.json();
      expect(requested.status, JSON.stringify(approval)).toBe(202);
      expect(approval.status).toBe('awaiting_confirmation');
      const confirm = (role: Role, confirmationText: string) =>
        confirmOperationHandler(approval.id, request(role, { confirmationText }), getOperations);
      expect((await confirm('operator', name)).status).toBe(403);
      expect((await confirm('admin', 'wrong-name')).status).toBe(400);
      expect(await liveRevision()).toEqual([{ revision: baseline.latestReadyRevision, percent: 100 }]);
      expect((await confirm('admin', name)).status).toBe(202);
      await expect.poll(async () => {
        const operation = await operations.getOperation(approval.id);
        return { status: operation.status, error: operation.errorMessage };
      }, { timeout: 90_000, interval: 1000 }).toMatchObject({ status: 'succeeded' });
      expect(await liveRevision()).toEqual([{ revision: staged.revisionName, percent: 100 }]);
      console.info('Verified protected traffic approval', { operationId: approval.id, revision: staged.revisionName });

      const invalidHeaders = new Headers(headers);
      invalidHeaders.set('x-hub-signature-256', 'sha256=' + '0'.repeat(64));
      await expect(deliver(invalidHeaders)).rejects.toBeInstanceOf(WebhookVerificationError);
      const received = await deliver(headers);
      expect(received).toEqual([expect.objectContaining({ actor: push!.actor, commitSha: push!.commitSha })]);
      expect(await deliver(headers)).toEqual([]);
      const automatic = await finished(received[0]);
      expect(automatic).toMatchObject({ mode: 'automatic', rolloutOutcome: 'promoted', active: true });
      expect(await liveRevision()).toEqual([{ revision: automatic.revisionName, percent: 100 }]);
      console.info('Verified signed GitHub delivery and replay rejection', { delivery: headers.get('x-github-delivery'), revision: automatic.revisionName });
    } finally {
      await harness.close();
      const adminPool = createAdminConnection();
      try {
        expect((await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])).rowCount).toBe(0);
        console.info('Dropped smoke fixture database and verified its absence', database);
      } finally {
        await adminPool.end();
      }
    }
  } finally {
    vi.unstubAllEnvs();
    const cleanupResults = await Promise.allSettled(submittedResources.map(async url => {
      const resource = await provider.requestJson<{ labels?: Record<string, string> }>(project, url, { redirect: 'error' }).catch(error => {
        if (error instanceof GcpApiError && error.status === 404) return null;
        throw error;
      });
      if (!resource) return;
      expect(resource.labels?.['soldeck-smoke-run']).toBe(runId);
      const deletion = await provider.requestJson<{ name?: string }>(project, url, { method: 'DELETE', redirect: 'error' });
      await waitForOperation(deletion.name);
      await expect(provider.requestJson(project, url)).rejects.toMatchObject({ status: 404 });
      console.info('Deleted Cloud Run resource and verified HTTP 404', url);
    }));
    if (buildAttempted) {
      const imagePackage = await provider.requestJson<{ name?: string }>(project, packageUrl, { redirect: 'error' }).catch(error => {
        if (error instanceof GcpApiError && error.status === 404) return null;
        throw error;
      });
      if (imagePackage) {
        expect(imagePackage.name).toBe(packageName);
        const deletion = await provider.requestJson<{ name: string }>(project, packageUrl, { method: 'DELETE', redirect: 'error' });
        expect(deletion.name).toMatch(new RegExp(`^${artifactParent}/operations/[\\w-]+$`));
        await expect.poll(async () => {
          const operation = await provider.requestJson<{ done?: boolean; error?: { message?: string } }>(project, `${artifactBase}/${deletion.name}`, { redirect: 'error' });
          return operation.error?.message ?? operation.done;
        }, { timeout: 90_000, interval: 1000 }).toBe(true);
        await expect(provider.requestJson(project, packageUrl)).rejects.toMatchObject({ status: 404 });
        console.info('Deleted Artifact Registry package and verified HTTP 404', packageName);
      }
    }
    // eslint-disable-next-line no-unsafe-finally -- clean-up runs in finally on purpose: a smoke resource that could not be removed must fail the run, even if the test itself passed.
    for (const result of cleanupResults) if (result.status === 'rejected') throw result.reason;
  }
}, 660_000);
