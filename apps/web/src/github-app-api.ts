import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DeploymentConflict, DeploymentNotFound, NotVisibleToAccountError,
  isGitHubId, isUuid, type ActorContext,
} from '@soldeck/core';
import { GitHubAppClient, GitHubAppError, githubAppCredentials } from '@soldeck/core/github-app';
import { githubAppInstallations } from '@soldeck/db';
import { respond } from './api-route';
import { authenticateRequest, authorizeRequest, jsonNoStore } from './auth';
import { GITHUB_APP_NOT_SET_UP } from './components/services/github-app-setup';
import { resourceDetailHref } from './lib/workspace-urls';
import { getRuntime } from './runtime';

const API = '/api/github/app';
const TTL_SECONDS = 10 * 60;

function setupConfig() {
  const { clientId, clientSecret: secret, slug, privateKey } = githubAppCredentials();
  const url = URL.parse(process.env.SOLDECK_GITHUB_APP_BASE_URL?.trim() ?? '');
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!secret || !slug || !/^[a-z\d-]+$/i.test(slug) || !url ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.pathname !== '/' || url.username || url.password || url.search || url.hash) return undefined;
  if (!clientId || !privateKey) return undefined;
  return { secret, slug, origin: url.origin, client: new GitHubAppClient(clientId, privateKey), secure: url.protocol === 'https:' };
}

export function githubAppSetupAvailable() {
  try {
    return Boolean(setupConfig());
  } catch {
    return false;
  }
}

type Setup = NonNullable<ReturnType<typeof setupConfig>>;
type SetupScope = { serviceId: string; environmentId?: never } | { environmentId: string; serviceId?: never };
type SetupState = SetupScope & {
  actor: string;
  organizationId: string;
  expiresAt: number;
  nonce: string;
  installationId?: string;
  verifier?: string;
};

function setupScope(fields: { get(name: string): unknown }): SetupScope {
  const serviceId = fields.get('serviceId');
  const environmentId = fields.get('environmentId');
  if (isUuid(serviceId) && environmentId == null) return { serviceId };
  if (isUuid(environmentId) && serviceId == null) return { environmentId };
  throw new GitHubAppError('Choose a Managed Service or Environment.', 400);
}

function requireScope(installations: ReturnType<typeof githubAppInstallations>, scope: SetupScope) {
  return scope.serviceId !== undefined ? installations.requireService(scope.serviceId) : installations.requireEnvironment(scope.environmentId);
}

function requiredSetup() {
  const config = setupConfig();
  if (!config) throw new GitHubAppError(GITHUB_APP_NOT_SET_UP, 503);
  return config;
}

function cookie(request: Request, name: string) {
  return request.headers.get('cookie')?.split(';').map(part => part.trim())
    .find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
}

/**
 * The setup cookie's name, with the port of Soldeck's address in it: browsers keep cookies per host
 * name and ignore the port, so two Soldecks on one computer setting up GitHub at the same time would
 * otherwise overwrite each other's setup. A setup started before the name had a port is started again.
 */
function stateCookieName(config: Setup) {
  const url = new URL(config.origin);
  const port = url.port || (config.secure ? '443' : '80');
  return `${config.secure ? '__Host-' : ''}soldeck_github_setup_${port}`;
}

function signState(payload: string, config: Setup) {
  return createHmac('sha256', config.secret).update('soldeck-github-setup-v1:').update(payload).digest('base64url');
}

function setState(config: Setup, state?: SetupState) {
  let value = '';
  if (state) {
    const payload = Buffer.from(JSON.stringify(state)).toString('base64url');
    value = `${payload}.${signState(payload, config)}`;
  }
  return `${stateCookieName(config)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${
    state ? TTL_SECONDS : 0}${config.secure ? '; Secure' : ''}`;
}

/**
 * The setup state of this browser, when it belongs to the signed-in account and to this step.
 * The caller has signed the request in first (`authenticateRequest`), before anything else is
 * answered: the ids in the state are not in the address, so the request guard cannot see them,
 * and the caller checks them with `requireScope` before it answers or redirects anywhere.
 */
function readState(request: Request, config: Setup, oauth: boolean, actor: ActorContext) {
  const value = cookie(request, stateCookieName(config));
  const [payload, signature, ...extra] = value.split('.');
  if (!payload || !signature || extra.length || value.length > 4096) return undefined;
  const actual = Buffer.from(signature);
  const expected = Buffer.from(signState(payload, config));
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  const state = JSON.parse(Buffer.from(payload, 'base64url').toString()) as SetupState;
  if ((!isUuid(state.serviceId) && !isUuid(state.environmentId)) || state.expiresAt <= Date.now() || state.actor !== actor.actor ||
      state.organizationId !== actor.organizationId ||
      Boolean(state.installationId && state.verifier) !== oauth ||
      new URL(request.url).searchParams.get('state') !== state.nonce) return undefined;
  return { actor, state };
}

function redirect(location: string, config: Setup, state?: SetupState) {
  return new Response(null, { status: 303, headers: {
    Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Set-Cookie': setState(config, state),
  } });
}

function setupReturn(config: Setup, state: SetupState, status: string) {
  const path = state.serviceId
    ? resourceDetailHref({ kind: 'service', origin: 'managed', id: state.serviceId })
    : `/environments/${state.environmentId}/github-deploy`;
  return redirect(`${config.origin}${path}?githubSetup=${status}`, config);
}

const answer = (run: () => Promise<Response>) => respond(run, {
  failure: 'GitHub App request failed. Try again.',
  errors: error => error instanceof GitHubAppError || error instanceof DeploymentNotFound || error instanceof DeploymentConflict
    ? jsonNoStore({ error: error.message }, { status: error instanceof GitHubAppError ? error.status : error instanceof DeploymentNotFound ? 404 : 409 })
    : null,
});

export function githubAppSetupPage(request: Request) {
  return answer(async () => {
    // Signed in first, like every other route: the page names an Environment or a Service.
    const actor = await authorizeRequest(request);
    const config = requiredSetup();
    const params = new URL(request.url).searchParams;
    const scope = setupScope(params);
    const { pool } = await getRuntime();
    await requireScope(githubAppInstallations(pool, actor), scope);
    const field = scope.serviceId ? 'serviceId' : 'environmentId';
    const id = scope.serviceId ?? scope.environmentId;
    const origin = config.origin.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const start = API + '/start';
    const nonce = randomBytes(16).toString('base64');
    const alternate = config.secure
      ? '<p><a href="' + origin + start + '?' + field + '=' + id + '">Open GitHub setup at ' + origin + '</a>. Sign in there first if prompted.</p>'
      : '<p>On the computer running Soldeck, open <code>' + origin + '</code> and connect the account there. ' +
        'Soldeck answers only on that computer, so GitHub can be connected only from there.</p>';
    // The framework URL can point to the internal listener behind a proxy.
    return new Response(
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Connect GitHub to Soldeck</title><main data-setup-origin="' + origin + '"><h1>Connect GitHub to Soldeck</h1>' +
      '<div id="setup-origin-help"><p>GitHub setup uses the Soldeck address registered with GitHub.</p>' + alternate + '</div>' +
      '<noscript><p>Enable JavaScript to continue setup.</p></noscript>' +
      '<form method="post" action="' + start + '" hidden>' +
      '<p>Choose which repositories Soldeck can access on GitHub, then return here to finish authorization.</p>' +
      '<input type="hidden" name="' + field + '" value="' + id + '"><button type="submit">Continue to GitHub</button></form></main>' +
      '<script nonce="' + nonce + '">if (location.origin === document.querySelector("main").dataset.setupOrigin) {' +
      'document.querySelector("form").hidden = false;' +
      'document.getElementById("setup-origin-help").hidden = true;' +
      '}</script></html>',
      { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
        'X-Content-Type-Options': 'nosniff' } },
    );
  });
}

export function startGitHubAppSetup(request: Request) {
  return answer(async () => {
    const actor = await authenticateRequest(request);
    const config = requiredSetup();
    const fetchSite = request.headers.get('sec-fetch-site');
    // Match the browser's POST origin to the registered origin even behind a proxy.
    if (request.headers.get('origin') !== config.origin ||
        (fetchSite !== null && fetchSite !== 'same-origin')) {
      throw new GitHubAppError(`Start GitHub setup from the signed-in Soldeck page at ${config.origin}.`, 403);
    }
    const scope = setupScope(await request.formData());
    const { pool } = await getRuntime();
    await requireScope(githubAppInstallations(pool, actor), scope);
    const state = { actor: actor.actor, organizationId: actor.organizationId,
      ...scope, expiresAt: Date.now() + TTL_SECONDS * 1000, nonce: randomBytes(32).toString('base64url') };
    return redirect(`https://github.com/apps/${config.slug}/installations/new?state=${state.nonce}`, config, state);
  });
}

export function continueGitHubAppSetup(request: Request) {
  return answer(async () => {
    const actor = await authenticateRequest(request);
    const config = requiredSetup();
    const verified = readState(request, config, false, actor);
    if (!verified) throw new GitHubAppError('GitHub setup expired or did not match this session. Start again from Soldeck.', 403);
    // Before any redirect: the Environment or Service in the state may be in a project this account cannot reach.
    await requireScope(githubAppInstallations((await getRuntime()).pool, actor), verified.state);
    const params = new URL(request.url).searchParams;
    const installationId = params.get('installation_id');
    if (params.get('setup_action') === 'request') return setupReturn(config, verified.state, 'requested');
    if (!isGitHubId(installationId)) return setupReturn(config, verified.state, 'failed');

    const verifier = randomBytes(32).toString('base64url');
    const state = { ...verified.state, installationId, verifier, nonce: randomBytes(32).toString('base64url') };
    const authorizationUrl = new URL('https://github.com/login/oauth/authorize');
    authorizationUrl.search = new URLSearchParams({
      client_id: config.client.clientId, redirect_uri: `${config.origin}${API}/callback`, state: state.nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    return redirect(authorizationUrl.href, config, state);
  });
}

export function finishGitHubAppSetup(request: Request) {
  return answer(async () => {
    const actor = await authenticateRequest(request);
    const config = requiredSetup();
    const verified = readState(request, config, true, actor);
    if (!verified) throw new GitHubAppError('GitHub setup expired or did not match this session. Start again from Soldeck.', 403);
    const { state } = verified;
    const { pool } = await getRuntime();
    const installations = githubAppInstallations(pool, actor);
    // Before any redirect (a cancelled setup returns to the page of the Environment or Service in the state).
    await requireScope(installations, state);
    const code = new URL(request.url).searchParams.get('code');
    if (!code || !state.verifier || !state.installationId) return setupReturn(config, state, 'cancelled');

    try {
      const token = await config.client.exchangeCode(code, config.secret, `${config.origin}${API}/callback`, state.verifier);
      const installation = await config.client.verifyInstaller(state.installationId, token);
      await installations.bind(installation);
      return setupReturn(config, state, 'connected');
    } catch (error) {
      // A project the signed-in account cannot reach is answered like on every other route.
      if (error instanceof NotVisibleToAccountError) throw error;
      const result = error instanceof DeploymentConflict ? 'already-connected'
        : error instanceof GitHubAppError && error.status === 403 ? 'denied' : 'failed';
      return setupReturn(config, state, result);
    }
  });
}

export function githubAppPicker(request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const params = new URL(request.url).searchParams;
    const scope = setupScope(params);
    const { pool } = await getRuntime();
    // Only the installations the signed-in Google account connected itself are listed or used.
    const installations = githubAppInstallations(pool, actor);
    // Before anything is answered, also "GitHub is not set up": the Environment or Service must be one this account can see.
    await requireScope(installations, scope);
    const config = setupConfig();
    if (!config) return jsonNoStore({ available: false, installations: [] });
    const installationId = params.get('installationId');
    if (!installationId) {
      return jsonNoStore({ available: true, setupOrigin: config.origin, installations: await installations.list() });
    }

    const page = Number(params.get('page') ?? 1);
    const repositoryId = params.get('repositoryId');
    const repository = params.get('repository');
    if (!isGitHubId(installationId) || !Number.isSafeInteger(page) || page < 1) {
      throw new GitHubAppError('Choose a valid GitHub installation and page.', 400);
    }
    // Before GitHub is asked for repositories or branches.
    await installations.requireInstallation(installationId);
    if (repositoryId === null && repository === null) return jsonNoStore(await config.client.repositories(installationId, page));
    if (!isGitHubId(repositoryId) || !repository || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repository) ||
        /\/(?:\.|\.\.)$/.test(repository)) {
      throw new GitHubAppError('Choose a valid GitHub repository.', 400);
    }
    return jsonNoStore(await config.client.branches(installationId, repositoryId, repository, page));
  });
}
