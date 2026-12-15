import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { postGitHubDeploy } from '../apps/web/src/github-deploy-api';
import type { ActorContext } from '../packages/core/src/actor';
import { DeploymentConflict, DeploymentNotFound, type DeploymentSourceConfig } from '../packages/core/src/deployments';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import { GitHubAppClient, GitHubAppError } from '../packages/core/src/github-app';
import { InvalidConfirmationError } from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications, DEFAULT_ORGANIZATION_ID, deployments, githubAppInstallations, managedResources,
  pollGitHubBranches, runDeploymentWorker, runStructuralWorker,
} from '../packages/db/src/index';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { FIRST_GITHUB_DEPLOY_SETUP_NOTE } from '../packages/db/src/managed-resources';
import { WAIT_TIME_MS } from './wait-time';

it('detects a root Dockerfile at the resolved commit and falls back only on a missing file', async () => {
  const commitSha = '5'.repeat(40);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' } });
  let dockerfile = new Response(JSON.stringify({ type: 'file' }));
  const fetchGitHub = vi.fn<typeof fetch>(async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/access_tokens')) return Response.json({ token: 'scoped-token' });
    if (path.endsWith('/octocat/example')) return Response.json({ id: 52, full_name: 'octocat/example' });
    if (path.endsWith('/branches/release%2Fmain')) return Response.json({ name: 'release/main', commit: { sha: commitSha } });
    return dockerfile;
  });
  const app = new GitHubAppClient('example', privateKey, fetchGitHub);
  const resolve = () => app.deploymentBranch('419', '52', 'octocat/example', 'release/main', 'auto');
  await expect(resolve()).resolves.toEqual({ commitSha, buildStrategy: 'dockerfile' });
  expect(fetchGitHub.mock.lastCall?.[0]).toBe(`https://api.github.com/repos/octocat/example/contents/Dockerfile?ref=${commitSha}`);
  dockerfile = new Response(null, { status: 404 });
  await expect(resolve()).resolves.toEqual({ commitSha, buildStrategy: 'buildpacks' });
  dockerfile = new Response(null, { status: 403 });
  await expect(resolve()).rejects.toMatchObject({ status: 403 });
});

describe('Deploy from GitHub', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const organizationId = DEFAULT_ORGANIZATION_ID;
  const admin: ActorContext = { organizationId, actor: 'admin@example.com', googleEmail: 'admin@example.com' };
  const operator: ActorContext = { organizationId, actor: 'operator@example.com', googleEmail: 'operator@example.com' };
  const commitSha = 'a'.repeat(40);
  const resolveBranch = vi.fn(async () => ({ commitSha, buildStrategy: 'buildpacks' as const }));

  const tofu = new FakeOpenTofuExecutionAdapter();
  const cloud = new FakeDeploymentExecutionAdapter();
  const prepare = vi.fn(async (_target: { projectId: string }) => {});

  beforeAll(async () => {
    harness = await createHarness();
    // Two Google accounts use the installation: each connected it itself (a connection belongs to one account).
    for (const account of [admin, operator]) {
      await githubAppInstallations(harness.pool, account).bind({ id: '419', accountId: '509', accountLogin: 'octocat', installer: 'octocat' });
    }
    await runStructuralWorker(harness.pool, harness.boss, tofu, prepare);
    await runDeploymentWorker(harness.pool, harness.boss, cloud);
  });

  afterAll(async () => { await harness?.close(); });

  async function fixture(name: string, protectionTier: 'standard' | 'protected') {
    const target = await harness.targets.register({ projectId: 'github-deploy-' + name, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, admin);
    const app = await workspace.createApplication({ name });
    return workspace.createEnvironment(app.id, { reviewChanges: false, name, protectionTier, cloudTargetId: target.id }, new Set(['review_changes_off']));
  }

  function input(name: string) {
    return { name, requestId: randomUUID(), repository: 'Octocat/Example', branch: 'release/main', repositoryId: '52',
      installationId: '419', automaticDeploy: false, buildStrategy: 'auto' };
  }

  function store(actor: ActorContext) {
    return managedResources(harness.pool, harness.boss, actor);
  }

  it('maps who can reach the service onto the spec: authenticated by default, internal, and Public under its guard rails', async () => {
    const env = await fixture('exposure', 'standard');
    const internalEnv = await fixture('exp-int', 'standard');
    const publicEnv = await fixture('exp-pub', 'standard');
    const replayEnv = await fixture('exposure-replay', 'standard');
    const spec = async (environmentId: string, resourceId: string) =>
      (await store(operator).listForEnvironment(environmentId)).find(resource => resource.id === resourceId)?.spec;
    const byDefault = await store(operator).createServiceFromGitHub(env.id, input('exp-default'), resolveBranch);
    expect(await spec(env.id, byDefault.resourceId)).toMatchObject({ ingress: 'public' });
    expect(await spec(env.id, byDefault.resourceId)).not.toHaveProperty('allowUnauthenticated');
    const internal = await store(operator).createServiceFromGitHub(internalEnv.id, { ...input('exp-internal'), exposure: 'internal' }, resolveBranch);
    expect(await spec(internalEnv.id, internal.resourceId)).toMatchObject({ ingress: 'private' });

    // Public: any signed-in account may, with the explicit confirmation.
    const publicBody = { ...input('exp-public'), exposure: 'public' };
    await expect(store(admin).createServiceFromGitHub(publicEnv.id, publicBody, resolveBranch))
      .rejects.toThrow(/Confirm that anyone on the internet can open this service/);
    await expect(store(admin).createServiceFromGitHub(publicEnv.id, { ...publicBody, confirmPublicAccess: 'yes' }, resolveBranch))
      .rejects.toBeInstanceOf(InvalidConfirmationError);
    const response = await postGitHubDeploy(publicEnv.id, new Request('http://localhost', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(publicBody),
    }), async () => store(admin), resolveBranch);
    expect(response.status).toBe(400);
    const created = await store(admin).createServiceFromGitHub(publicEnv.id, { ...publicBody, confirmPublicAccess: true }, resolveBranch);
    expect(await spec(publicEnv.id, created.resourceId)).toMatchObject({ ingress: 'public', allowUnauthenticated: true });
    // The same request replays; the same request ID with a different exposure is a different request.
    await expect(store(admin).createServiceFromGitHub(publicEnv.id, { ...publicBody, confirmPublicAccess: true }, resolveBranch))
      .resolves.toEqual(created);
    await expect(store(admin).createServiceFromGitHub(publicEnv.id, { ...publicBody, exposure: 'authenticated' }, resolveBranch))
      .rejects.toBeInstanceOf(DeploymentConflict);

    await expect(store(operator).createServiceFromGitHub(env.id, { ...input('exp-bad'), exposure: 'everyone' }, resolveBranch))
      .rejects.toThrow(/Choose who can reach the service/);
    // A replay with a different exposure is a different request.
    const body = { ...input('exp-replay'), exposure: 'internal' };
    await store(operator).createServiceFromGitHub(replayEnv.id, body, resolveBranch);
    await expect(store(operator).createServiceFromGitHub(replayEnv.id, { ...body, exposure: 'authenticated' }, resolveBranch))
      .rejects.toBeInstanceOf(DeploymentConflict);
  });

  it('creates the service with plain environment variables, by the same rules as Edit configuration', async () => {
    const env = await fixture('first-env', 'standard');
    const body = { ...input('with-env'), env: [{ name: 'NODE_ENV', value: 'production' }] };
    const created = await store(operator).createServiceFromGitHub(env.id, body, resolveBranch);
    const resource = (await store(operator).listForEnvironment(env.id)).find(item => item.id === created.resourceId);
    expect(resource?.spec).toMatchObject({ env: [{ name: 'NODE_ENV', value: 'production' }] });
    // The value is configuration, not activity: the log keeps the name only.
    const { rows } = await harness.pool.query(`SELECT details FROM audit_log WHERE action = 'structural_plan_requested'
      AND environment_id = $1`, [env.id]);
    expect(rows[0].details.spec.env).toEqual(['NODE_ENV']);
    expect(JSON.stringify(rows)).not.toContain('production');
    // The same request replays; the same request ID with other variables is a different request.
    await expect(store(operator).createServiceFromGitHub(env.id, body, resolveBranch)).resolves.toEqual(created);
    await expect(store(operator).createServiceFromGitHub(env.id, { ...body, env: [{ name: 'NODE_ENV', value: 'staging' }] }, resolveBranch))
      .rejects.toBeInstanceOf(DeploymentConflict);
    // A reserved name is refused before anything is created.
    await expect(store(operator).createServiceFromGitHub(env.id, { ...input('bad-env'), env: [{ name: 'PORT', value: '1' }] }, resolveBranch))
      .rejects.toThrow('PORT is set by Cloud Run or Soldeck. Choose another name.');
    // A name a Secret bound to this service is injected under is refused, with the answer Edit configuration gives.
    const bound = await fixture('first-env-bound', 'standard');
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'secret', 'db-password', $3, $3, 'healthy')`,
    [organizationId, bound.id, { name: 'db-password', hasValue: true, version: '1', boundWorkloads: ['bound-env'] }]);
    await expect(store(operator).createServiceFromGitHub(bound.id, { ...input('bound-env'), env: [{ name: 'DB_PASSWORD', value: 'x' }] }, resolveBranch))
      .rejects.toThrow('DB_PASSWORD is already set from the bound Secret db-password. Rename the variable or unbind the Secret.');
  });

  it('keeps every Protected environment rule for a Public service and adds its own confirmation', async () => {
    const env = await fixture('exp-prot', 'protected');
    const body = { ...input('exp-protected'), exposure: 'public', confirmPublicAccess: true };
    await expect(store(admin).createServiceFromGitHub(env.id, body, resolveBranch)).rejects.toBeInstanceOf(InvalidConfirmationError);
    await expect(store(admin).createServiceFromGitHub(env.id, { ...body, confirmationText: env.name, confirmPublicAccess: undefined }, resolveBranch))
      .rejects.toThrow(/Confirm that anyone on the internet/);
    const created = await store(admin).createServiceFromGitHub(env.id, { ...body, confirmationText: env.name }, resolveBranch);
    const [change] = await store(admin).listChangesForEnvironment(env.id);
    expect(change).toMatchObject({ resourceId: created.resourceId });
    // The plan still waits for the typed confirmation of a Protected environment, which any signed-in account may give.
    await expect.poll(async () => (await store(admin).getChange(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    // The preview says what applying it also sets up for builds from GitHub, before anything is set up.
    expect((await store(admin).getChange(change.id)).planOutput).toContain(FIRST_GITHUB_DEPLOY_SETUP_NOTE);
    await expect(store(operator).confirmChange(change.id, await approvalOf(store(operator), change.id, 'wrong'))).rejects.toBeInstanceOf(InvalidConfirmationError);
    await store(operator).confirmChange(change.id, await approvalOf(store(operator), change.id, env.name));
  });

  it('returns one Service for concurrent identical requests and deploys the selected commit without a push', async () => {
    const env = await fixture('review', 'standard');
    const body = input('checkout');
    const request = () => new Request('http://localhost', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const get = async () => store(operator);
    const results = await Promise.all([postGitHubDeploy(env.id, request(), get, resolveBranch), postGitHubDeploy(env.id, request(), get, resolveBranch)]);
    expect(results.map(result => result.status)).toEqual([202, 202]);
    const [first, second] = await Promise.all(results.map(result => result.json()));
    expect(second).toEqual(first);
    expect(resolveBranch).toHaveBeenCalledWith('419', '52', 'octocat/example', 'release/main', 'auto');

    const deploy = deployments(harness.pool, harness.boss, operator);
    await expect.poll(async () => (await deploy.listDeployments(env.id, first.resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await expect(deploy.listDeployments(env.id, first.resourceId)).resolves.toMatchObject([{ commitSha, actor: 'operator@example.com', active: true,
      startedBy: { kind: 'operator', name: 'operator@example.com' } }]);
    await expect(deploy.listSources(env.id, first.resourceId)).resolves.toMatchObject([{ config: { repo: 'octocat/example',
      branch: 'release/main', githubRepositoryId: '52', githubInstallationId: '419', automaticDeploy: false, buildStrategy: 'buildpacks' } }]);
    await expect(store(operator).listForEnvironment(env.id)).resolves.toMatchObject([{ name: 'checkout', spec: { minInstances: 0 } }]);
    const unavailable = vi.fn(async (): Promise<never> => { throw new Error('GitHub unavailable'); });
    await expect(store(operator).createServiceFromGitHub(env.id, body, unavailable)).resolves.toEqual(first);
    expect(unavailable).not.toHaveBeenCalled();
    await expect(store(operator).createServiceFromGitHub(env.id, { ...body, branch: 'different' }, resolveBranch)).rejects.toBeInstanceOf(DeploymentConflict);
    await expect(store(operator).createServiceFromGitHub(env.id, input('checkout'), resolveBranch)).rejects.toBeInstanceOf(DeploymentConflict);
  });

  it('uses the pinned import as its polling baseline and queues each observed transition once', async () => {
    const env = await fixture('poll-import', 'standard');
    const deploy = deployments(harness.pool, harness.boss, operator);
    const body = { ...input('poll-import'), automaticDeploy: true };
    const { resourceId } = await store(operator).createServiceFromGitHub(env.id, body, resolveBranch);
    await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await expect(deploy.listSources(env.id, resourceId)).resolves.toMatchObject([{
      config: { pushDetection: 'poll' }, lastBranchPoll: null,
    }]);
    await expect(store(operator).createServiceFromGitHub(env.id, body, resolveBranch)).resolves.toEqual({ resourceId });
    const newer = 'e'.repeat(40);
    const git = {
      resolveCommit: vi.fn(async () => commitSha),
      verifyPush: async () => ({ repo: 'octocat/example', branch: body.branch, commitSha: newer, actor: 'user',
        githubInstallationId: '419', githubRepositoryId: '52' }),
    };
    const poll = () => pollGitHubBranches(harness.pool, harness.boss, git, new AbortController().signal);
    const due = () => harness.pool.query("UPDATE deployment_sources SET branch_poll_after = now() WHERE managed_resource_id = $1", [resourceId]);
    await expect(deploy.handleGitWebhook(new Headers(), new Uint8Array(), git)).resolves.toEqual([]);
    await expect(poll()).resolves.toMatchObject({ queued: [] });
    expect(git.resolveCommit).not.toHaveBeenCalled();

    await due();
    await expect(poll()).resolves.toMatchObject({ queued: [] });
    await expect(deploy.listSources(env.id, resourceId)).resolves.toMatchObject([{
      lastBranchPoll: { checkedAt: expect.any(String), commitSha, attemptedAt: expect.any(String),
        status: 'succeeded', errorCode: null, errorMessage: null, retryAt: expect.any(String) },
    }]);

    const [success] = await deploy.listSources(env.id, resourceId);
    await due();
    git.resolveCommit.mockRejectedValueOnce(new GitHubAppError('private repository details', 403));
    await expect(poll()).resolves.toMatchObject({ queued: [] });
    const [failure] = await deploy.listSources(env.id, resourceId);
    expect(failure.lastBranchPoll).toMatchObject({
      checkedAt: success.lastBranchPoll?.checkedAt, commitSha, status: 'failed',
      errorCode: 'access_denied', errorMessage: 'GitHub denied access to the branch.', retryAt: expect.any(String),
    });

    await due();
    git.resolveCommit.mockResolvedValue(newer);
    const results = await Promise.all([poll(), poll()]);
    expect(results.flatMap(result => result.queued)).toMatchObject([{
      commitSha: newer, actor: 'github-branch-poller', mode: 'automatic',
      startedBy: { kind: 'scheduled_sync', name: 'github-branch-poller', repository: 'octocat/example', branch: body.branch },
    }]);
    await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await due();
    await expect(poll()).resolves.toMatchObject({ queued: [] });

    await due();
    git.resolveCommit.mockResolvedValue(commitSha);
    await expect(poll()).resolves.toMatchObject({ queued: [{ commitSha, actor: 'github-branch-poller' }] });
    await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId)).length, { timeout: WAIT_TIME_MS }).toBe(3);
    const [source] = await deploy.listSources(env.id, resourceId);
    await deploy.configureGitSource(resourceId, { ...source.config, pushDetection: 'webhook' }, env.id, undefined, async () => commitSha);
    const delayedPush = { ...git, verifyPush: async () => ({ ...await git.verifyPush(), commitSha }) };
    await expect(deploy.handleGitWebhook(new Headers(), new Uint8Array([1]), delayedPush)).resolves.toEqual([]);
  });

  it('backs off a rate-limited installation while polling another installation', async () => {
    const env = await fixture('poll-rate-limit', 'standard');
    const deploy = deployments(harness.pool, harness.boss, operator);
    await githubAppInstallations(harness.pool, operator).bind({ id: '427', accountId: '510', accountLogin: 'other', installer: 'other' });
    const create = (name: string, installationId: string) => store(operator).createServiceFromGitHub(env.id, {
      ...input(name), installationId, automaticDeploy: true, pushDetection: 'poll',
    }, resolveBranch);
    const first = await create('poll-limited', '419');
    await expect.poll(async () => (await deploy.listDeployments(env.id, first.resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const second = await create('poll-other', '427');
    await expect.poll(async () => (await deploy.listDeployments(env.id, second.resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const due = (resourceId: string, ageSeconds: number) => harness.pool.query(`UPDATE deployment_sources
      SET branch_poll_after = now() - $2::integer * interval '1 second' WHERE managed_resource_id = $1`, [resourceId, ageSeconds]);
    const sibling = await create('poll-shared-installation', '419');
    await expect.poll(async () => (await deploy.listDeployments(env.id, sibling.resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const legacy = { checkedAt: '2026-01-01T00:00:00.000Z', commitSha };
    await harness.pool.query('UPDATE deployment_sources SET last_branch_poll = $2 WHERE managed_resource_id = $1',
      [sibling.resourceId, legacy]);
    await due(first.resourceId, 1);
    await due(second.resourceId, 0);
    const newer = 'e'.repeat(40);
    const resolveCommit = vi.fn(async (_repo: string, _branch: string, source?: DeploymentSourceConfig) => {
      if (source?.githubInstallationId === '419') throw new GitHubAppError('Rate limited', 429, 429, 600_000);
      return newer;
    });
    const git = { resolveCommit, verifyPush: async () => null };
    const poll = () => pollGitHubBranches(harness.pool, harness.boss, git, new AbortController().signal);
    await expect(poll()).resolves.toMatchObject({ queued: [{ managedResourceId: second.resourceId, commitSha: newer }] });
    expect(resolveCommit).toHaveBeenCalledTimes(2);
    const [limited] = await deploy.listSources(env.id, first.resourceId);
    expect(limited.lastBranchPoll).toMatchObject({
      status: 'rate_limited', errorCode: 'rate_limited', errorMessage: 'GitHub rate limited the branch poll.',
      retryAt: expect.any(String),
    });
    await expect(deploy.listSources(env.id, sibling.resourceId)).resolves.toMatchObject([{
      lastBranchPoll: { ...legacy, attemptedAt: legacy.checkedAt, status: 'succeeded', errorCode: null, errorMessage: null,
        retryAt: limited.lastBranchPoll?.retryAt },
    }]);
    await due(first.resourceId, 0);
    await expect(poll()).resolves.toMatchObject({ queued: [] });
    expect(resolveCommit).toHaveBeenCalledTimes(2);
    await harness.pool.query("UPDATE github_app_installations SET branch_poll_after = NULL WHERE id = '419'");
    // Restore its normal schedule for later tests that share the fixture database.
    await harness.pool.query("UPDATE deployment_sources SET branch_poll_after = now() + interval '5 minutes' WHERE managed_resource_id = $1",
      [first.resourceId]);
  });

  it('drops a pending poll if its source switches back to webhook while GitHub is responding', async () => {
    const env = await fixture('poll-reconfigure', 'standard');
    const deploy = deployments(harness.pool, harness.boss, operator);
    const { resourceId } = await store(operator).createServiceFromGitHub(env.id, input('poll-switch'), resolveBranch);
    await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const [source] = await deploy.listSources(env.id, resourceId);
    const configure = (pushDetection: 'poll' | 'webhook') => deploy.configureGitSource(resourceId, {
      ...source.config, automaticDeploy: false, webhookMode: 'candidate', pushDetection,
    }, env.id, undefined, async () => commitSha);
    await configure('poll');
    await harness.pool.query("UPDATE deployment_sources SET branch_poll_after = now() WHERE managed_resource_id = $1", [resourceId]);
    let release!: (sha: string) => void;
    const git = { resolveCommit: vi.fn(() => new Promise<string>(resolve => { release = resolve; })), verifyPush: async () => null };
    const polling = pollGitHubBranches(harness.pool, harness.boss, git, new AbortController().signal);
    try {
      await expect.poll(() => git.resolveCommit.mock.calls.length, { timeout: WAIT_TIME_MS }).toBe(1);
      await expect(deploy.listSources(env.id, resourceId)).resolves.toMatchObject([{
        lastBranchPoll: { status: 'running', attemptedAt: expect.any(String), errorCode: null, errorMessage: null },
      }]);
      await configure('webhook');
    } finally {
      release?.('f'.repeat(40));
    }
    await expect(polling).resolves.toMatchObject({ queued: [] });
    await expect(deploy.listDeployments(env.id, resourceId)).resolves.toHaveLength(1);
    await expect(deploy.listSources(env.id, resourceId)).resolves.toMatchObject([{
      config: { pushDetection: 'webhook' }, lastBranchPoll: null,
    }]);
  });

  it('keeps the first commit through a failed plan and stages it when a newer push arrives during build', async () => {
    const env = await fixture('replan', 'standard');
    const resources = store(operator);
    const deploy = deployments(harness.pool, harness.boss, operator);
    vi.spyOn(tofu, 'planEnvironment').mockRejectedValueOnce(new Error('Temporary plan failure'));
    const { resourceId } = await resources.createServiceFromGitHub(env.id,
      { ...input('retryable'), branch: 'replan' }, resolveBranch);
    await expect.poll(async () => (await resources.listChangesForEnvironment(env.id))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('failed');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const build = cloud.build.bind(cloud);
    vi.spyOn(cloud, 'build').mockImplementationOnce(async (execution, log) => {
      await gate;
      return build(execution, log);
    });
    const newer = 'b'.repeat(40);
    try {
      const [resource] = await resources.listForEnvironment(env.id);
      await resources.upsertService(env.id, resource.spec);
      await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('building');
      const [source] = await deploy.listSources(env.id, resourceId);
      await deploy.configureGitSource(resourceId, { ...source.config, automaticDeploy: true, pushDetection: 'webhook' }, env.id, undefined, async () => {});
      const queued = await deploy.handleGitWebhook(new Headers({ 'x-github-delivery': randomUUID() }), new Uint8Array(), {
        verifyPush: async () => ({ repo: 'octocat/example', branch: 'replan', commitSha: newer, actor: 'user',
          githubInstallationId: '419', githubRepositoryId: '52' }), resolveCommit: async () => newer,
      }, { durable: true });
      expect(queued).toHaveLength(1);
    } finally {
      release();
    }
    await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId))[0]?.active, { timeout: WAIT_TIME_MS }).toBe(true);
    expect(await deploy.listDeployments(env.id, resourceId)).toMatchObject([
      { commitSha: newer, active: true }, { commitSha, active: false, rolloutReason: 'git_push_superseded' },
    ]);
  });

  it('stops before provisioning if a build dependency cannot be prepared', async () => {
    const env = await fixture('no-storage', 'standard');
    prepare.mockRejectedValueOnce(new Error('Missing permission to create image storage'));
    const applies = tofu.applies.length;
    const { resourceId } = await store(operator).createServiceFromGitHub(env.id, input('web'), resolveBranch);
    await expect.poll(async () => (await store(operator).listChangesForEnvironment(env.id))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('failed');
    expect(tofu.applies).toHaveLength(applies);
    expect((await store(operator).listChangesForEnvironment(env.id))[0].errorMessage).toContain('permission');
    expect(await deployments(harness.pool, harness.boss, operator).listDeployments(env.id, resourceId)).toHaveLength(0);
  });

  it('requires an in-organization installation and separately approves the protected plan', async () => {
    const env = await fixture('production', 'protected');
    const body = input('payments');
    const approved = { ...body, confirmationText: env.name };
    await expect(store(admin).createServiceFromGitHub(env.id, body, resolveBranch)).rejects.toBeInstanceOf(InvalidConfirmationError);
    const unbound = vi.fn(async () => ({ commitSha, buildStrategy: 'buildpacks' as const }));
    await expect(store(admin).createServiceFromGitHub(env.id, { ...approved, installationId: '420' }, unbound)).rejects.toBeInstanceOf(DeploymentNotFound);
    expect(unbound).not.toHaveBeenCalled();

    const { resourceId } = await store(admin).createServiceFromGitHub(env.id, approved, resolveBranch);
    const deploy = deployments(harness.pool, harness.boss, admin);
    const changes = () => store(admin).listChangesForEnvironment(env.id);
    await expect.poll(async () => (await changes())[0]?.status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    await expect(deploy.listDeployments(env.id, resourceId)).resolves.toEqual([]);
    expect(prepare.mock.calls.some(([target]) => target.projectId === 'github-deploy-production')).toBe(false);
    const [change] = await changes();
    await store(admin).confirmChange(change.id, await approvalOf(store(admin), change.id, env.name));
    await expect.poll(async () => (await deploy.listDeployments(env.id, resourceId))[0]?.status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // First deploy of a brand-new Service in a Protected environment: the revision Soldeck provisioned keeps
    // its traffic and the new revision is staged at 0% for the user to promote.
    await expect(deploy.listDeployments(env.id, resourceId)).resolves.toMatchObject([
      { mode: 'candidate', active: false, rolloutOutcome: 'staged', rolloutReason: 'protected_environment' },
    ]);
    await expect(deploy.listSources(env.id, resourceId)).resolves.toMatchObject([{ authorized: true, config: { automaticDeploy: false } }]);
  });
});
