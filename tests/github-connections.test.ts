/**
 * A GitHub connection belongs to the Google account that made it
 * (docs/adr/0007-github-connections-belong-to-a-google-account.md).
 *
 * Database level: two Google accounts on one install, an installation connected before Soldeck
 * signed in with Google, the upgrade's backfill, and projects hidden from the signed-in account.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { acceptPubSubWebhook } from '../apps/worker/src/github-webhook-subscription';
import { NotVisibleToAccountError, type ActorContext } from '../packages/core/src/actor';
import {
  DeploymentNotFound, GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE, GITHUB_CONNECTION_REQUIRED_MESSAGE,
  GitHubConnectionRequired,
  GitHubProviderAdapter, type DeploymentSourceConfig,
} from '../packages/core/src/deployments';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import { applications } from '../packages/db/src/applications';
import { deployments, dispatchGitHubAppWebhook, pollGitHubBranches, runDeploymentWorker } from '../packages/db/src/deployments';
import { githubAppInstallations, githubConnectionAccount } from '../packages/db/src/github-app-installations';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedResources } from '../packages/db/src/managed-resources';
import { githubConnectionsMigrationSql } from '../packages/db/src/migrations/056-github-connections';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const organizationId = DEFAULT_ORGANIZATION_ID;
const accountA: ActorContext = { organizationId, actor: 'account-a@example.com', googleEmail: 'account-a@example.com' };
const accountB: ActorContext = { organizationId, actor: 'account-b@example.com', googleEmail: 'account-b@example.com' };
const NOT_FOUND = 'GitHub App installation not found.';
const tip = 'a'.repeat(40);
const newer = 'b'.repeat(40);
const webhookSecret = 'connections-test-signature';

describe('GitHub connections belong to a Google account', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let environmentId: string;
  /** A second Environment, so that what the first test leaves queued does not hold up deployments here. */
  let legacyEnvironmentId: string;
  /** A third one, for the tests that save sources and deploy on their own. */
  let quietEnvironmentId: string;
  let cloudTargetId: string;
  const cloud = new FakeDeploymentExecutionAdapter();

  beforeAll(async () => {
    harness = await createHarness();
    const target = await harness.targets.register({ projectId: 'example-connections', displayName: 'Connections', defaultRegion: 'us-central1' });
    cloudTargetId = target.id;
    const workspace = applications(harness.pool, organizationId);
    const app = await workspace.createApplication({ name: 'Connections' });
    environmentId = (await workspace.createEnvironment(app.id, { name: 'dev', protectionTier: 'standard', cloudTargetId: target.id })).id;
    legacyEnvironmentId = (await workspace.createEnvironment(app.id, { name: 'legacy', protectionTier: 'standard', cloudTargetId: target.id })).id;
    quietEnvironmentId = (await workspace.createEnvironment(app.id, { name: 'quiet', protectionTier: 'standard', cloudTargetId: target.id })).id;
    await runDeploymentWorker(harness.pool, harness.boss, cloud);
  });

  afterAll(async () => { await harness?.close(); });

  async function service(name: string, inEnvironment = environmentId) {
    const { rows: [row] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, 'service', $3, '{}', '{}', 'healthy') RETURNING id`, [organizationId, inEnvironment, name]);
    return row.id;
  }

  const installations = (actor: ActorContext) => githubAppInstallations(harness.pool, actor);
  const store = (actor: ActorContext) => deployments(harness.pool, harness.boss, actor);
  const appSource = (installationId: string, extra: Partial<DeploymentSourceConfig> = {}): DeploymentSourceConfig => ({
    sourceType: 'git_cloud_build', repo: 'octocat/shop', branch: 'main', buildStrategy: 'dockerfile', automaticDeploy: false,
    githubInstallationId: installationId, githubRepositoryId: '611', ...extra,
  });
  const savedSource = async (serviceId: string) => (await harness.pool.query<{ config: DeploymentSourceConfig }>(
    'SELECT config FROM deployment_sources WHERE managed_resource_id = $1', [serviceId])).rows[0]?.config;
  const connectionOf = async (actor: ActorContext, serviceId: string, inEnvironment = environmentId) =>
    (await store(actor).listSources(inEnvironment, serviceId))[0]?.githubConnection;
  /** What a refused call answered: the class and the message, the two things a caller can tell apart. */
  const refusal = async (call: Promise<unknown>) => call.then(
    () => { throw new Error('Expected a refusal.'); },
    (error: Error) => ({ type: error.constructor.name, message: error.message }),
  );

  it('shows and lets an account use only the installations it connected itself', async () => {
    const installation = { id: '7001', accountId: '8001', accountLogin: 'octocat', installer: 'octocat' };
    await installations(accountA).bind(installation);

    // Seeing: account B does not see A's installation, and is answered exactly as for an id nobody connected.
    await expect(installations(accountA).list()).resolves.toEqual([{ id: '7001', accountLogin: 'octocat' }]);
    await expect(installations(accountB).list()).resolves.toEqual([]);
    await expect(installations(accountA).requireInstallation('7001')).resolves.toBeUndefined();
    const unknown = await refusal(installations(accountB).requireInstallation('7999'));
    expect(unknown).toEqual({ type: 'DeploymentNotFound', message: NOT_FOUND });
    expect(await refusal(installations(accountB).requireInstallation('7001'))).toEqual(unknown);

    // Using: B cannot wire A's installation to anything new, and GitHub is never asked.
    const first = await service('shop');
    const verify = vi.fn(async () => tip);
    const resolveBranch = vi.fn(async () => ({ commitSha: tip, buildStrategy: 'dockerfile' as const }));
    expect(await refusal(store(accountB).configureGitSource(first, appSource('7001'), environmentId, undefined, verify))).toEqual(unknown);
    expect(await refusal(store(accountB).configureGitSource(first, appSource('7999'), environmentId, undefined, verify))).toEqual(unknown);
    const request = { name: 'shop-new', requestId: randomUUID(), repository: 'octocat/shop', branch: 'main', repositoryId: '611',
      installationId: '7001', automaticDeploy: false, buildStrategy: 'dockerfile' };
    const create = (actor: ActorContext, body: object) =>
      managedResources(harness.pool, harness.boss, actor).createServiceFromGitHub(environmentId, body, resolveBranch);
    expect(await refusal(create(accountB, request))).toEqual(unknown);
    expect(await refusal(create(accountB, { ...request, installationId: '7999' }))).toEqual(unknown);
    expect(verify).not.toHaveBeenCalled();
    expect(resolveBranch).not.toHaveBeenCalled();
    expect(await savedSource(first)).toBeUndefined();

    // A wires the service. Both accounts see the source; only A is told the connection is its own.
    await expect(store(accountA).configureGitSource(first, appSource('7001'), environmentId, undefined, verify))
      .resolves.toMatchObject({ githubInstallationId: '7001' });
    expect(await connectionOf(accountA, first)).toBe('yours');
    expect(await connectionOf(accountB, first)).toBe('other');

    // B cannot change the wiring: not the branch, not the behaviour, not to a repository webhook
    // source. The refusal says why in plain words and never names account A.
    verify.mockClear();
    for (const change of [appSource('7001', { branch: 'release' }), appSource('7001', { automaticDeploy: true }),
      { sourceType: 'git_cloud_build', repo: 'octocat/shop', branch: 'main', buildStrategy: 'dockerfile' }]) {
      const refused = await refusal(store(accountB).configureGitSource(first, change, environmentId, undefined, verify));
      expect(refused).toEqual({ type: 'GitHubConnectionRequired', message: GITHUB_CONNECTION_REQUIRED_MESSAGE });
      expect(refused.message).not.toContain('account-a');
    }
    expect(verify).not.toHaveBeenCalled();
    expect(await savedSource(first)).toMatchObject({ branch: 'main', automaticDeploy: false });

    // Deploying what is configured keeps working for B: the tip of the configured branch...
    const branchTip = { resolveCommit: vi.fn(async () => tip), verifyPush: async () => null };
    const finished = async (id: string) =>
      expect.poll(async () => (await store(accountB).getDeployment(id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // ...but not a commit B names itself that this service never deployed. Nothing is queued for it.
    expect(await refusal(store(accountB).triggerDeployment(first, { commitSha: newer }, branchTip, environmentId)))
      .toEqual({ type: 'DeploymentConflict', message: GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE });
    expect(await refusal(store(accountB).triggerDeployment(first, { commitSha: tip }, branchTip, environmentId)))
      .toMatchObject({ message: GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE });
    expect((await harness.pool.query('SELECT 1 FROM deployments WHERE managed_resource_id = $1', [first])).rowCount).toBe(0);
    const deployed = await store(accountB).triggerDeployment(first, {}, branchTip, environmentId);
    expect(deployed).toMatchObject({ commitSha: tip, status: 'queued' });
    expect(branchTip.resolveCommit).toHaveBeenCalledTimes(1);
    // It runs to the end (and no longer holds the Environment) before anything else is created below.
    await finished(deployed.id);
    // A commit this service deployed before can be deployed again by B; another one still cannot.
    const again = await store(accountB).triggerDeployment(first, { commitSha: tip }, undefined, environmentId);
    expect(again).toMatchObject({ commitSha: tip, status: 'queued' });
    await finished(again.id);
    expect(await refusal(store(accountB).triggerDeployment(first, { commitSha: newer }, undefined, environmentId)))
      .toMatchObject({ message: GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE });
    // A, whose connection it is, deploys any commit of the repository.
    const byOwner = await store(accountA).triggerDeployment(first, { commitSha: newer }, undefined, environmentId);
    expect(byOwner).toMatchObject({ commitSha: newer, status: 'queued' });
    await expect.poll(async () => (await store(accountA).getDeployment(byOwner.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');

    // B passes GitHub's check for the same installation: it gets its own connection. A keeps its own,
    // and the installation still records who connected it first.
    await installations(accountB).bind({ ...installation, installer: 'hubot' });
    await expect(installations(accountB).list()).resolves.toEqual([{ id: '7001', accountLogin: 'octocat' }]);
    await expect(installations(accountA).list()).resolves.toEqual([{ id: '7001', accountLogin: 'octocat' }]);
    expect(await connectionOf(accountB, first)).toBe('yours');
    await expect(store(accountB).configureGitSource(first, appSource('7001', { branch: 'release' }), environmentId, undefined, verify))
      .resolves.toMatchObject({ branch: 'release' });
    await expect(store(accountA).configureGitSource(first, appSource('7001'), environmentId, undefined, verify))
      .resolves.toMatchObject({ branch: 'main' });
    await expect(create(accountB, request)).resolves.toMatchObject({ resourceId: expect.any(String) });
    const { rows: [stored] } = await harness.pool.query(
      `SELECT connected_by AS "connectedBy", github_installer AS installer FROM github_app_installations WHERE id = '7001'`);
    expect(stored).toEqual({ connectedBy: 'account-a@example.com', installer: 'octocat' });
    const { rows: connections } = await harness.pool.query(`SELECT google_account AS account, github_installer AS installer
      FROM github_app_connections WHERE installation_id = '7001' ORDER BY google_account`);
    expect(connections).toEqual([
      { account: 'account-a@example.com', installer: 'octocat' }, { account: 'account-b@example.com', installer: 'hubot' },
    ]);
    // Connecting again changes nothing else.
    await installations(accountA).bind(installation);
    expect((await harness.pool.query(`SELECT 1 FROM github_app_connections WHERE installation_id = '7001'`)).rowCount).toBe(2);
  });

  it('matches the Google account whatever its case, and gives work that runs for no account no connection', async () => {
    await installations(accountA).bind({ id: '7002', accountId: '8002', accountLogin: 'cased', installer: 'octocat' });
    const shouting: ActorContext = { organizationId, actor: 'Account-A@Example.COM', googleEmail: '  Account-A@Example.COM ' };
    expect(githubConnectionAccount(shouting)).toBe('account-a@example.com');
    await expect(installations(shouting).requireInstallation('7002')).resolves.toBeUndefined();
    expect(githubConnectionAccount(organizationId)).toBeNull();
    // Only a Google account address is an account. A label is not: the push receiver, the branch
    // poller, the operator name of versions before Google sign-in, an address that is only the
    // actor's label, or something that merely contains an @.
    const labels: ActorContext[] = [
      { organizationId, actor: 'github-webhook' }, { organizationId, actor: 'github-branch-poller' },
      { organizationId, actor: 'local operator' }, { organizationId, actor: 'account-a@example.com' },
      { organizationId, actor: 'x', googleEmail: 'operator@laptop' }, { organizationId, actor: 'x', googleEmail: '   ' },
      { organizationId, actor: 'x', googleEmail: 'two words@example.com' },
    ];
    for (const label of labels) {
      expect(githubConnectionAccount(label)).toBeNull();
      await expect(installations(label).list()).resolves.toEqual([]);
      await expect(installations(label).requireInstallation('7002')).rejects.toBeInstanceOf(DeploymentNotFound);
      // It cannot connect either, also not an installation nobody connected yet.
      for (const id of ['7002', '7090']) {
        expect(await refusal(installations(label).bind({ id, accountId: '8002', accountLogin: 'cased', installer: 'octocat' })))
          .toEqual({ type: 'DeploymentConflict', message: 'Sign in with a Google account to connect GitHub.' });
      }
    }
    expect((await harness.pool.query(`SELECT 1 FROM github_app_installations WHERE id = '7090'`)).rowCount).toBe(0);
    expect((await harness.pool.query(`SELECT google_account FROM github_app_connections WHERE installation_id = '7002'`)).rows)
      .toEqual([{ google_account: 'account-a@example.com' }]);
    // A plain organization scope (the worker's) can deploy, but never chooses or changes a GitHub App source.
    const svc = await service('no-account');
    await expect(deployments(harness.pool, harness.boss, organizationId)
      .configureGitSource(svc, appSource('7002'), environmentId, undefined, async () => tip)).rejects.toBeInstanceOf(DeploymentNotFound);
  });

  it('counts an earlier deployment only when it built this repository through this installation', async () => {
    await installations(accountA).bind({ id: '7003', accountId: '8003', accountLogin: 'guarded', installer: 'octocat' });
    const guarded = await service('guarded', quietEnvironmentId);
    const config = appSource('7003');
    await store(accountA).configureGitSource(guarded, config, quietEnvironmentId, undefined, async () => tip);
    const earlier = (commitSha: string, sourceConfig: object, status: string, image: string | null) => harness.pool.query(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, image)
       VALUES ($1, $2, $3, $4, $5, 'account-b@example.com', $6, $7)`, [organizationId, quietEnvironmentId, guarded, sourceConfig, commitSha, status, image]);
    const sha = (letter: string) => letter.repeat(40);
    // What account B could have left behind, or what simply failed, each with a commit of its own:
    // made while the Service had a repository webhook source (no installation at all);
    await earlier(sha('c'), { sourceType: 'git_cloud_build', repo: 'octocat/shop', branch: 'main', buildStrategy: 'dockerfile' }, 'failed', 'image:c');
    // through this installation, but it never built anything;
    await earlier(sha('d'), config, 'failed', null);
    // built, but from another repository of the installation;
    await earlier(sha('e'), appSource('7003', { githubRepositoryId: '999' }), 'succeeded', 'image:e');
    // built, but through another installation.
    await earlier(sha('f'), appSource('7001'), 'succeeded', 'image:f');
    for (const letter of ['c', 'd', 'e', 'f']) {
      expect(await refusal(store(accountB).triggerDeployment(guarded, { commitSha: sha(letter) }, undefined, quietEnvironmentId)))
        .toEqual({ type: 'DeploymentConflict', message: GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE });
    }
    // Built from this repository through this installation: its image is already in the project.
    await earlier(sha('9'), config, 'failed', 'image:9');
    const again = await store(accountB).triggerDeployment(guarded, { commitSha: sha('9') }, undefined, quietEnvironmentId);
    expect(again).toMatchObject({ commitSha: sha('9'), status: 'queued' });
    await expect.poll(async () => (await store(accountB).getDeployment(again.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
  });

  it('checks the connection again when the source changed while GitHub was being asked', async () => {
    await installations(accountB).bind({ id: '7004', accountId: '8004', accountLogin: 'hubot-org', installer: 'hubot' });
    const raced = await service('raced', quietEnvironmentId);
    const mine = appSource('7004', { repo: 'hubot-org/app', githubRepositoryId: '811' });
    // B wires the Service to its own installation. While GitHub is asked about B's repository,
    // A wires the Service to A's installation. B's save must not replace A's source.
    const whileAsking = vi.fn(async () => {
      await store(accountA).configureGitSource(raced, appSource('7003'), quietEnvironmentId, undefined, async () => tip);
      return tip;
    });
    expect(await refusal(store(accountB).configureGitSource(raced, mine, quietEnvironmentId, undefined, whileAsking)))
      .toEqual({ type: 'GitHubConnectionRequired', message: GITHUB_CONNECTION_REQUIRED_MESSAGE });
    expect(whileAsking).toHaveBeenCalledTimes(1);
    expect(await savedSource(raced)).toMatchObject({ githubInstallationId: '7003', repo: 'octocat/shop' });
  });

  it('says nothing about a GitHub connection for a source that uses none', async () => {
    const plain = await service('plain-webhook', quietEnvironmentId);
    await store(accountB).configureGitSource(plain,
      { sourceType: 'git_cloud_build', repo: 'octocat/open', branch: 'main', buildStrategy: 'dockerfile' }, quietEnvironmentId);
    expect(await connectionOf(accountA, plain, quietEnvironmentId)).toBeNull();
    expect(await connectionOf(accountB, plain, quietEnvironmentId)).toBeNull();
  });

  it('keeps an installation connected before Google sign-in deploying, and lets nobody change its source until they connect', async () => {
    // Connected before connections belonged to an account: the installation has no connection row.
    await harness.pool.query(`INSERT INTO github_app_installations (id, organization_id, account_id, account_login, connected_by, github_installer)
      VALUES ('7100', $1, '8100', 'legacy-org', 'local operator', 'octocat')`, [organizationId]);
    const polled = await service('polled', legacyEnvironmentId);
    const pushed = await service('pushed', legacyEnvironmentId);
    const wire = (serviceId: string, config: DeploymentSourceConfig, pollTip: string | null) => harness.pool.query(
      `INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config, github_installation_id,
         github_repository_id, branch_poll_tip, branch_poll_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7::text IS NOT NULL THEN now() - interval '1 minute' END)`,
      [organizationId, legacyEnvironmentId, serviceId, config, config.githubInstallationId, config.githubRepositoryId, pollTip]);
    const pollConfig = appSource('7100', { repo: 'legacy-org/polled', githubRepositoryId: '711', automaticDeploy: true, pushDetection: 'poll' });
    const pushConfig = appSource('7100', { repo: 'legacy-org/pushed', githubRepositoryId: '712', automaticDeploy: true, pushDetection: 'webhook' });
    await wire(polled, pollConfig, tip);
    await wire(pushed, pushConfig, null);

    // Nobody sees it.
    for (const account of [accountA, accountB]) {
      await expect(installations(account).list()).resolves.not.toContainEqual(expect.objectContaining({ id: '7100' }));
      await expect(installations(account).requireInstallation('7100')).rejects.toThrow(NOT_FOUND);
      expect(await connectionOf(account, polled, legacyEnvironmentId)).toBe('other');
    }

    // Polling path: a new commit on the branch is deployed.
    const resolveCommit = vi.fn(async () => newer);
    const poller = new GitHubProviderAdapter('', undefined, undefined, 'app');
    vi.spyOn(poller, 'resolveCommit').mockImplementation(resolveCommit);
    const { queued } = await pollGitHubBranches(harness.pool, harness.boss, poller, new AbortController().signal);
    expect(queued).toEqual([expect.objectContaining({ managedResourceId: polled, commitSha: newer })]);

    // Pub/Sub path: a signed push handed over by the worker's receiver is deployed.
    const receiver = new GitHubProviderAdapter(webhookSecret, undefined, undefined, 'app');
    vi.spyOn(receiver, 'resolveCommit').mockResolvedValue(newer);
    const body = Buffer.from(JSON.stringify({ repository: { id: 712, full_name: 'legacy-org/pushed' }, installation: { id: 7100 },
      ref: 'refs/heads/main', after: newer, sender: { login: 'octocat' } }));
    const accepted = await acceptPubSubWebhook({
      data: body.toString('base64'),
      attributes: { event: 'push', delivery: randomUUID(), signature: 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex') },
    }, receiver, (headers, rawBody, git, receivedAt) => dispatchGitHubAppWebhook(harness.pool, harness.boss, headers, rawBody, git, receivedAt));
    expect(accepted).toBe(true);
    const deploymentsOf = async (serviceId: string) => (await harness.pool.query<{ status: string; commitSha: string; error: string | null }>(
      'SELECT status, commit_sha AS "commitSha", error_message AS error FROM deployments WHERE managed_resource_id = $1', [serviceId])).rows;
    expect(await deploymentsOf(pushed)).toEqual([expect.objectContaining({ commitSha: newer })]);

    // Both run to the end in the deployment worker, which checks the installation again, not who connected it.
    for (const serviceId of [polled, pushed]) {
      await expect.poll(() => deploymentsOf(serviceId), { timeout: WAIT_TIME_MS })
        .toEqual([{ status: 'succeeded', commitSha: newer, error: null }]);
    }

    // Its source cannot be changed by an account without a connection...
    const verify = vi.fn(async () => newer);
    await expect(store(accountA).configureGitSource(pushed, { ...pushConfig, branch: 'release' }, legacyEnvironmentId, undefined, verify))
      .rejects.toBeInstanceOf(GitHubConnectionRequired);
    expect(verify).not.toHaveBeenCalled();
    expect(await savedSource(pushed)).toMatchObject({ branch: 'main' });
    // ...and deploying it as it is keeps working: a commit it deployed before, not one it never deployed.
    expect(await refusal(store(accountA).triggerDeployment(pushed, { commitSha: tip }, undefined, legacyEnvironmentId)))
      .toEqual({ type: 'DeploymentConflict', message: GITHUB_CONNECTION_REQUIRED_FOR_COMMIT_MESSAGE });
    await expect(store(accountA).triggerDeployment(pushed, { commitSha: newer }, undefined, legacyEnvironmentId)).resolves.toMatchObject({ commitSha: newer });

    // After "Connect GitHub" (GitHub's check passed, then bind) the account can; another account still cannot.
    await installations(accountA).bind({ id: '7100', accountId: '8100', accountLogin: 'legacy-org', installer: 'octocat' });
    await expect(installations(accountA).list()).resolves.toContainEqual({ id: '7100', accountLogin: 'legacy-org' });
    expect(await connectionOf(accountA, pushed, legacyEnvironmentId)).toBe('yours');
    await expect(store(accountA).configureGitSource(pushed, { ...pushConfig, branch: 'release' }, legacyEnvironmentId, undefined, verify))
      .resolves.toMatchObject({ branch: 'release' });
    await expect(store(accountB).configureGitSource(pushed, pushConfig, legacyEnvironmentId, undefined, verify))
      .rejects.toBeInstanceOf(GitHubConnectionRequired);
    const { rows: [installation] } = await harness.pool.query(`SELECT connected_by AS "connectedBy" FROM github_app_installations WHERE id = '7100'`);
    expect(installation).toEqual({ connectedBy: 'local operator' });
  });

  it('answers a project hidden from the signed-in account as not found, in the setup functions themselves', async () => {
    const svc = await service('hidden-check');
    const hiddenFrom: ActorContext = { ...accountA, hiddenCloudTargetIds: [cloudTargetId] };
    const elsewhere: ActorContext = { ...accountA, hiddenCloudTargetIds: [randomUUID()] };
    await expect(installations(hiddenFrom).requireEnvironment(environmentId)).rejects.toBeInstanceOf(NotVisibleToAccountError);
    await expect(installations(hiddenFrom).requireService(svc)).rejects.toBeInstanceOf(NotVisibleToAccountError);
    await expect(installations(hiddenFrom).requireService(svc)).rejects.toMatchObject({ status: 404, message: 'Not found.' });
    // Another project being hidden changes nothing. A missing or malformed id gets the same answer as a hidden one.
    await expect(installations(elsewhere).requireEnvironment(environmentId)).resolves.toBeUndefined();
    await expect(installations(elsewhere).requireService(svc)).resolves.toBeUndefined();
    await expect(installations(accountA).requireEnvironment(environmentId)).resolves.toBeUndefined();
    await expect(installations(hiddenFrom).requireEnvironment(randomUUID())).rejects.toMatchObject({ status: 404, message: 'Not found.' });
    await expect(installations(hiddenFrom).requireService(randomUUID())).rejects.toMatchObject({ status: 404, message: 'Not found.' });
    await expect(installations(hiddenFrom).requireService('not-an-id')).rejects.toMatchObject({ status: 404, message: 'Not found.' });
  });
});

describe('the upgrade that introduced connections', () => {
  it('gives existing installations to the Google account that connected them, and to nobody when that is unknown', async () => {
    const harness = await createHarness();
    try {
      // As the database was before the upgrade: installations, and no connections table.
      await harness.pool.query('DROP TABLE github_app_connections');
      await harness.pool.query(`INSERT INTO github_app_installations
        (id, organization_id, account_id, account_login, connected_by, github_installer, connected_at) VALUES
        ('9001', $1, '1', 'mixed', '  Owner.Name@Example.COM ', 'octocat', '2026-03-04T05:06:07Z'),
        ('9002', $1, '2', 'before-sign-in', 'local operator', 'hubot', '2026-01-01T00:00:00Z'),
        ('9003', $1, '3', 'not-an-address', 'two words@example.com', 'hubot', '2026-01-01T00:00:00Z'),
        ('9004', $1, '4', 'plain', 'second@example.com', 'monalisa', '2026-02-02T00:00:00Z')`, [DEFAULT_ORGANIZATION_ID]);
      const read = async () => (await harness.pool.query(`SELECT installation_id AS id, google_account AS account,
        github_installer AS installer, connected_at AS "connectedAt" FROM github_app_connections ORDER BY installation_id`)).rows;

      await harness.pool.query(githubConnectionsMigrationSql);
      const first = await read();
      expect(first).toEqual([
        { id: '9001', account: 'owner.name@example.com', installer: 'octocat', connectedAt: new Date('2026-03-04T05:06:07Z') },
        { id: '9004', account: 'second@example.com', installer: 'monalisa', connectedAt: new Date('2026-02-02T00:00:00Z') },
      ]);
      // The installations themselves are untouched.
      const { rows: untouched } = await harness.pool.query(`SELECT connected_by AS "connectedBy" FROM github_app_installations WHERE id = '9001'`);
      expect(untouched).toEqual([{ connectedBy: '  Owner.Name@Example.COM ' }]);

      // Running it again changes nothing.
      await harness.pool.query(githubConnectionsMigrationSql);
      expect(await read()).toEqual(first);

      // The account from the mixed-case address sees its installation; nobody sees the one without an owner.
      const owner: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'owner.name@example.com', googleEmail: 'Owner.Name@example.com' };
      await expect(githubAppInstallations(harness.pool, owner).list()).resolves.toEqual([{ id: '9001', accountLogin: 'mixed' }]);
      await expect(githubAppInstallations(harness.pool, owner).requireInstallation('9002')).rejects.toBeInstanceOf(DeploymentNotFound);
      // The table refuses an account that is not stored trimmed and in lower case.
      await expect(harness.pool.query(`INSERT INTO github_app_connections (organization_id, installation_id, google_account, github_installer)
        VALUES ($1, '9002', 'Upper@Example.com', 'hubot')`, [DEFAULT_ORGANIZATION_ID])).rejects.toMatchObject({ code: '23514' });
    } finally {
      await harness.close();
    }
  });
});
