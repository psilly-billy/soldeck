import { candidateHealthTag } from '../packages/core/src/candidate-health';
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  listDeployments, postDeployment, rollbackDeployment, viewDeployment,
} from '../apps/web/src/deployments-api';
import { GcpDeploymentExecutionAdapter } from '../packages/gcp/src/gcp-deployment-adapter';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import type { ActorContext } from '../packages/core/src/actor';
import {
  JobRolloutPending, BuildPending, DeploymentConflict, type BuildHooks, GitHubProviderAdapter, WebhookVerificationError, type Deployment, type DeploymentExecution, type DeploymentLog,
} from '../packages/core/src/deployments';
import { FakeDeploymentExecutionAdapter, FakeGitProviderAdapter } from '../packages/core/src/fakes/deployments';
import type { ObservedServiceTrafficAllocation } from '../packages/core/src/external-resources';
import { type OperationRecord } from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { applications } from '../packages/db/src/applications';
import { recordInstallConflict } from '../packages/db/src/install-identity';
import { DEPLOYMENT_QUEUE, deployments, dispatchGitHubAppWebhook, runDeploymentWorker } from '../packages/db/src/deployments';
import { DEFAULT_ORGANIZATION_ID, migrate, reconcileOrphanedRollbacksEverywhere } from '../packages/db/src/index';
import { createHarness } from './harness';

const source = { sourceType: 'git_cloud_build', repo: 'Example/Checkout', branch: 'release/main', buildStrategy: 'buildpacks' };
const commit = 'a'.repeat(40);
const pushCommit = 'b'.repeat(40);
const webhookSecret = 'deployment-test-signature';
const pinned = (revision: string, percent = 100, tag?: string) => ({ type: 'revision' as const, revision, percent, ...(tag && { tag }) });

function json(body: unknown) {
  return new Request('http://localhost', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

function webhook(sha: string, delivery: string, secret = webhookSecret, ref = 'refs/heads/release/main', before?: string) {
  const body = JSON.stringify({ repository: { full_name: source.repo }, ref, after: sha, before, sender: { login: 'engineer' } });
  return new Request('http://localhost', { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-github-event': 'push', 'x-github-delivery': delivery,
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
  } });
}

/** A 409 "Are you sure?" answer naming exactly this warning (packages/core/src/overrides.ts). */
const needs = (code: string) => expect.objectContaining({
  code: 'confirmation_required', warnings: [expect.objectContaining({ code })],
});

describe('Git-connected Deployments', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let resourceId: string;
  let jobId: string;
  let environmentId: string;
  let otherEnvironmentId: string;
  let otherResourceId: string;
  const organizationId = DEFAULT_ORGANIZATION_ID;
  const otherOrg = randomUUID();
  const git = new FakeGitProviderAdapter(webhookSecret);
  let releaseBuild: (() => void) | undefined;
  let buildGate: Promise<void> | undefined;
  const buildRecoveryId = randomUUID();
  const buildSubmissions = vi.fn();
  const blockedMigrationPolls = new Set<string>();
  const execution = new class extends FakeDeploymentExecutionAdapter {
    readonly revokedGitEnvironments = new Set<string>();

    override async verifyGitSourceAccess(input: DeploymentExecution) {
      if (this.revokedGitEnvironments.has(input.environmentId)) throw new Error('GitHub repository access was revoked.');
    }

    readonly pollMigration = vi.fn(async (input: DeploymentExecution, operationName: string, log: DeploymentLog) => {
      if (blockedMigrationPolls.has(input.deploymentId)) throw new Error('Temporary Cloud Run read failure.');
      await log(`Resumed ${operationName}\n`);
    });

    override async build(input: DeploymentExecution, log: DeploymentLog, hooks?: BuildHooks) {
      if (input.projectId === 'deployment-build-recovery' && hooks) {
        if (!hooks.submitted) {
          await hooks.saveIntent();
          buildSubmissions();
        }
        if (hooks.buildId !== buildRecoveryId) throw new BuildPending('Cloud Build submission is unconfirmed.');
      }
      const result = await super.build(input, log);
      await buildGate;
      return result;
    }

    /** Holds a Service rollout for a project until the test releases it. */
    readonly rolloutGates = new Map<string, { entered: boolean; release: Promise<void> }>();

    override async rolloutService(...args: Parameters<FakeDeploymentExecutionAdapter['rolloutService']>) {
      const gate = this.rolloutGates.get(args[0].projectId);
      if (gate) {
        gate.entered = true;
        await gate.release;
      }
      return super.rolloutService(...args);
    }

  }();

  const get = async () => deployments(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const other = async () => deployments(harness.pool, harness.boss, otherOrg);
  // Choosing a GitHub App source needs a signed-in Google account with its own connection to the installation.
  const appAccount = 'operator@example.com';
  const withConnection = (scope: string) => deployments(harness.pool, harness.boss, { organizationId: scope, actor: appAccount, googleEmail: appAccount });
  const connect = (scope: string, installationId: string) => harness.pool.query(
    `INSERT INTO github_app_connections (organization_id, installation_id, google_account, github_installer) VALUES ($1, $2, $3, 'installer')`,
    [scope, installationId, appAccount]);
  const adapter = new FakeDay2OperationsAdapter();
  const getOperations = async (actor: ActorContext) => day2Operations(harness.pool, harness.boss, actor);

  async function fixture(organizationId: string, name: string, protectionTier: 'standard' | 'protected') {
    const target = await harness.forOrganization(organizationId).register({
      projectId: 'deployment-' + name, displayName: name, defaultRegion: 'us-central1',
    });
    const app = applications(harness.pool, organizationId);
    const application = await app.createApplication({ name: 'Checkout ' + name });
    const environment = await app.createEnvironment(application.id, { name, protectionTier, cloudTargetId: target.id });
    const { rows } = await harness.pool.query<{ id: string; resource_type: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, 'service', 'checkout', '{}', '{}', 'healthy'), ($1, $2, 'job', 'schema', '{}', '{}', 'healthy')
       RETURNING id, resource_type`, [organizationId, environment.id]);
    return { environmentId: environment.id, resourceId: rows[0].id, jobId: rows[1].id };
  }

  async function waitFor(id: string, status: Deployment['status']) {
    await expect.poll(async () => (await (await get()).getDeployment(id)).status, { timeout: 8000 }).toBe(status);
    return (await get()).getDeployment(id);
  }

  beforeAll(async () => {
    harness = await createHarness();
    await runDeploymentWorker(harness.pool, harness.boss, execution);
    await runOperationsWorker(harness.pool, harness.boss, adapter);
    await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrg, 'Other']);
    ({ environmentId, resourceId, jobId } = await fixture(DEFAULT_ORGANIZATION_ID, 'production', 'protected'));
    ({ environmentId: otherEnvironmentId, resourceId: otherResourceId } = await fixture(otherOrg, 'other', 'standard'));
    git.commits.set('example/checkout:release/main', commit);
  });

  afterAll(async () => {
    releaseBuild?.();
    await harness?.close();
  });

  it('configures Git, streams the build and completes manual and verified push Deployments before rolling back', async () => {
    expect((await postDeployment(environmentId, new Request('http://localhost', { method: 'POST' }), get, git)).status).toBe(415);
    expect((await postDeployment(environmentId, json({ action: 'deploy', managedResourceId: resourceId }), get, git)).status).toBe(409);
    expect((await postDeployment(environmentId, json({
      action: 'configure', managedResourceId: resourceId, source: { ...source, branch: 'bad..branch' },
    }), get, git)).status).toBe(400);
    const configured = await postDeployment(environmentId, json({
      action: 'configure', managedResourceId: resourceId, confirmationText: 'production',
      source: { ...source, preDeployMigrationJobId: jobId, automaticDeploy: true },
    }), get, git);
    expect(configured.status).toBe(202);
    expect(await configured.json()).toEqual({ ...source, repo: 'example/checkout', preDeployMigrationJobId: jobId, automaticDeploy: true });
    await (await get()).configureGitSource(jobId, { ...source, branch: 'job', automaticDeploy: true }, environmentId, 'production');
    await (await other()).configureGitSource(otherResourceId, source);
    expect((await postDeployment(otherEnvironmentId, json({ action: 'deploy', managedResourceId: resourceId }), get, git)).status).toBe(404);

    buildGate = new Promise<void>(resolve => { releaseBuild = resolve; });
    const response = await postDeployment(environmentId, json({ action: 'deploy', managedResourceId: resourceId }), get, git);
    expect(response.status).toBe(202);
    const manual: Deployment = await response.json();
    // The signed-in Google account starts the deployment.
    expect(manual).toMatchObject({ status: 'queued', commitSha: commit, actor: 'you@example.com',
      startedBy: { kind: 'operator', name: 'you@example.com' } });
    try {
      const building = await waitFor(manual.id, 'building');
      await expect.poll(async () => (await (await get()).getDeployment(building.id)).buildLogs,
        { timeout: 4000 }).toContain(commit);
    } finally {
      releaseBuild?.();
      buildGate = undefined;
    }
    const first = await waitFor(manual.id, 'succeeded');
    // Protected environment: the manual Git deploy is deployed without traffic, even though the client asked
    // for an automatic deploy and the source is preauthorized for automatic deploys.
    expect(manual).toMatchObject({ mode: 'candidate' });
    expect(first).toMatchObject({
      mode: 'candidate', rolloutOutcome: 'staged', rolloutReason: 'protected_environment',
      active: false, buildLogs: expect.stringContaining(commit),
      migrationLogs: expect.stringContaining('schema'), rolloutLogs: expect.stringContaining(commit),
      revisionName: expect.stringMatching(/^checkout-/), completedAt: expect.any(String),
    });
    expect(execution.calls.filter(call => call.execution.deploymentId === manual.id).map(call => call.phase))
      .toEqual(['build', 'migrate', 'rollout']);
    expect(execution.calls.find(call => call.phase === 'build' && call.execution.deploymentId === manual.id)?.execution).toMatchObject({
      projectId: 'deployment-production', region: 'us-central1', source: { buildStrategy: 'buildpacks' },
    });

    const delivery = randomUUID();
    // A push reaches the store the way the worker's receiver hands it over: headers and the raw body.
    const deliverPush = async (request: Request) =>
      (await get()).handleGitWebhook(request.headers, new Uint8Array(await request.arrayBuffer()), git);
    await expect(deliverPush(webhook(pushCommit, delivery, 'wrong-secret'))).rejects.toBeInstanceOf(WebhookVerificationError);
    expect(await deliverPush(webhook(pushCommit, delivery, webhookSecret, 'refs/heads/other'))).toEqual([]);
    const [push] = await deliverPush(webhook(pushCommit, delivery));
    expect(push).toMatchObject({ id: expect.any(String), managedResourceId: resourceId, actor: 'github:engineer', commitSha: pushCommit,
      startedBy: { kind: 'github_push', login: 'engineer', repository: 'example/checkout', branch: 'release/main' } });
    expect(await deliverPush(webhook(pushCommit, randomUUID()))).toEqual([]);
    const pushed = await waitFor(push.id, 'succeeded');
    // A verified push into a Protected environment also deploys without traffic.
    expect(push).toMatchObject({ mode: 'candidate' });
    expect(pushed).toMatchObject({ active: false, rolloutOutcome: 'staged', rolloutReason: 'protected_environment' });
    expect(await (await other()).listDeployments(otherEnvironmentId)).toEqual([]);
    expect((await viewDeployment(push.id, other)).status).toBe(404);
    expect((await rollbackDeployment(first.id, json({}), other, getOperations)).status).toBe(404);

    const expectedTraffic = [pinned(pushed.revisionName!)];
    const legacyId = randomUUID();
    await harness.pool.query(`
      INSERT INTO deployments (id, organization_id, environment_id, managed_resource_id, source_config,
        commit_sha, actor, status, revision_name, completed_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'legacy operator', 'rolled_back', $7, now())`,
    [legacyId, organizationId, environmentId, resourceId, source, commit, first.revisionName]);
    expect((await rollbackDeployment(first.id, json({ expectedTraffic }), get, getOperations)).status).toBe(400);
    const rolledBack = await rollbackDeployment(first.id, json({ expectedTraffic, expectedEtag: 'reviewed' }), get, getOperations);
    expect(rolledBack.status).toBe(202);
    const operation: OperationRecord = await rolledBack.json();
    expect(operation).toMatchObject({ operationType: 'service_rollback', status: 'awaiting_confirmation' });
    const history = await (await listDeployments(environmentId, new Request('http://localhost'), get)).json();
    expect(history.deployments.every((item: Deployment) => !item.buildLogs && !item.migrationLogs && !item.rolloutLogs)).toBe(true);
    expect(history.deployments).toEqual([
      expect.objectContaining({ id: legacyId, status: 'rolled_back' }),
      expect.objectContaining({ id: push.id, active: false, rolloutOutcome: 'staged' }),
      expect.objectContaining({ id: first.id, active: false, rolloutOutcome: 'staged' }),
    ]);

    const { rows } = await harness.pool.query("SELECT action FROM audit_log WHERE environment_id = $1 AND details ? 'deploymentId' ORDER BY id", [environmentId]);
    expect(rows.map(row => row.action)).toEqual([
      'deployment_requested', 'deployment_completed', 'deployment_requested', 'deployment_completed',
    ]);
    adapter.seedServiceTraffic('deployment-production', 'us-central1', 'checkout', {
      etag: 'reviewed', latestReadyRevision: pushed.revisionName!,
      readyRevisions: [pushed.revisionName!, first.revisionName!],
      desiredTraffic: expectedTraffic, effectiveTraffic: expectedTraffic,
    });
    const admin = await getOperations({ organizationId, actor: 'local operator' });
    await admin.confirmOperation(operation.id, 'production');
    await expect.poll(async () => (await admin.getOperation(operation.id)).status, { timeout: 10_000 }).toBe('succeeded');
    await expect(harness.pool.query("UPDATE audit_log SET outcome = 'tampered' WHERE environment_id = $1", [environmentId]))
      .rejects.toThrow('append-only');
  }, 20000);

  it('asks first in an environment in install conflict; a confirmed deployment is recorded and the worker runs it', async () => {
    const env = await fixture(organizationId, 'copied-deploy', 'standard');
    const service = deployments(harness.pool, harness.boss, { organizationId, actor: 'someone' });
    await service.configureGitSource(env.resourceId, source);
    await recordInstallConflict(harness.pool, { organizationId, environmentId: env.environmentId, kind: 'state_marker',
      otherInstallId: '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d' });
    await expect(service.triggerDeployment(env.resourceId, {}, git)).rejects.toMatchObject(needs('copied_database'));
    expect((await harness.pool.query('SELECT 1 FROM deployments WHERE environment_id = $1', [env.environmentId])).rowCount).toBe(0);
    const accepted = await service.triggerDeployment(env.resourceId, { confirmOverrides: new Set(['copied_database']) }, git);
    const { rows: [row] } = await harness.pool.query<{ confirmed_overrides: string[] }>(
      'SELECT confirmed_overrides FROM deployments WHERE id = $1', [accepted.id]);
    expect(row.confirmed_overrides).toEqual(['copied_database']);
    await waitFor(accepted.id, 'succeeded');
  }, 20000);

  it('blocks legacy sources after protection and reviews the exact Git source for manual staging', async () => {
    const env = await fixture(organizationId, 'newly-protected', 'standard');
    const admin = deployments(harness.pool, harness.boss, { organizationId, actor: 'admin' });
    const operator = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    const config = { ...source, branch: 'protected-test', preDeployMigrationJobId: env.jobId };
    git.commits.set('example/checkout:protected-test', commit);
    await operator.configureGitSource(env.resourceId, config);
    await applications(harness.pool, organizationId).setProtectionTier(env.environmentId, 'protected');
    const push = webhook(pushCommit, randomUUID(), webhookSecret, 'refs/heads/protected-test');
    expect(await operator.handleGitWebhook(push.headers, new Uint8Array(await push.arrayBuffer()), git)).toEqual([]);
    // A source saved before the Environment became protected is an "Are you sure?" warning, not a refusal.
    const countDeployments = async () => Number((await harness.pool.query<{ count: string }>(
      'SELECT count(*) FROM deployments WHERE environment_id = $1', [env.environmentId])).rows[0].count);
    const legacyStage = { mode: 'candidate', reviewedSource: config, confirmationText: 'newly-protected' };
    await expect(operator.triggerDeployment(env.resourceId, {}, git)).rejects.toMatchObject(needs('protected_environment'));
    await expect(operator.triggerDeployment(env.resourceId, legacyStage, git)).rejects.toMatchObject(needs('protected_environment'));
    expect(await countDeployments()).toBe(0);
    const accepted = await operator.triggerDeployment(env.resourceId,
      { ...legacyStage, confirmOverrides: new Set(['protected_environment']) }, git);
    expect(accepted).toMatchObject({ mode: 'candidate', commitSha: commit });
    expect(await waitFor(accepted.id, 'succeeded')).toMatchObject({ active: false });
    const { rows: [requested] } = await harness.pool.query(`SELECT details FROM audit_log
      WHERE action = 'deployment_requested' AND details->>'deploymentId' = $1`, [accepted.id]);
    expect(requested.details).toMatchObject({ acceptedOverrides: ['protected_environment'] });
    const reviewedSource = await admin.configureGitSource(env.resourceId, { ...config, automaticDeploy: false },
      env.environmentId, 'newly-protected');
    const stage = { mode: 'candidate', reviewedSource, confirmationText: 'newly-protected' };
    await expect(admin.triggerDeployment(env.resourceId, { ...stage, commitSha: pushCommit }, git)).rejects.toThrow('branch tip');
    await expect(admin.triggerDeployment(env.resourceId, { ...stage, reviewedSource: { ...reviewedSource, preDeployMigrationJobId: undefined } }, git))
      .rejects.toThrow('migration Job');
    const queued = await admin.triggerDeployment(env.resourceId, stage, git);
    expect(queued).toMatchObject({ mode: 'candidate', commitSha: commit });
    expect(await waitFor(queued.id, 'succeeded')).toMatchObject({ active: false });
  }, 20_000);

  it('records only verified matching pushes and stages protected candidates without changing traffic', async () => {
    const env = await fixture(organizationId, 'webhook-stage', 'protected');
    const admin = deployments(harness.pool, harness.boss, { organizationId, actor: 'admin' });
    const operator = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    const config = { ...source, branch: 'webhook-stage', automaticDeploy: false, webhookMode: 'candidate', preDeployMigrationJobId: env.jobId };
    const configured = () => operator.listSources(env.environmentId, env.resourceId);
    const request = (secret = webhookSecret, ref = 'refs/heads/webhook-stage', sha = pushCommit) =>
      webhook(sha, randomUUID(), secret, ref);
    const deliver = async (push: Request) => operator.handleGitWebhook(push.headers, new Uint8Array(await push.arrayBuffer()), git);

    await admin.configureGitSource(env.resourceId, config, env.environmentId, 'webhook-stage');
    vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_URL', 'https://receiver.example/github/webhook');
    vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_REPOSITORY', 'example/another-project');
    try {
      const read = () => listDeployments(env.environmentId, new Request(`http://localhost/?managedResourceId=${env.resourceId}`), async () => operator);
      expect(await (await read()).json()).toMatchObject({ webhookUrlRestricted: true });
      expect(await (await read()).json()).not.toHaveProperty('webhookUrl');
      vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_REPOSITORY', source.repo);
      expect(await (await read()).json()).toMatchObject({ webhookUrl: 'https://receiver.example/github/webhook', webhookUrlRestricted: false });
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(deliver(request('invalid-secret'))).rejects.toThrow();
    expect(await deliver(request(webhookSecret, 'refs/heads/some-other-branch'))).toEqual([]);
    expect((await configured())[0].lastWebhookDelivery).toBeNull();

    const [staged] = await deliver(request());
    expect(staged).toMatchObject({ mode: 'candidate', commitSha: pushCommit });
    const delivery = (await configured())[0].lastWebhookDelivery;
    expect(delivery).toEqual({ commitSha: pushCommit, receivedAt: expect.any(String), outcome: 'queued', deploymentId: staged.id });
    expect(await deliver(request())).toEqual([]);
    expect((await configured())[0].lastWebhookDelivery).toEqual(delivery);
    expect(await waitFor(staged.id, 'succeeded')).toMatchObject({ active: false, rolloutOutcome: 'staged', migrationJobId: env.jobId });

    await admin.configureGitSource(env.resourceId, { ...config, branch: 'replacement' }, env.environmentId, 'webhook-stage');
    expect((await configured())[0].lastWebhookDelivery).toBeNull();
  }, 20_000);

  it('retries unavailable branch checks, supersedes stale pushes, and preserves current force-pushes', async () => {
    // Automatic promotion only exists in Standard environments: Protected ones always deploy without traffic.
    const env = await fixture(organizationId, 'webhook-order', 'standard');
    const admin = deployments(harness.pool, harness.boss, { organizationId, actor: 'admin' });
    const operator = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    const branch = 'webhook-order';
    const gitRef = `example/checkout:${branch}`;
    const configured = () => operator.listSources(env.environmentId, env.resourceId);
    async function deliver(sha: string, receivedAt: string, before?: string) {
      const push = webhook(sha, randomUUID(), webhookSecret, `refs/heads/${branch}`, before);
      return operator.handleGitWebhook(push.headers, new Uint8Array(await push.arrayBuffer()), git, { durable: true, receivedAt });
    }
    await admin.configureGitSource(env.resourceId, { ...source, branch, automaticDeploy: true }, env.environmentId, branch);
    const originalTime = '2026-11-27T10:00:00Z';
    const newerTime = '2026-11-27T10:02:00Z';
    await expect(deliver(commit, originalTime)).rejects.toThrow('delivery can be retried');
    expect((await configured())[0].lastWebhookDelivery).toBeNull();

    buildGate = new Promise<void>(resolve => { releaseBuild = resolve; });
    let first: Deployment;
    let next: Deployment;
    try {
      git.commits.set(gitRef, commit);
      [first] = await deliver(commit, originalTime);
      await waitFor(first.id, 'building');
      git.commits.set(gitRef, pushCommit);
      [next] = await deliver(pushCommit, newerTime, commit);
      const latest = (await configured())[0].lastWebhookDelivery;
      const stale = 'c'.repeat(40);
      expect(await deliver(stale, '2026-11-27T10:01:00Z')).toEqual([]);
      expect(await deliver(stale, '2026-11-27T10:09:00Z')).toEqual([]);
      expect((await configured())[0].lastWebhookDelivery).toEqual(latest);
      const { rows } = await harness.pool.query('SELECT details FROM audit_log WHERE environment_id = $1 AND action = $2',
        [env.environmentId, 'git_webhook_superseded']);
      expect(rows).toEqual([{ details: expect.objectContaining({ commitSha: stale }) }]);
    } finally {
      releaseBuild?.();
      buildGate = undefined;
    }
    expect(await waitFor(first.id, 'succeeded')).toMatchObject({ active: false, rolloutOutcome: 'staged', rolloutReason: 'git_push_superseded' });
    expect(await waitFor(next.id, 'succeeded')).toMatchObject({ active: true, rolloutOutcome: 'promoted' });
    expect(await deliver('d'.repeat(40), '2026-11-27T10:03:00Z')).toEqual([]);
    expect((await configured())[0].lastWebhookDelivery?.outcome).toBe('superseded');

    git.commits.set(gitRef, commit);
    const [forced] = await deliver(commit, '2026-11-27T10:04:00Z', pushCommit);
    expect(await waitFor(forced.id, 'succeeded')).toMatchObject({ commitSha: commit, active: true, rolloutOutcome: 'promoted' });
    expect((await configured())[0].lastWebhookDelivery).toMatchObject({ outcome: 'queued', deploymentId: forced.id });
  }, 30_000);

  it('exposes canonical protection before connecting a new Git source for a standard alias', async () => {
    const primary = await fixture(organizationId, 'canonical-protected', 'protected');
    const { rows: [context] } = await harness.pool.query(
      'SELECT cloud_target_id, application_id FROM environments WHERE id = $1', [primary.environmentId],
    );
    const alias = await applications(harness.pool, organizationId).createEnvironment(context.application_id, {
      name: 'standard-alias', protectionTier: 'standard', cloudTargetId: context.cloud_target_id,
    });
    const aliasId = randomUUID();
    await harness.pool.query(`INSERT INTO managed_resources (id, organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, 'service', 'checkout', '{}', '{}', 'healthy')`, [aliasId, organizationId, alias.id]);
    const admin = deployments(harness.pool, harness.boss, { organizationId, actor: 'admin' });
    const operator = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    const config = { ...source, branch: 'alias', automaticDeploy: false };
    git.commits.set('example/checkout:alias', commit);
    const summary = await listDeployments(alias.id, new Request(`http://localhost/?managedResourceId=${aliasId}`), async () => operator);
    expect(await summary.json()).toMatchObject({ sources: [], protectionNames: { [aliasId]: 'canonical-protected' } });
    await expect(admin.configureGitSource(aliasId, config, alias.id, 'standard-alias')).rejects.toThrow('exact protected Environment');
    const reviewedSource = await admin.configureGitSource(aliasId, config, alias.id, 'canonical-protected');
    const stage = { mode: 'candidate', confirmationText: 'canonical-protected', reviewedSource };
    const candidate = await admin.triggerDeployment(aliasId, stage, git, alias.id);
    expect(await waitFor(candidate.id, 'succeeded')).toMatchObject({ rolloutOutcome: 'staged' });

    const buildingId = randomUUID();
    await harness.pool.query(`INSERT INTO deployments (id, organization_id, environment_id, managed_resource_id, source_config,
      commit_sha, actor, status, build_submitted_at) VALUES ($1, $2, $3, $4, $5, $6, 'fixture', 'building', now())`,
    [buildingId, organizationId, alias.id, aliasId, config, commit]);
    await expect(admin.recoverBuild(aliasId, buildingId, 'mark_failed', 'standard-alias', undefined, alias.id))
      .rejects.toThrow('exact confirmation name');
    expect(await admin.recoverBuild(aliasId, buildingId, 'mark_failed', 'canonical-protected', undefined, alias.id))
      .toMatchObject({ status: 'failed' });
  }, 20_000);

  it('persists ambiguous Cloud Build submission and resumes only with an attached build ID', async () => {
    const env = await fixture(organizationId, 'build-recovery', 'standard');
    const store = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    await store.configureGitSource(env.resourceId, { ...source, branch: 'recovery' });
    const queued = await store.triggerDeployment(env.resourceId, { commitSha: commit });
    await expect.poll(async () => (await store.getDeployment(queued.id)).errorMessage, { timeout: 8_000 })
      .toContain('Cloud Build submission is unconfirmed');
    expect(await store.getDeployment(queued.id)).toMatchObject({ buildSubmitted: true, buildId: null, status: 'building' });
    await expect(store.recoverBuild(env.resourceId, queued.id, 'resume', undefined, undefined, env.environmentId))
      .rejects.toThrow('Attach the Cloud Build ID');
    await store.recoverBuild(env.resourceId, queued.id, 'attach', undefined, buildRecoveryId, env.environmentId);
    expect(await waitFor(queued.id, 'succeeded')).toMatchObject({ buildId: buildRecoveryId });
    expect(buildSubmissions).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('deploys an image digest to a Managed Job (its Settings image) and refuses promote', async () => {
    const env = await fixture(organizationId, 'job-image', 'standard');
    const store = deployments(harness.pool, harness.boss, { organizationId, actor: 'job-operator' });
    const image = 'us-docker.pkg.dev/cloudrun/container/job@sha256:' + 'c'.repeat(64);
    await expect(store.stageImage(env.jobId, image.replace(/@.*/, ':latest'), image, env.environmentId)).rejects.toThrow();
    await expect(store.stageImage(env.jobId, image, image, env.environmentId, true)).rejects.toThrow(/Job/);
    const staged = await store.stageImage(env.jobId, image, image, env.environmentId);
    expect(staged).toMatchObject({ managedResourceId: env.jobId, image });
    expect(await waitFor(staged.id, 'succeeded')).toMatchObject({ image });
  }, 20_000);

  it('requests and removes a zero-percent candidate testing tag without changing the live split', async () => {
    const env = await fixture(organizationId, 'health-check', 'standard');
    const actor: ActorContext = { organizationId, actor: 'health-operator' };
    const store = deployments(harness.pool, harness.boss, actor);
    const getScoped = async () => store;
    const operations = await getOperations(actor);
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'b'.repeat(64);
    const candidate = await store.stageImage(env.resourceId, image, image, env.environmentId);
    const deployed = await waitFor(candidate.id, 'succeeded');
    const revision = deployed.revisionName!;
    const baseline = [pinned('checkout-active', 90), pinned('checkout-previous', 10, 'prior')];
    const seedTraffic = (desiredTraffic: ObservedServiceTrafficAllocation[], effectiveTraffic: ObservedServiceTrafficAllocation[]) =>
      adapter.seedServiceTraffic('deployment-health-check', 'us-central1', 'checkout', {
        etag: 'health-reviewed', latestReadyRevision: revision,
        readyRevisions: ['checkout-active', 'checkout-previous', revision],
        desiredTraffic, effectiveTraffic,
      });
    const request = (body: object) => json({ managedResourceId: env.resourceId, deploymentId: candidate.id, ...body });
    const probe = vi.fn(async (target: { deploymentId: string; revision: string }, path: string) => ({
      deploymentId: target.deploymentId, revision: target.revision, path, status: 'healthy' as const,
      httpStatus: 204, detail: 'success', checkedAt: new Date().toISOString(),
    }));
    const movingTag = pinned(revision, 0, 'moving-preview');
    for (const [expectedDesiredTraffic, expectedTraffic] of [
      [[{ type: 'latest' as const, percent: 90 }, baseline[1]], [pinned(revision, 90), baseline[1]]],
      [[...baseline, { type: 'latest' as const, percent: 0, tag: movingTag.tag }], [...baseline, movingTag]],
      [[], [pinned(revision, 100)]],
    ] as const) {
      seedTraffic([...expectedDesiredTraffic], [...expectedTraffic]);
      for (const enabled of [true, false]) {
        const rejected = await postDeployment(env.environmentId, request({
          action: 'candidate_health_tag', enabled, expectedTraffic, expectedDesiredTraffic,
          expectedEtag: 'health-reviewed',
        }), getScoped, git, probe, getOperations);
        expect(rejected.status).toBe(400);
        expect(await rejected.json()).toMatchObject({ error: expect.stringContaining('follows LATEST') });
      }
    }
    seedTraffic(baseline, baseline);
    const enable = await postDeployment(env.environmentId, request({
      action: 'candidate_health_tag', enabled: true, expectedTraffic: baseline, expectedDesiredTraffic: baseline, expectedEtag: 'health-reviewed',
    }), getScoped, git, probe, getOperations);
    expect(enable.status).toBe(202);
    const enabled = await enable.json() as OperationRecord;
    await expect.poll(async () => (await operations.getOperation(enabled.id)).status, { timeout: 8_000 }).toBe('succeeded');
    const tagged = [...baseline, pinned(revision, 0, candidateHealthTag(candidate.id))];
    const snapshot = await adapter.readServiceTrafficState('deployment-health-check', 'us-central1', 'checkout');
    expect(snapshot.effectiveTraffic).toEqual(tagged);

    expect((await postDeployment(env.environmentId, request({ action: 'candidate_health', path: '//unsafe.example' }),
      getScoped, git, probe, getOperations)).status).toBe(400);
    expect(probe).not.toHaveBeenCalled();
    const evidence = await postDeployment(env.environmentId, request({ action: 'candidate_health', path: '/ready' }),
      getScoped, git, probe, getOperations);
    expect(evidence.status).toBe(200);
    expect(await evidence.json()).toMatchObject({ deploymentId: candidate.id, revision, status: 'healthy' });
    const { rows } = await harness.pool.query(`SELECT actor, outcome, details FROM audit_log
      WHERE environment_id = $1 AND action = 'deployment_candidate_health_checked'`, [env.environmentId]);
    expect(rows[0]).toMatchObject({
      actor: 'health-operator', outcome: 'healthy', details: { deploymentId: candidate.id, revision, path: '/ready', httpStatus: 204 },
    });

    const remove = await postDeployment(env.environmentId, request({
      action: 'candidate_health_tag', enabled: false, expectedTraffic: tagged, expectedDesiredTraffic: tagged, expectedEtag: snapshot.etag,
    }), getScoped, git, probe, getOperations);
    expect(remove.status).toBe(202);
    const removed = await remove.json() as OperationRecord;
    await expect.poll(async () => (await operations.getOperation(removed.id)).status, { timeout: 8_000 }).toBe('succeeded');
    expect((await adapter.readServiceTrafficState('deployment-health-check', 'us-central1', 'checkout')).effectiveTraffic).toEqual(baseline);
  }, 20_000);

  it('releases database locks during a candidate probe and rechecks the caller and target before recording evidence', async () => {
    const env = await fixture(organizationId, 'health-probe', 'standard');
    const store = deployments(harness.pool, harness.boss, { organizationId, actor: 'health-operator' });
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'b'.repeat(64);
    const staged = await store.stageImage(env.resourceId, image, image, env.environmentId);
    const finished = await waitFor(staged.id, 'succeeded');
    let release = () => {};
    const hold = new Promise<void>(resolve => { release = resolve; });
    const started = vi.fn();
    const probe = store.checkCandidateHealth(env.resourceId, finished.id, env.environmentId, async target => {
      started();
      await hold;
      return { deploymentId: target.deploymentId, revision: target.revision, path: '/ready', checkedAt: new Date().toISOString(),
        status: 'healthy', httpStatus: 204, detail: 'successful response' };
    });
    const rejected = expect(probe).rejects.toThrow('protection changed');
    try {
      await expect.poll(() => started.mock.calls.length).toBe(1);
      // This takes a row write lock. It must complete while the provider request is still outstanding.
      await applications(harness.pool, organizationId).setProtectionTier(env.environmentId, 'protected');
    } finally {
      release();
    }
    await rejected;
    const audit = await harness.pool.query(`SELECT 1 FROM audit_log
      WHERE environment_id = $1 AND action = 'deployment_candidate_health_checked'`, [env.environmentId]);
    expect(audit.rowCount).toBe(0);
  });

  it('pages through lightweight Deployment history with stable ties', async () => {
    const env = await fixture(organizationId, 'history-page', 'standard');
    await harness.pool.query(`INSERT INTO deployments (organization_id, environment_id, managed_resource_id,
      source_config, commit_sha, actor, status, build_logs, completed_at)
      SELECT $1, $2, $3, $4::jsonb, $5, 'history-test', 'succeeded', repeat('log', 1024), now()
      FROM generate_series(1, 101)`, [organizationId, env.environmentId, env.resourceId, JSON.stringify(source), commit]);
    const first = await (await listDeployments(env.environmentId, new Request('http://localhost'), get)).json();
    expect(first.deployments).toHaveLength(100);
    expect(first.deployments[0].buildLogs).toBe('');
    const second = await (await listDeployments(env.environmentId,
      new Request(`http://localhost/?before=${first.nextCursor}`), get)).json();
    expect(second.deployments).toHaveLength(1);
    expect(first.deployments.map((entry: Deployment) => entry.id)).not.toContain(second.deployments[0].id);
    expect(second.nextCursor).toBeUndefined();
    expect((await (await get()).getDeployment(second.deployments[0].id)).buildLogs).toHaveLength(3072);
  });

  it('retains the active revision and persists migration logs when the migration Job fails', async () => {
    const store = await get();
    await store.configureGitSource(resourceId, { ...source, preDeployMigrationJobId: jobId, automaticDeploy: true }, environmentId, 'production');
    const current = (await store.listDeployments(environmentId, resourceId)).find(deployment => deployment.active);
    execution.migrationError = new Error('Schema migration exited with status 1.');
    try {
      const queued = await store.triggerDeployment(resourceId, {}, git);
      const failed = await waitFor(queued.id, 'failed');
      expect(failed).toMatchObject({
        active: false, migrationLogs: expect.stringContaining('schema'), rolloutLogs: '', revisionName: null,
        errorMessage: execution.migrationError.message,
      });
      expect(execution.calls.filter(call => call.execution.deploymentId === queued.id).map(call => call.phase))
        .toEqual(['build', 'migrate']);
      expect((await store.listDeployments(environmentId, resourceId)).find(deployment => deployment.active)?.id).toBe(current?.id);
      const { rows } = await harness.pool.query(
        "SELECT action FROM audit_log WHERE organization_id = $1 AND details->>'deploymentId' = $2 ORDER BY id",
        [DEFAULT_ORGANIZATION_ID, queued.id]);
      expect(rows).toEqual([{ action: 'deployment_requested' }, { action: 'deployment_failed' }]);
    } finally {
      execution.migrationError = undefined;
    }
  });

  async function seedDeployment({ environmentId, resourceId }: { environmentId: string; resourceId: string },
    status: 'migrating' | 'rolling_out' | 'succeeded', config: object, operationName: string | null = null) {
    const { rows: [row] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor,
        status, image, revision_name, completed_at, migration_submitted_at, migration_operation_name)
      VALUES ($1, $2, $3, $4, $5, 'fixture', $6, 'built:img',
        CASE WHEN $6 = 'succeeded' THEN 'checkout-previous' END,
        CASE WHEN $6 = 'succeeded' THEN clock_timestamp() END,
        CASE WHEN $6 = 'migrating' THEN clock_timestamp() END, $7)
      RETURNING id`, [organizationId, environmentId, resourceId, config, commit, status, operationName]);
    return row.id;
  }

  const storedOperation = 'projects/deployment-resume/locations/us-central1/operations/migration';
  it.each([
    { name: 'resume', operationName: storedOperation, expected: 'succeeded' },
    { name: 'unknown', operationName: null, expected: 'migrating' },
  ] as const)('handles redelivery with $name migration submission outcome without replaying it', async ({ name, operationName, expected }) => {
    const env = await fixture(organizationId, name, 'standard');
    const id = await seedDeployment(env, 'migrating', { ...source, preDeployMigrationJobId: env.jobId }, operationName);
    await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: id });

    if (!operationName) await expect.poll(async () => (await (await get()).getDeployment(id)).errorMessage, { timeout: 8000 })
      .toContain('migration submission outcome is unknown');
    const deployment = await waitFor(id, expected);
    const phases = execution.calls.filter(call => call.execution.deploymentId === id).map(call => call.phase);
    const polls = execution.pollMigration.mock.calls.filter(([input]) => input.deploymentId === id);
    expect(phases).toEqual(operationName ? ['rollout'] : []);
    expect(polls.map(([, operation]) => operation)).toEqual(operationName ? [operationName] : []);
    if (operationName) expect(deployment.migrationLogs).toContain(operationName);
    else expect(deployment.errorMessage).toContain('migration submission outcome is unknown');
    expect(deployment).not.toHaveProperty('migrationSubmittedAt');
    expect(deployment).not.toHaveProperty('migrationOperationName');
  });

  it('keeps a known migration reserved after a read error and rejects abandonment while Cloud Run reports it is running', async () => {
    const env = await fixture(organizationId, 'migration-read', 'standard');
    const admin = deployments(harness.pool, harness.boss, { organizationId, actor: 'admin' });
    const operator = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    const id = await seedDeployment(env, 'migrating', { ...source, preDeployMigrationJobId: env.jobId }, storedOperation);
    blockedMigrationPolls.add(id);
    try {
      const initialJob = await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: id }, { retryLimit: 0 });
      if (!initialJob) throw new Error('Could not enqueue the migration polling fixture.');
      await expect.poll(async () => (await harness.boss.getJobById(DEPLOYMENT_QUEUE, initialJob))?.state, { timeout: 8000 }).toBe('failed');
      expect((await admin.getDeployment(id)).errorMessage).toContain('read failure');
      expect(await admin.getDeployment(id)).toMatchObject({ status: 'migrating', migrationOperationKnown: true });
      const abandon = { resolution: 'mark_failed', confirmationText: 'schema', operationName: undefined, evidence: 'Reviewed Cloud Run operation' };
      await expect(admin.recoverMigration(env.resourceId, id, abandon, env.environmentId, {
        readMigrationOperation: async () => 'running',
      })).rejects.toThrow('still running');
      await expect(admin.recoverMigration(env.resourceId, id, abandon, env.environmentId, {
        readMigrationOperation: async () => 'terminal',
      })).rejects.toThrow('verified terminal response');
      await admin.configureGitSource(env.resourceId, source);
      await expect(admin.triggerDeployment(env.resourceId, { commitSha: commit })).rejects.toThrow('migration Job');
      blockedMigrationPolls.delete(id);
      await operator.recoverMigration(env.resourceId, id,
        { resolution: 'recheck', confirmationText: undefined, operationName: undefined, evidence: undefined }, env.environmentId);
      expect(await waitFor(id, 'succeeded')).toMatchObject({ errorMessage: null });
      expect(execution.calls.filter(call => call.execution.deploymentId === id).map(call => call.phase)).toEqual(['rollout']);
    } finally {
      blockedMigrationPolls.delete(id);
    }
  }, 20_000);

  it('adopts an unknown migration only after provider correlation verifies it', async () => {
    const env = await fixture(organizationId, 'migration-adopt', 'standard');
    const store = deployments(harness.pool, harness.boss, { organizationId, actor: 'operator' });
    const id = await seedDeployment(env, 'migrating', { ...source, preDeployMigrationJobId: env.jobId });
    const marker = randomUUID();
    await harness.pool.query('UPDATE deployments SET migration_correlation_id = $2 WHERE id = $1', [id, marker]);
    const request = { resolution: 'attach', confirmationText: 'schema', operationName: storedOperation, evidence: undefined };
    // Google refused reading the operation: its reason reaches the user. A missing operation keeps the explanation.
    const refusal = new GcpApiError("Permission 'run.operations.get' denied on resource.", 403, 'https://run.googleapis.com/v2/x');
    const verify = vi.fn().mockRejectedValueOnce(refusal)
      .mockRejectedValueOnce(new GcpApiError('Operation not found.', 404, 'https://run.googleapis.com/v2/x'))
      .mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(store.recoverMigration(env.resourceId, id, request, env.environmentId, { verifyMigrationOperation: verify }))
      .rejects.toBe(refusal);
    await expect(store.recoverMigration(env.resourceId, id, request, env.environmentId, { verifyMigrationOperation: verify }))
      .rejects.toThrow('Could not verify the Cloud Run operation');
    await expect(store.recoverMigration(env.resourceId, id, request, env.environmentId, { verifyMigrationOperation: verify }))
      .rejects.toThrow('not correlated');
    expect(await store.getDeployment(id)).toMatchObject({ status: 'migrating', migrationOperationKnown: false });
    await store.recoverMigration(env.resourceId, id, request, env.environmentId, { verifyMigrationOperation: verify });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ deploymentId: id }), 'schema', storedOperation, marker, expect.any(Date));
    expect(await waitFor(id, 'succeeded')).toMatchObject({ migrationOperationKnown: true });
    expect(execution.calls.filter(call => call.execution.deploymentId === id).map(call => call.phase)).toEqual(['rollout']);
  }, 20_000);

  it('requires approval for immutable image staging and records a non-serving candidate', async () => {
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '9'.repeat(64);
    const body = { action: 'stage_image', image, managedResourceId: resourceId };
    const store = await get();
    await expect(store.stageImage(resourceId, image.replace(/@.*/, ':latest'), 'production', environmentId))
      .rejects.toThrow('sha256 digest');
    await expect(store.stageImage(resourceId, image, image, environmentId)).rejects.toThrow('protected Environment');
    const response = await postDeployment(environmentId, json({ ...body, confirmationText: 'production' }), get, git);
    expect(response.status).toBe(202);
    const queued = await response.json() as Deployment;
    expect(queued).toMatchObject({ sourceType: 'image_digest', mode: 'candidate', image });
    const staged = await waitFor(queued.id, 'succeeded');
    expect(staged).toMatchObject({ active: false, buildLogs: '', migrationLogs: '' });
    expect(staged.revisionName).toBeTruthy();
  }, 20_000);

  describe('image deploy to an existing service (Deploy flow)', () => {
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '7'.repeat(64);
    const getScoped = async (actor: ActorContext) => deployments(harness.pool, harness.boss, actor);
    const stage = (environmentId: string, body: Record<string, unknown>) =>
      postDeployment(environmentId, json({ action: 'stage_image', image, ...body }), getScoped, git);
    const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error;

    it('promotes by default through automatic promotion, or stages without traffic when asked', async () => {
      const env = await fixture(organizationId, 'image-promote', 'standard');
      const promoted = await stage(env.environmentId,
        { managedResourceId: env.resourceId, confirmationText: image, promote: true });
      expect(promoted.status).toBe(202);
      const queued = await promoted.json() as Deployment;
      expect(queued).toMatchObject({ sourceType: 'image_digest', mode: 'automatic', image, actor: 'you@example.com' });
      expect(await waitFor(queued.id, 'succeeded')).toMatchObject({ rolloutOutcome: 'promoted', active: true });

      const staged = await stage(env.environmentId,
        { managedResourceId: env.resourceId, confirmationText: image, promote: false });
      expect(staged.status).toBe(202);
      const candidate = await staged.json() as Deployment;
      expect(candidate).toMatchObject({ mode: 'candidate' });
      expect(await waitFor(candidate.id, 'succeeded')).toMatchObject({ rolloutOutcome: 'staged', active: false });

      // Leaving `promote` out keeps the old behaviour of "Stage image digest": no traffic.
      const legacy = await stage(env.environmentId, { managedResourceId: env.resourceId, confirmationText: image });
      expect((await legacy.json() as Deployment).mode).toBe('candidate');
    }, 20_000);

    it('does not promote while automatic promotion is paused for the service', async () => {
      const env = await fixture(organizationId, 'image-paused', 'standard');
      await harness.pool.query(`INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, auto_promote_paused)
        VALUES ($1, 'deployment-image-paused', 'us-central1', 'checkout', true)`, [organizationId]);
      const response = await stage(env.environmentId,
        { managedResourceId: env.resourceId, confirmationText: image, promote: true });
      expect(response.status).toBe(202);
      const queued = await response.json() as Deployment;
      expect(await waitFor(queued.id, 'succeeded'))
        .toMatchObject({ mode: 'automatic', rolloutOutcome: 'staged', rolloutReason: 'promotion_paused', active: false });
    }, 20_000);

    it('keeps every guard on the promoting path', async () => {
      const env = await fixture(organizationId, 'image-guards', 'standard');
      const { rows: [pending] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, status) VALUES ($1, $2, 'service', 'unbuilt', '{}', 'pending')
        RETURNING id`, [organizationId, env.environmentId]);
      // Only an adopted service can be released (removed from Soldeck while it keeps running in GCP).
      const { rows: [released] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver, adoption, released_at)
        VALUES ($1, $2, 'service', 'released', '{}', '{}', 'healthy', 'cloud_run', $3, now()) RETURNING id`,
      [organizationId, env.environmentId, { identity: { projectId: 'deployment-image-guards', region: 'us-central1', nativeName: 'released' } }]);
      const body = { managedResourceId: env.resourceId, confirmationText: image, promote: true };
      const wrong = await stage(env.environmentId, { ...body, confirmationText: 'something else' });
      expect(wrong.status).toBe(400);
      expect(await errorOf(wrong)).toContain('exact image digest');
      expect((await stage(env.environmentId, { ...body, confirmationText: undefined })).status).toBe(400);
      expect((await stage(env.environmentId, { ...body, promote: 'yes' })).status).toBe(400);
      // A service of another environment, another organization, a removed one, or an unknown id.
      expect((await stage(environmentId, body)).status).toBe(404);
      expect((await stage(otherEnvironmentId, { ...body, managedResourceId: otherResourceId })).status).toBe(404);
      expect((await stage(env.environmentId, { ...body, managedResourceId: otherResourceId })).status).toBe(404);
      expect((await stage(env.environmentId, { ...body, managedResourceId: released.id })).status).toBe(404);
      expect((await stage(env.environmentId, { ...body, managedResourceId: randomUUID() })).status).toBe(404);
      // A Job takes an image but has no traffic to promote; a service still being set up is refused.
      const jobPromote = await stage(env.environmentId, { ...body, managedResourceId: env.jobId });
      expect(jobPromote.status).toBe(400);
      expect(await errorOf(jobPromote)).toContain('no traffic to promote');
      expect((await stage(env.environmentId, { ...body, managedResourceId: pending.id })).status).toBe(409);
      const { rows: [{ count }] } = await harness.pool.query<{ count: string }>(
        'SELECT count(*) FROM deployments WHERE environment_id = $1', [env.environmentId]);
      expect(Number(count)).toBe(0);
    }, 20_000);

    it('rejects an adopted service', async () => {
      const env = await fixture(organizationId, 'image-adopted', 'standard');
      const { rows: [adopted] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver, adoption)
        VALUES ($1, $2, 'service', 'adopted', '{}', '{}', 'healthy', 'cloud_run', $3) RETURNING id`,
      [organizationId, env.environmentId, { identity: { projectId: 'deployment-image-adopted', region: 'us-central1', nativeName: 'adopted' } }]);
      expect((await stage(env.environmentId,
        { managedResourceId: adopted.id, confirmationText: image, promote: true })).status).toBe(409);
    });

    it('needs the typed environment name in a Protected environment, and promotes there only after the warning is accepted', async () => {
      const env = await fixture(organizationId, 'image-protected', 'protected');
      const body = { managedResourceId: env.resourceId, promote: false };
      const image_ = await stage(env.environmentId, { ...body, confirmationText: image });
      expect(image_.status).toBe(400);
      expect(await errorOf(image_)).toContain('protected Environment name');
      expect((await stage(env.environmentId, body)).status).toBe(400);
      expect((await stage(env.environmentId, { ...body, confirmationText: 'Image-Protected' })).status).toBe(400);
      // Promoting straight away in a protected Environment is a warning the user can accept.
      const promoted = await stage(env.environmentId, { ...body, promote: true, confirmationText: 'image-protected' });
      expect(promoted.status).toBe(409);
      expect(await promoted.json()).toMatchObject(needs('protected_environment'));
      const { rows: [{ count }] } = await harness.pool.query<{ count: string }>(
        "SELECT count(*) FROM deployments WHERE environment_id = $1 AND rollout_mode = 'automatic'", [env.environmentId]);
      expect(Number(count)).toBe(0);
      const accepted = await stage(env.environmentId, { ...body, confirmationText: 'image-protected' });
      expect(accepted.status).toBe(202);
      const queued = await accepted.json() as Deployment;
      expect(queued).toMatchObject({ mode: 'candidate', actor: 'you@example.com' });
      expect(await waitFor(queued.id, 'succeeded')).toMatchObject({ rolloutOutcome: 'staged', active: false });
      const overridden = await stage(env.environmentId,
        { ...body, promote: true, confirmationText: 'image-protected', confirmOverrides: ['protected_environment'] });
      expect(overridden.status).toBe(202);
      const promotedNow = await overridden.json() as Deployment;
      expect(promotedNow).toMatchObject({ mode: 'automatic' });
      expect(await waitFor(promotedNow.id, 'succeeded')).toMatchObject({ rolloutOutcome: 'promoted', active: true });
      const { rows: [requested] } = await harness.pool.query(`SELECT details FROM audit_log
        WHERE action = 'deployment_requested' AND details->>'deploymentId' = $1`, [promotedNow.id]);
      expect(requested.details).toMatchObject({ acceptedOverrides: ['protected_environment'] });
    }, 20_000);
  });

  it('does not automatically promote a Git build after the control generation changes', async () => {
    const store = await get();
    // Automatic promotion only exists in Standard environments: Protected ones always deploy without traffic.
    const env = await fixture(organizationId, 'generation-change', 'standard');
    await store.configureGitSource(env.resourceId, { ...source, automaticDeploy: true }, env.environmentId);
    buildGate = new Promise(resolve => { releaseBuild = resolve; });
    try {
      const queued = await store.triggerDeployment(env.resourceId, {}, git);
      expect(queued).toMatchObject({ mode: 'automatic' });
      await waitFor(queued.id, 'building');
      await harness.pool.query(
        `INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, promotion_generation)
         VALUES ($1, 'deployment-generation-change', 'us-central1', 'checkout', 1)
         ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE
         SET promotion_generation = service_traffic_controls.promotion_generation + 1`, [organizationId],
      );
      releaseBuild?.();
      const staged = await waitFor(queued.id, 'succeeded');
      expect(staged).toMatchObject({ mode: 'automatic', active: false, rolloutOutcome: 'staged', rolloutReason: 'promotion_changed' });
      expect(await store.candidateHealthTarget(env.resourceId, staged.id, env.environmentId)).toMatchObject({ revision: staged.revisionName });
    } finally {
      releaseBuild?.();
      buildGate = undefined;
    }
  }, 20_000);

  it('keeps Standard environment Git deploys unchanged: manual and push deploys promote automatically', async () => {
    const store = await get();
    const env = await fixture(organizationId, 'standard-promotes', 'standard');
    const config = { ...source, branch: 'standard-promotes', automaticDeploy: true };
    git.commits.set('example/checkout:standard-promotes', commit);
    await store.configureGitSource(env.resourceId, config, env.environmentId);
    const manual = await store.triggerDeployment(env.resourceId, {}, git);
    expect(manual).toMatchObject({ mode: 'automatic' });
    expect(await waitFor(manual.id, 'succeeded')).toMatchObject({ active: true, rolloutOutcome: 'promoted', rolloutReason: null });
    const push = webhook(pushCommit, randomUUID(), webhookSecret, 'refs/heads/standard-promotes');
    git.commits.set('example/checkout:standard-promotes', pushCommit);
    const [pushed] = await store.handleGitWebhook(push.headers, new Uint8Array(await push.arrayBuffer()), git);
    expect(pushed).toMatchObject({ mode: 'automatic', commitSha: pushCommit });
    expect(await waitFor(pushed.id, 'succeeded')).toMatchObject({ active: true, rolloutOutcome: 'promoted' });
  }, 20_000);

  it('never promotes in a Protected environment at the worker, even for a deployment stored as automatic', async () => {
    const store = await get();
    const env = await fixture(organizationId, 'protected-later', 'standard');
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'e'.repeat(64);
    let release!: () => void;
    const gate = { entered: false, release: new Promise<void>(resolve => { release = resolve; }) };
    execution.rolloutGates.set('deployment-protected-later', gate);
    try {
      // Queued in a Standard environment as an automatic (promoting) deploy.
      const queued = await store.stageImage(env.resourceId, image, image, env.environmentId, true);
      expect(queued).toMatchObject({ mode: 'automatic' });
      await expect.poll(() => gate.entered, { timeout: 8000 }).toBe(true);
      // The environment becomes Protected while the rollout runs: the worker must not move traffic.
      await applications(harness.pool, organizationId).setProtectionTier(env.environmentId, 'protected');
      release();
      const staged = await waitFor(queued.id, 'succeeded');
      expect(staged).toMatchObject({ mode: 'automatic', active: false, rolloutOutcome: 'staged', rolloutReason: 'protected_environment' });
    } finally {
      release();
      execution.rolloutGates.delete('deployment-protected-later');
    }
  }, 20_000);

  it('backfills actual historical rollout outcome from the completion audit even when active has changed', async () => {
    const env = await fixture(organizationId, 'rollout-history', 'standard');
    const stagedId = await seedDeployment(env, 'succeeded', source);
    const promotedId = await seedDeployment(env, 'succeeded', source);
    await harness.pool.query(`INSERT INTO audit_log (organization_id, environment_id, actor, action, outcome, details)
      VALUES ($1, $2, 'fixture', 'deployment_completed', 'succeeded', jsonb_build_object('deploymentId', $3::text, 'promoted', false)),
             ($1, $2, 'fixture', 'deployment_completed', 'succeeded', jsonb_build_object('deploymentId', $4::text, 'promoted', true))`,
    [organizationId, env.environmentId, stagedId, promotedId]);
    await harness.pool.query('DELETE FROM soldeck_migrations WHERE version = 23');
    await migrate(harness.pool);
    const store = await get();
    expect(await store.getDeployment(stagedId)).toMatchObject({ mode: 'automatic', rolloutOutcome: 'staged', active: false });
    expect(await store.getDeployment(promotedId)).toMatchObject({ mode: 'automatic', rolloutOutcome: 'promoted', active: false });
  });

  it('keeps an unresolved Job rollout pending and blocks another deployment to the same Job', async () => {
    const store = await get();
    const env = await fixture(organizationId, 'job-rollout-lock', 'standard');
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '9'.repeat(64);
    const insert = async () => {
      const id = randomUUID();
      await harness.pool.query(`
        INSERT INTO deployments (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha,
          actor, status, image)
        VALUES ($1, $2, $3, $4, $5, '', 'test', 'rolling_out', $6)`,
      [organizationId, env.environmentId, env.jobId, id, { sourceType: 'image_digest', image }, image]);
      return id;
    };
    const enqueue = (deploymentId: string) => harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId }, { retryLimit: 0 });
    const id = await insert();
    const checkpoint = { image, etag: 'job-etag', submitted: true };
    const rollout = vi.spyOn(execution, 'rollout');
    rollout.mockImplementationOnce(async (_execution, _image, _log, hooks) => {
      if (!hooks) throw new Error('Missing Job rollout hooks.');
      expect(hooks.checkpoint).toBeNull();
      await hooks.beforeMutation();
      await hooks.save(checkpoint);
      throw new JobRolloutPending('Operation timed out.');
    });
    try {
      await enqueue(id);
      await expect.poll(async () => (await store.getDeployment(id)).errorMessage, { timeout: 8000 }).toBe('Operation timed out.');
      expect(await store.getDeployment(id)).toMatchObject({ status: 'rolling_out', completedAt: null });
      const overlapId = await insert();
      await enqueue(overlapId);
      expect(await waitFor(overlapId, 'failed')).toMatchObject({ errorMessage: expect.stringContaining('submitted rollout for this Job') });
      expect(rollout).toHaveBeenCalledOnce();
      const readJob = vi.fn(() => Response.json({
        etag: 'updated-etag',
        reconciling: false,
        terminalCondition: { state: 'CONDITION_SUCCEEDED' },
        template: { template: { containers: [{ image }] } },
      }));
      const adapter = new GcpDeploymentExecutionAdapter({
        accessToken: 'runtime-token',
        fetchImpl: async (input, init) => {
          expect(init?.method ?? 'GET').toBe('GET');
          expect(String(input)).toMatch(/\/jobs\/schema$/);
          return readJob();
        },
      });
      rollout.mockImplementationOnce(async (input, targetImage, log, hooks) => {
        if (!hooks) throw new Error('Missing Job rollout hooks.');
        expect(hooks.checkpoint).toEqual(checkpoint);
        return adapter.rollout(input, targetImage, log, hooks);
      });
      const response = await postDeployment(env.environmentId, json({
        action: 'recover_rollout', managedResourceId: env.jobId, deploymentId: id, resolution: 'recheck',
      }), get, git);
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ status: 'rolling_out', rolloutSubmitted: true });
      expect(await waitFor(id, 'succeeded')).toMatchObject({ active: true });
      expect(readJob).toHaveBeenCalledOnce();
    } finally { rollout.mockRestore(); }
  }, 30_000);

  it('abandons a Job rollout whose worker stopped before PATCH and unblocks a new deployment', async () => {
    const env = await fixture(organizationId, 'job-rollout-abandon', 'protected');
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '8'.repeat(64);
    const insert = async (checkpoint: { image: string; etag: string; submitted: boolean } | null) => {
      const id = randomUUID();
      await harness.pool.query(`
        INSERT INTO deployments (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha,
          actor, status, image, job_rollout)
        VALUES ($1, $2, $3, $4, $5, '', 'test', 'rolling_out', $6, $7)`,
      [organizationId, env.environmentId, env.jobId, id, { sourceType: 'image_digest', image }, image, checkpoint]);
      return id;
    };
    const deploymentId = await insert({ image, etag: 'job-etag', submitted: true });
    const store = deployments(harness.pool, harness.boss, { organizationId, actor: 'recovery operator' });
    const recover = (confirmation: string) =>
      store.recoverRollout(env.jobId, deploymentId, 'mark_failed', confirmation, env.environmentId);

    await expect(store.getDeployment(deploymentId)).resolves.toMatchObject({
      status: 'rolling_out', completedAt: null, rolloutSubmitted: true, errorMessage: null,
    });
    await expect(recover('schema')).rejects.toThrow('exact confirmation name');
    const client = await harness.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`deployment/${organizationId}/${env.jobId}`]);
      await expect(recover('job-rollout-abandon')).rejects.toThrow('deployment worker is checking the Job rollout');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await expect(recover('job-rollout-abandon')).resolves.toMatchObject({
      status: 'failed', completedAt: expect.any(String),
    });
    await expect(recover('job-rollout-abandon')).rejects.toThrow('no rollout awaiting recovery');
    await expect(harness.pool.query(`SELECT action, actor FROM audit_log
      WHERE environment_id = $1 AND action = 'deployment_rollout_abandoned'`, [env.environmentId]))
      .resolves.toMatchObject({ rows: [{ action: 'deployment_rollout_abandoned', actor: 'recovery operator' }] });

    const next = await insert(null);
    await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: next }, { retryLimit: 0 });
    expect(await waitFor(next, 'succeeded')).toMatchObject({ active: true });
  }, 30_000);

  it('keeps a submitted rollout reserved when recovery preflight is blocked', async () => {
    const store = await get();
    const id = randomUUID();
    const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '9'.repeat(64);
    await harness.pool.query(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha,
        actor, status, image, rollout_mode, service_rollout)
       VALUES ($1, $2, $3, $4, $5, '', 'test', 'rolling_out', $6, 'candidate', $7)`,
      [organizationId, environmentId, resourceId, id, { sourceType: 'image_digest', image }, image, {
        phase: 'stage', etag: 'before-stage', submitted: true,
        baseline: [{ type: 'revision', revision: 'checkout-prior', percent: 100 }],
      }],
    );
    await harness.pool.query(`UPDATE cloud_targets SET disconnected_at = now()
      WHERE organization_id = $1 AND project_id = 'deployment-production'`, [organizationId]);
    try {
      await store.recoverRollout(resourceId, id, 'recheck', undefined, environmentId);
      await expect.poll(async () => (await store.getDeployment(id)).errorMessage, { timeout: 8_000 })
        .toContain('disconnected');
      expect(await store.getDeployment(id)).toMatchObject({ status: 'rolling_out', completedAt: null, rolloutSubmitted: true });
      await expect(store.recoverRollout(resourceId, id, 'mark_failed', 'incorrect', environmentId))
        .rejects.toThrow('exact confirmation name');
      await expect(store.recoverRollout(resourceId, id, 'mark_failed', 'production', environmentId))
        .resolves.toMatchObject({ status: 'failed' });
    } finally {
      await harness.pool.query(`UPDATE cloud_targets SET disconnected_at = NULL
        WHERE organization_id = $1 AND project_id = 'deployment-production'`, [organizationId]);
    }
  }, 20_000);

  it.each(['structural', 'teardown', 'database'] as const)('blocks trigger, rollback, and worker rollout during %s operations', async kind => {
    const env = await fixture(organizationId, 'locked-' + kind, 'standard');
    const keys = [organizationId, env.environmentId, env.resourceId];
    const store = await get();
    await store.configureGitSource(env.resourceId, { ...source, branch: 'locks' });
    const previous = await seedDeployment(env, 'succeeded', source);
    const queued = await seedDeployment(env, 'rolling_out', source);
    if (kind === 'structural') {
      await harness.pool.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
        VALUES ($1, $2, $3, 'destroy', 'recovery_required')`, keys);
    } else if (kind === 'teardown') {
      await harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
        VALUES ($1, $2, 'auditing')`, keys.slice(0, 2));
    } else {
      const { rows: [database] } = await harness.pool.query<{ id: string }>(`
        INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
        VALUES ($1, $2, 'database', 'shared-instance', '{}', 'healthy') RETURNING id`, keys.slice(0, 2));
      await harness.pool.query(`
        INSERT INTO database_admin_mutations (organization_id, id, database_id, cloud_target_id, project_id, instance_name,
          region, kind, object_name, requested_by, requested_role, status, stage)
        SELECT $1, $3, $4, cloud_target_id, 'deployment-locked-database', 'shared-instance',
          'us-central1', 'rotate_password', 'app_user', 'fixture', 'admin', 'running', 'reserved'
        FROM environments WHERE organization_id = $1 AND id = $2`,
      [organizationId, env.environmentId, randomUUID(), database.id]);
    }

    await expect(store.triggerDeployment(env.resourceId, { commitSha: commit })).rejects.toThrow(DeploymentConflict);
    const blocked = await rollbackDeployment(previous, json({
      expectedTraffic: [pinned('checkout-current')], expectedEtag: 'reviewed',
    }), get, getOperations);
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toMatchObject({ error: expect.stringContaining('active structural change') });
    if (kind === 'structural') {
      const unlocked = await fixture(organizationId, 'unlocked', 'standard');
      await store.configureGitSource(unlocked.resourceId, { ...source, branch: 'locks' });
      const push = webhook(pushCommit, randomUUID(), webhookSecret, 'refs/heads/locks');
      const deployments = await store.handleGitWebhook(push.headers, new Uint8Array(await push.arrayBuffer()), git);
      expect(deployments.map(deployment => deployment.environmentId)).toEqual([unlocked.environmentId]);
      await waitFor(deployments[0].id, 'succeeded');
    }

    await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: queued });
    expect((await waitFor(queued, 'failed')).errorMessage).toContain('Environment is locked');
    expect(execution.calls.some(call => call.execution.deploymentId === queued)).toBe(false);
  });

  it('requires a typed confirmation before a protected deployment rollback preserves tags and pauses promotion', async () => {
    const env = await fixture(organizationId, 'protected-audit', 'protected');
    const previous = await seedDeployment(env, 'succeeded', source);
    const operator = { organizationId, actor: 'deploy@example.test' } as const;
    const admin = { organizationId, actor: 'rollback@example.test' } as const;
    const scopedStore = (actor: ActorContext) => deployments(harness.pool, harness.boss, actor);
    const operatorStore = scopedStore(operator);
    const getScoped = async (actor: ActorContext) => scopedStore(actor);
    await expect(operatorStore.configureGitSource(env.resourceId, source)).rejects.toThrow('exact protected Environment name');
    await scopedStore(admin).configureGitSource(env.resourceId, { ...source, automaticDeploy: true }, env.environmentId, 'protected-audit');
    const directlyQueued = await operatorStore.triggerDeployment(env.resourceId, {}, git);
    expect(directlyQueued.actor).toBe(operator.actor);
    await waitFor(directlyQueued.id, 'succeeded');

    const response = await postDeployment(env.environmentId,
      json({ action: 'deploy', managedResourceId: env.resourceId }), getScoped, git);
    expect(response.status).toBe(202);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const triggered: Deployment = await response.json();
    expect(triggered.actor).toBe('you@example.com');
    await waitFor(triggered.id, 'succeeded');

    const current = await operatorStore.getDeployment(triggered.id);
    const prior = await operatorStore.getDeployment(previous);
    const canary = pinned('checkout-canary', 0, 'canary');
    const expectedTraffic = [pinned(current.revisionName!), canary];
    adapter.seedServiceTraffic('deployment-protected-audit', 'us-central1', 'checkout', {
      etag: 'reviewed-etag', latestReadyRevision: current.revisionName!,
      readyRevisions: [current.revisionName!, prior.revisionName!, canary.revision],
      desiredTraffic: expectedTraffic, effectiveTraffic: expectedTraffic,
    });
    const rolledBack = await rollbackDeployment(previous, json({ expectedTraffic, expectedEtag: 'reviewed-etag', confirmationText: 'protected-audit' }), getScoped, getOperations);
    expect(rolledBack.status).toBe(202);
    expect(rolledBack.headers.get('Cache-Control')).toBe('no-store');
    const pending: OperationRecord = await rolledBack.json();
    expect(pending).toMatchObject({
      operationType: 'service_rollback', resourceId: env.resourceId, status: 'awaiting_confirmation',
      parameters: { revisionName: prior.revisionName, expectedTraffic, expectedEtag: 'reviewed-etag' },
    });
    const adminOperations = await getOperations(admin);
    await expect(adminOperations.confirmOperation(pending.id, 'wrong')).rejects.toThrow('exact Environment name');
    await adminOperations.confirmOperation(pending.id, 'protected-audit');
    await expect.poll(async () => (await adminOperations.getOperation(pending.id)).status, { timeout: 10_000 }).toBe('succeeded');
    expect((await adminOperations.getOperation(pending.id)).result).toMatchObject({
      effectiveTraffic: [pinned(prior.revisionName!), canary], autoPromotePaused: true,
    });
    expect(await adminOperations.getServiceTrafficControl('managed', env.resourceId)).toMatchObject({
      control: { autoPromotePaused: true, previousTraffic: expectedTraffic },
      activeOperations: [],
      recentOperations: [expect.objectContaining({ id: pending.id, status: 'succeeded' })],
    });
    expect(await operatorStore.listDeployments(env.environmentId)).toHaveLength(3);
    await harness.pool.query("UPDATE deployments SET service_rollout = $2 WHERE id = $1", [previous, { baseline: expectedTraffic }]);
    const activeTraffic = [pinned(prior.revisionName!), canary];
    adapter.seedServiceTraffic('deployment-protected-audit', 'us-central1', 'checkout', {
      etag: 'restored', latestReadyRevision: prior.revisionName!,
      readyRevisions: [current.revisionName!, prior.revisionName!, canary.revision],
      desiredTraffic: activeTraffic, effectiveTraffic: activeTraffic,
    });
    // The candidate can be pruned while the persisted split still refers to ready revisions.
    await harness.pool.query("UPDATE deployments SET revision_name = 'checkout-pruned' WHERE id = $1", [previous]);
    const baselineRollback = await rollbackDeployment(previous, json({ expectedTraffic: activeTraffic, expectedEtag: 'restored', expectedBaselineTraffic: expectedTraffic }), getScoped, getOperations);
    expect(baselineRollback.status).toBe(202);
    const baselineOperation = await baselineRollback.json();
    expect(baselineOperation).toMatchObject({
      status: 'awaiting_confirmation',
      parameters: { desiredTraffic: expectedTraffic, expectedTraffic: activeTraffic, expectedEtag: 'restored' },
    });
  }, 20000);

  it('blocks deployments during active day-2 db operations, reconciles orphaned rollbacks, and rejects Job rollback', async () => {
    const env = await fixture(organizationId, 'r1-r2-r3', 'standard');
    const store = await get();
    await store.configureGitSource(env.resourceId, source);
    const previous = await seedDeployment(env, 'succeeded', source);
    const active = await seedDeployment(env, 'succeeded', source);
    await harness.pool.query('UPDATE deployments SET active = true WHERE id = $1', [active]);

    // R1: Active db_* operation blocks triggerDeployment and rollbackDeployment.
    const { rows: [envMeta] } = await harness.pool.query<{ cloud_target_id: string; application_id: string }>(
      'SELECT cloud_target_id, application_id FROM environments WHERE id = $1',
      [env.environmentId],
    );
    const opId = randomUUID();
    const dbResourceId = randomUUID();
    await harness.pool.query(
      `INSERT INTO operations (id, organization_id, operation_type, ownership, resource_id, resource_name,
         cloud_target_id, application_id, environment_id, status, parameters)
       VALUES ($1, $2, 'db_import', 'managed', $3, 'main-db', $4, $5, $6, 'running', '{}'::jsonb)`,
      [opId, organizationId, dbResourceId, envMeta.cloud_target_id, envMeta.application_id, env.environmentId],
    );
    await expect(store.triggerDeployment(env.resourceId, { commitSha: commit }))
      .rejects.toThrow('Environment is locked');
    expect((await rollbackDeployment(previous, json({
      expectedTraffic: [pinned('checkout-current')], expectedEtag: 'reviewed',
    }), get, getOperations)).status).toBe(400);
    await harness.pool.query("UPDATE operations SET status = 'succeeded' WHERE id = $1", [opId]);

    // R2: Simulated orphaned rollback row (process crashed mid-RPC, no session advisory lock held)
    // is reconciled automatically to failed instead of stranding the environment lock.
    const strandedId = randomUUID();
    await harness.pool.query(
      `INSERT INTO deployments (id, organization_id, environment_id, managed_resource_id, source_config,
         commit_sha, actor, status, revision_name, image)
       VALUES ($1, $2, $3, $4, $5, $6, 'crashed-admin@example.test', 'rolling_out', 'api-rev-1', NULL)`,
      [strandedId, organizationId, env.environmentId, env.resourceId, source, commit],
    );
    // The worker's sweep records it; reads show deployments as stored.
    await reconcileOrphanedRollbacksEverywhere(harness.pool);
    const listed = await store.listDeployments(env.environmentId);
    const reconciled = listed.find(d => d.id === strandedId);
    expect(reconciled).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('Verify active Cloud Run traffic in GCP'),
      completedAt: expect.any(String),
    });
    // Clearing active prevents a stale "Active" badge while GCP traffic is unverified.
    expect(listed.some(d => d.managedResourceId === env.resourceId && d.active)).toBe(false);
    const { rows: [orphanAudit] } = await harness.pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log
       WHERE environment_id = $1 AND action = 'deployment_failed' AND details->>'deploymentId' = $2`,
      [env.environmentId, strandedId],
    );
    expect(orphanAudit?.details).toMatchObject({
      reconciledOrphanedRollback: true,
      activeRevisionCleared: true,
    });
    // Subsequent deployment is unblocked cleanly and restores active = true on completion.
    const unblocked = await store.triggerDeployment(env.resourceId, { commitSha: commit });
    expect(unblocked.status).toBe('queued');
    const restored = await waitFor(unblocked.id, 'succeeded');
    expect(restored.active).toBe(true);

    // Migration 18 backfills pre-upgrade migrating rows even when v17 was already applied.
    const legacyMigratingId = randomUUID();
    await harness.pool.query(
      `INSERT INTO deployments (id, organization_id, environment_id, managed_resource_id, source_config,
         commit_sha, actor, status, image, migration_submitted_at, migration_operation_name)
       VALUES ($1, $2, $3, $4, $5, $6, 'pre-v18-worker', 'migrating', 'built:img', NULL, NULL)`,
      [legacyMigratingId, organizationId, env.environmentId, env.resourceId, { ...source, preDeployMigrationJobId: env.jobId }, commit],
    );
    await harness.pool.query('DELETE FROM soldeck_migrations WHERE version = 18');
    await migrate(harness.pool);
    await migrate(harness.pool);
    const { rows: [v18] } = await harness.pool.query('SELECT version FROM soldeck_migrations WHERE version = 18');
    expect(v18).toEqual({ version: 18 });
    const { rows: [backfilled] } = await harness.pool.query<{ migration_submitted_at: Date | null }>(
      'SELECT migration_submitted_at FROM deployments WHERE id = $1',
      [legacyMigratingId],
    );
    expect(backfilled?.migration_submitted_at).toBeInstanceOf(Date);
    await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: legacyMigratingId });
    await expect.poll(async () => (await store.getDeployment(legacyMigratingId)).errorMessage, { timeout: 8000 })
      .toContain('migration submission outcome is unknown');
    expect(await store.getDeployment(legacyMigratingId)).toMatchObject({ status: 'migrating', migrationSubmitted: true });
    expect(execution.calls.filter(call => call.execution.deploymentId === legacyMigratingId)).toEqual([]);

    // R3: Cloud Run Job rollback is rejected at the service boundary.
    const jobId = randomUUID();
    await harness.pool.query(
      `INSERT INTO managed_resources (id, organization_id, environment_id, resource_type, name, compute_driver, spec, applied_spec, status)
       VALUES ($1, $2, $3, 'job', 'nightly-job', 'cloud_run', '{"name":"nightly-job"}'::jsonb, '{"name":"nightly-job"}'::jsonb, 'healthy')`,
      [jobId, organizationId, env.environmentId],
    );
    const jobDepId = randomUUID();
    await harness.pool.query(
      `INSERT INTO deployments (id, organization_id, environment_id, managed_resource_id, source_config,
         commit_sha, actor, status, revision_name)
       VALUES ($1, $2, $3, $4, $5, $6, 'alice', 'succeeded', 'nightly-job-1')`,
      [jobDepId, organizationId, env.environmentId, jobId, source, commit],
    );
    const jobRollback = await rollbackDeployment(jobDepId, json({
      expectedTraffic: [], expectedEtag: 'reviewed',
    }), get, getOperations);
    expect(jobRollback.status).toBe(409);
    expect(await jobRollback.json()).toMatchObject({ error: expect.stringContaining('only supported for Cloud Run Services') });
  }, 20000);

  it('routes App pushes to the linked installation owner and exact repository ID', async () => {
    const first = await fixture(organizationId, 'app-first', 'standard');
    const second = await fixture(organizationId, 'app-second', 'standard');
    const outsider = await fixture(otherOrg, 'app-outsider', 'standard');
    const legacy = await fixture(organizationId, 'app-legacy', 'standard');
    await harness.pool.query(`INSERT INTO github_app_installations (id, organization_id, account_id, account_login, connected_by, github_installer)
      VALUES ('101', $1, '1001', 'first', 'operator', 'installer'), ('102', $2, '1002', 'second', 'operator', 'installer')`,
    [organizationId, otherOrg]);
    await connect(organizationId, '101');
    await connect(otherOrg, '102');
    const setup = async () => {};
    await withConnection(organizationId).configureGitSource(first.resourceId, { ...source, automaticDeploy: false, webhookMode: 'candidate', pushDetection: 'webhook',
      githubInstallationId: '101', githubRepositoryId: '201' }, first.environmentId, undefined, setup);
    await withConnection(organizationId).configureGitSource(second.resourceId, { ...source, githubInstallationId: '101', githubRepositoryId: '202' },
      second.environmentId, undefined, setup);
    await withConnection(otherOrg).configureGitSource(outsider.resourceId, { ...source, githubInstallationId: '102', githubRepositoryId: '201' },
      outsider.environmentId, undefined, setup);
    await (await get()).configureGitSource(legacy.resourceId, source, legacy.environmentId);

    const appGit = new GitHubProviderAdapter(webhookSecret, undefined, undefined, 'app');
    const resolve = vi.spyOn(appGit, 'resolveCommit').mockResolvedValue(pushCommit);
    const send = async (installationId: number, repositoryId: number) => {
      const body = Buffer.from(JSON.stringify({ repository: { id: repositoryId, full_name: source.repo },
        installation: { id: installationId }, ref: `refs/heads/${source.branch}`, after: pushCommit }));
      const headers = new Headers({ 'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex') });
      return dispatchGitHubAppWebhook(harness.pool, harness.boss, headers, body, appGit);
    };
    expect(await send(103, 201)).toEqual([]);
    expect(await send(101, 999)).toEqual([]);
    const firstPush = await send(101, 201);
    const secondPush = await send(101, 202);
    const outsiderPush = await send(102, 201);
    expect(firstPush).toEqual([expect.objectContaining({ organizationId, managedResourceId: first.resourceId, mode: 'candidate' })]);
    expect(secondPush).toEqual([expect.objectContaining({ organizationId, managedResourceId: second.resourceId })]);
    expect(outsiderPush).toEqual([expect.objectContaining({ organizationId: otherOrg, managedResourceId: outsider.resourceId })]);
    expect(await send(101, 201)).toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(3);
    const { rows } = await harness.pool.query('SELECT id FROM deployments WHERE managed_resource_id = $1', [legacy.resourceId]);
    expect(rows).toEqual([]);
    await expect.poll(async () => {
      const { rows } = await harness.pool.query('SELECT status FROM deployments WHERE id = ANY($1::uuid[])',
        [[...firstPush, ...secondPush, ...outsiderPush].map(item => item.id)]);
      return rows.map(row => row.status);
    }, { timeout: 10_000 }).toEqual(['succeeded', 'succeeded', 'succeeded']);
  }, 12_000);

  it('checks current App access before a new migration and continues polling a recorded migration', async () => {
    const env = await fixture(organizationId, 'revoked-app', 'standard');
    await harness.pool.query(`INSERT INTO github_app_installations (id, organization_id, account_id, account_login, connected_by, github_installer)
      VALUES ('303', $1, '3003', 'owner', 'operator', 'installer')`, [organizationId]);
    await connect(organizationId, '303');
    const config = { ...source, githubInstallationId: '303', githubRepositoryId: '404', preDeployMigrationJobId: env.jobId };
    // The account that connected GitHub saves the source and names the commit; everything after it runs for no account.
    const store = await get();
    await withConnection(organizationId).configureGitSource(env.resourceId, config, env.environmentId, undefined, async () => {});
    buildGate = new Promise<void>(resolve => { releaseBuild = resolve; });
    const queued = await withConnection(organizationId).triggerDeployment(env.resourceId, { commitSha: commit }, undefined, env.environmentId);
    try {
      await expect.poll(async () => (await store.getDeployment(queued.id)).buildLogs, { timeout: 8000 }).toContain(`Built ${commit}`);
      execution.revokedGitEnvironments.add(env.environmentId);
    } finally {
      releaseBuild?.();
      releaseBuild = undefined;
      buildGate = undefined;
    }
    const denied = await waitFor(queued.id, 'failed');
    expect(denied).toMatchObject({ errorMessage: 'GitHub repository access was revoked.', migrationSubmitted: false });
    expect(execution.calls.filter(call => call.execution.deploymentId === queued.id).map(call => call.phase)).toEqual(['build']);

    const submitted = await seedDeployment(env, 'migrating', config, storedOperation);
    blockedMigrationPolls.add(submitted);
    try {
      await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: submitted }, { retryLimit: 0 });
      await expect.poll(async () => (await store.getDeployment(submitted)).errorMessage, { timeout: 8000 })
        .toBe('Temporary Cloud Run read failure.');
      expect(await store.getDeployment(submitted)).toMatchObject({ status: 'migrating', migrationSubmitted: true });
    } finally {
      blockedMigrationPolls.delete(submitted);
    }
    await harness.boss.send(DEPLOYMENT_QUEUE, { organizationId, deploymentId: submitted });
    expect(await waitFor(submitted, 'failed')).toMatchObject({
      errorMessage: 'GitHub repository access was revoked.', migrationSubmitted: true,
    });
    expect(execution.pollMigration.mock.calls.filter(([input]) => input.deploymentId === submitted)
      .map(([, operation]) => operation)).toEqual([storedOperation, storedOperation]);
    expect(execution.calls.filter(call => call.execution.deploymentId === submitted)).toEqual([]);
  }, 20_000);
});


