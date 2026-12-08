/**
 * A GitHub connection belongs to the Google account that made it
 * (docs/adr/0007-github-connections-belong-to-a-google-account.md), at the level of the API
 * handlers: what a second Google account on the same install gets from the GitHub picker, from
 * "Deploy from GitHub" and from the Git source settings of a Service the first account wired.
 *
 * The handlers run against a throw-away database. Only "who is signed in" and GitHub itself are
 * replaced: every call to GitHub goes through `fetch`, which the tests watch.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignInRequiredError, type ActorContext } from '../packages/core/src/actor';
import { GITHUB_CONNECTION_REQUIRED_MESSAGE, type DeploymentSourceConfig } from '../packages/core/src/deployments';
import { applications } from '../packages/db/src/applications';
import { deployments } from '../packages/db/src/deployments';
import { githubAppInstallations } from '../packages/db/src/github-app-installations';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedResources } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';

const state = vi.hoisted(() => ({
  signedIn: undefined as unknown,
  runtime: undefined as unknown,
}));
vi.mock('../apps/web/src/auth', async original => ({
  ...(await original<typeof import('../apps/web/src/auth')>()),
  authorizeRequest: async () => signedIn(),
  authenticateRequest: async () => signedIn(),
}));
/** The signed-in account, or the refusal a request gets when nobody is signed in. */
function signedIn() {
  if (state.signedIn instanceof Error) throw state.signedIn;
  return state.signedIn;
}
vi.mock('../apps/web/src/runtime', () => ({ getRuntime: async () => state.runtime }));

import { listDeployments, postDeployment } from '../apps/web/src/deployments-api';
import {
  continueGitHubAppSetup, finishGitHubAppSetup, githubAppPicker, githubAppSetupPage, startGitHubAppSetup,
} from '../apps/web/src/github-app-api';
import { postGitHubDeploy } from '../apps/web/src/github-deploy-api';

const organizationId = DEFAULT_ORGANIZATION_ID;
const accountA: ActorContext = { organizationId, actor: 'account-a@example.com', googleEmail: 'account-a@example.com' };
const accountB: ActorContext = { organizationId, actor: 'account-b@example.com', googleEmail: 'account-b@example.com' };
const origin = 'http://127.0.0.1:3000';
const NOT_FOUND = { error: 'GitHub App installation not found.' };
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

describe('GitHub connections of another Google account, through the API', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let environmentId: string;
  let cloudTargetId: string;
  let serviceId: string;
  let github: ReturnType<typeof vi.fn<typeof fetch>>;

  const signInAs = (actor: ActorContext) => { state.signedIn = actor; };
  const picker = (query: string) => githubAppPicker(new Request(`${origin}/api/github/app/picker?${query}`));
  const json = (body: unknown) => new Request(`${origin}/api`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const appSource = (extra: Partial<DeploymentSourceConfig> = {}): DeploymentSourceConfig => ({
    sourceType: 'git_cloud_build', repo: 'octocat/shop', branch: 'main', buildStrategy: 'dockerfile', automaticDeploy: false,
    githubInstallationId: '7301', githubRepositoryId: '611', ...extra,
  });
  const savedBranch = async () => (await harness.pool.query<{ branch: string }>(
    `SELECT config->>'branch' AS branch FROM deployment_sources WHERE managed_resource_id = $1`, [serviceId])).rows[0]?.branch;

  beforeAll(async () => {
    harness = await createHarness();
    state.runtime = { pool: harness.pool, boss: harness.boss };
    const target = await harness.targets.register({ projectId: 'example-connections-api', displayName: 'Connections', defaultRegion: 'us-central1' });
    cloudTargetId = target.id;
    const workspace = applications(harness.pool, organizationId);
    const app = await workspace.createApplication({ name: 'Connections API' });
    environmentId = (await workspace.createEnvironment(app.id, { name: 'dev', protectionTier: 'standard', cloudTargetId: target.id })).id;
    serviceId = (await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, 'service', 'shop', '{}', '{}', 'healthy') RETURNING id`, [organizationId, environmentId])).rows[0].id;
    // Account A connected the installation and wired the Service to a private repository through it.
    await githubAppInstallations(harness.pool, accountA).bind({ id: '7301', accountId: '8301', accountLogin: 'octocat', installer: 'octocat' });
    await deployments(harness.pool, harness.boss, accountA)
      .configureGitSource(serviceId, appSource(), environmentId, undefined, async () => 'a'.repeat(40));
  });

  afterAll(async () => { await harness?.close(); });

  beforeEach(() => {
    vi.stubEnv('SOLDECK_GITHUB_APP_BASE_URL', origin);
    vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', 'soldeck-test');
    vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_ID', 'Iv1.client');
    vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_SECRET', 'app-client-secret');
    vi.stubEnv('SOLDECK_GITHUB_APP_PRIVATE_KEY', privateKey.export({ format: 'pem', type: 'pkcs1' }).toString());
    // GitHub answers every call: a token, a private repository and the branch that was asked for.
    github = vi.fn<typeof fetch>(async input => Response.json({
      token: 'short-lived', repositories: [{ id: 611, full_name: 'octocat/shop', private: true, default_branch: 'main' }],
      id: 611, full_name: 'octocat/shop', commit: { sha: 'c'.repeat(40) },
      name: decodeURIComponent(String(input).match(/\/branches\/(.+)$/)?.[1] ?? 'main'),
    }));
    vi.stubGlobal('fetch', github);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not give account B the installation account A connected, its repositories or its branches', async () => {
    // The account that connected it gets all three.
    signInAs(accountA);
    expect(await (await picker(`environmentId=${environmentId}`)).json())
      .toEqual({ available: true, setupOrigin: origin, installations: [{ id: '7301', accountLogin: 'octocat' }] });
    const repositories = await picker(`environmentId=${environmentId}&installationId=7301`);
    expect(repositories.status).toBe(200);
    expect(await repositories.json()).toMatchObject({ items: [{ id: '611', name: 'octocat/shop', private: true }] });
    expect(github).toHaveBeenCalled();

    // Another Google account on the same install: the installation is not listed, and asking for
    // it by id is refused before GitHub is asked anything, exactly like an id nobody connected.
    github.mockClear();
    signInAs(accountB);
    for (const scope of [`environmentId=${environmentId}`, `serviceId=${serviceId}`]) {
      expect(await (await picker(scope)).json()).toEqual({ available: true, setupOrigin: origin, installations: [] });
      for (const installationId of ['7301', '7999']) {
        for (const rest of ['', '&page=2', '&repositoryId=611&repository=octocat/shop']) {
          const refused = await picker(`${scope}&installationId=${installationId}${rest}`);
          expect(refused.status).toBe(404);
          expect(await refused.json()).toEqual(NOT_FOUND);
        }
      }
    }
    expect(github).not.toHaveBeenCalled();
  });

  it('does not let account B deploy a new Service from the installation account A connected', async () => {
    const resolve = vi.fn(async () => ({ commitSha: 'a'.repeat(40), buildStrategy: 'dockerfile' as const }));
    const get = async (actor: ActorContext) => managedResources(harness.pool, harness.boss, actor);
    const body = { name: 'shop-two', requestId: randomUUID(), repository: 'octocat/shop', branch: 'main', repositoryId: '611',
      installationId: '7301', automaticDeploy: false, buildStrategy: 'dockerfile' };
    signInAs(accountB);
    for (const installationId of ['7301', '7999']) {
      const refused = await postGitHubDeploy(environmentId, json({ ...body, installationId }), get, resolve);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual(NOT_FOUND);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect((await harness.pool.query(`SELECT 1 FROM managed_resources WHERE name = 'shop-two'`)).rowCount).toBe(0);

    // Account A's own request goes through, and account B repeating it word for word is still refused.
    signInAs(accountA);
    expect((await postGitHubDeploy(environmentId, json(body), get, resolve)).status).toBe(202);
    resolve.mockClear();
    signInAs(accountB);
    const repeated = await postGitHubDeploy(environmentId, json(body), get, resolve);
    expect(repeated.status).toBe(404);
    expect(await repeated.json()).toEqual(NOT_FOUND);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('tells account B that the source uses another account\'s connection and refuses to change it', async () => {
    const get = async (actor: ActorContext) => deployments(harness.pool, harness.boss, actor);
    const sourceOf = async () => {
      const listed = await listDeployments(environmentId, new Request(`${origin}/api?managedResourceId=${serviceId}`), get);
      return (await listed.json()).sources[0];
    };
    signInAs(accountA);
    expect(await sourceOf()).toMatchObject({ githubConnection: 'yours', config: { repo: 'octocat/shop' } });
    signInAs(accountB);
    expect(await sourceOf()).toMatchObject({ githubConnection: 'other', config: { repo: 'octocat/shop' } });

    const refused = await postDeployment(environmentId,
      json({ action: 'configure', managedResourceId: serviceId, source: appSource({ branch: 'release' }) }), get);
    expect(refused.status).toBe(409);
    const answer = await refused.json();
    expect(answer).toEqual({ error: GITHUB_CONNECTION_REQUIRED_MESSAGE });
    // Plain words, and never the address of the account that made the connection.
    expect(answer.error).toContain('another Google account');
    expect(answer.error).toContain('Connect GitHub with this account');
    expect(JSON.stringify(answer)).not.toContain('account-a');
    expect(github).not.toHaveBeenCalled();
    expect(await savedBranch()).toBe('main');

    // The account that made the connection changes it as before.
    signInAs(accountA);
    const changed = await postDeployment(environmentId,
      json({ action: 'configure', managedResourceId: serviceId, source: appSource({ branch: 'release' }) }), get);
    expect(changed.status).toBe(202);
    expect(await savedBranch()).toBe('release');
  });

  it('answers GitHub setup for a project hidden from the signed-in account as not found, also for a form body', async () => {
    const start = (field: string, id: string) => startGitHubAppSetup(new Request(`${origin}/api/github/app/start`, {
      method: 'POST', headers: { origin }, body: new URLSearchParams({ [field]: id }),
    }));
    // The project is reachable: GitHub setup starts.
    signInAs(accountA);
    const started = await start('environmentId', environmentId);
    expect(started.status).toBe(303);
    expect(started.headers.get('location')).toContain('https://github.com/apps/soldeck-test/installations/new');

    // The same account can no longer reach the project in Google Cloud.
    signInAs({ ...accountA, hiddenCloudTargetIds: [cloudTargetId] });
    for (const [field, id] of [['environmentId', environmentId], ['serviceId', serviceId]]) {
      const hidden = await start(field, id);
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: 'Not found.' });
      expect(hidden.headers.get('location')).toBeNull();
      expect(hidden.headers.get('set-cookie')).toBeNull();
      const picked = await picker(`${field}=${id}`);
      expect(picked.status).toBe(404);
      expect(await picked.json()).toEqual({ error: 'Not found.' });
    }
    expect(github).not.toHaveBeenCalled();

    // The project becomes unreachable in the middle of the setup: the last step, GitHub's callback,
    // gives the same answer instead of asking GitHub or recording a connection.
    const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
    const nonce = (response: Response) => new URL(response.headers.get('location')!).searchParams.get('state')!;
    signInAs(accountB);
    const begun = await start('serviceId', serviceId);
    const installed = await continueGitHubAppSetup(new Request(
      `${origin}/api/github/app/setup?installation_id=7301&state=${nonce(begun)}`, { headers: { cookie: cookie(begun) } }));
    expect(installed.status).toBe(303);
    signInAs({ ...accountB, hiddenCloudTargetIds: [cloudTargetId] });
    const finished = await finishGitHubAppSetup(new Request(
      `${origin}/api/github/app/callback?code=temporary&state=${nonce(installed)}`, { headers: { cookie: cookie(installed) } }));
    expect(finished.status).toBe(404);
    expect(await finished.json()).toEqual({ error: 'Not found.' });
    expect(finished.headers.get('location')).toBeNull();
    expect(github).not.toHaveBeenCalled();
    expect((await harness.pool.query(
      `SELECT 1 FROM github_app_connections WHERE installation_id = '7301' AND google_account = 'account-b@example.com'`)).rowCount).toBe(0);
  });

  it('signs in and checks the project on every step of GitHub setup, before it answers or redirects', async () => {
    const page = (query: string) => githubAppSetupPage(new Request(`${origin}/api/github/app/start?${query}`));
    const start = (id: string) => startGitHubAppSetup(new Request(`${origin}/api/github/app/start`, {
      method: 'POST', headers: { origin }, body: new URLSearchParams({ serviceId: id }),
    }));
    const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
    const nonce = (response: Response) => new URL(response.headers.get('location')!).searchParams.get('state')!;
    const setup = (from: Response) => continueGitHubAppSetup(new Request(
      `${origin}/api/github/app/setup?installation_id=7301&state=${nonce(from)}`, { headers: { cookie: cookie(from) } }));
    /** GitHub's return without a code: the person cancelled the consent. */
    const cancelled = (from: Response) => finishGitHubAppSetup(new Request(
      `${origin}/api/github/app/callback?state=${nonce(from)}`, { headers: { cookie: cookie(from) } }));
    const notFound = async (response: Response) => {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found.' });
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.get('set-cookie')).toBeNull();
    };

    // The page that starts the setup. Reachable project: the form. An id that is nowhere: not found.
    signInAs(accountA);
    for (const query of [`environmentId=${environmentId}`, `serviceId=${serviceId}`]) {
      const shown = await page(query);
      expect(shown.status).toBe(200);
      expect(await shown.text()).toContain('method="post" action="/api/github/app/start"');
    }
    expect((await page(`environmentId=${randomUUID()}`)).status).toBe(404);
    // Hidden project: the same answer as every other route, and the page is not rendered.
    signInAs({ ...accountA, hiddenCloudTargetIds: [cloudTargetId] });
    await notFound(await page(`environmentId=${environmentId}`));
    await notFound(await page(`serviceId=${serviceId}`));

    // Nobody signed in: every step asks for sign-in before it says anything else, also when the
    // GitHub App is not set up (the answer must not depend on the settings of the install).
    const settings = { ...process.env };
    signInAs(accountB);
    const begun = await start(serviceId);
    const installed = await setup(begun);
    expect(installed.status).toBe(303);
    signInAs(new SignInRequiredError(null, null) as never);
    for (const configured of [true, false]) {
      if (!configured) vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', '');
      for (const response of [await page(`serviceId=${serviceId}`), await setup(begun), await cancelled(installed)]) {
        expect(response.status).toBe(401);
        expect(response.headers.get('location')).toBeNull();
      }
    }
    vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', settings.SOLDECK_GITHUB_APP_SLUG ?? '');

    // The project becomes unreachable in the middle of the setup. GitHub's first return (the setup
    // step) and a cancelled consent (the callback without a code) are answered as not found: no
    // redirect to GitHub, and none to the hidden Service's page.
    signInAs({ ...accountB, hiddenCloudTargetIds: [cloudTargetId] });
    await notFound(await setup(begun));
    await notFound(await cancelled(installed));
    // Reachable again: the same two requests go on as before.
    signInAs(accountB);
    expect((await setup(begun)).headers.get('location')).toContain('https://github.com/login/oauth/authorize');
    const back = await cancelled(installed);
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toContain('githubSetup=cancelled');

    // A setup one account started cannot be continued by another: its state belongs to the account
    // that started it, also when the other account can reach the project.
    signInAs(accountA);
    for (const replayed of [await setup(begun), await cancelled(installed), await finishGitHubAppSetup(new Request(
      `${origin}/api/github/app/callback?code=temporary&state=${nonce(installed)}`, { headers: { cookie: cookie(installed) } }))]) {
      expect(replayed.status).toBe(403);
      expect(replayed.headers.get('location')).toBeNull();
    }
    expect((await harness.pool.query(
      `SELECT 1 FROM github_app_connections WHERE installation_id = '7301' AND google_account = 'account-b@example.com'`)).rowCount).toBe(0);

    // The picker checks the project before it says anything, also "GitHub is not set up".
    vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', '');
    signInAs(accountA);
    const unavailable = await picker(`serviceId=${serviceId}`);
    expect(await unavailable.json()).toEqual({ available: false, installations: [] });
    signInAs({ ...accountA, hiddenCloudTargetIds: [cloudTargetId] });
    await notFound(await picker(`serviceId=${serviceId}`));
    await notFound(await picker(`environmentId=${environmentId}`));
    vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', settings.SOLDECK_GITHUB_APP_SLUG ?? '');
    expect(github).not.toHaveBeenCalled();
  });
});
