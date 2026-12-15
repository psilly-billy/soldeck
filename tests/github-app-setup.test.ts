import { generateKeyPairSync, verify } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  continueGitHubAppSetup, finishGitHubAppSetup, githubAppPicker, githubAppSetupPage, startGitHubAppSetup,
} from '../apps/web/src/github-app-api';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { parseDeploymentSource } from '../packages/core/src';
import { GitHubAppClient } from '../packages/core/src/github-app';
import { GITHUB_APP_NOT_SET_UP } from '../apps/web/src/components/services/github-app-setup';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../apps/web/src/runtime', () => ({ getRuntime: async () => ({ pool: { query } }) }));

const origin = 'http://127.0.0.1:3000';
const serviceId = 'a6af0df3-d6e9-458f-a506-da26f0fc7bf6';
const environmentId = '57280f26-6199-40ee-a1ec-fe9c9fd705af';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
const installation = { id: 42, account: { id: 99, login: 'octocat', type: 'User' }, suspended_at: null };
const repository = { id: 51, full_name: 'octocat/build', private: true, default_branch: 'main' };

function cookie(response: Response) {
  return response.headers.get('set-cookie')!.split(';')[0];
}

function state(response: Response) {
  return new URL(response.headers.get('location')!).searchParams.get('state')!;
}

function startRequest(requestOrigin = origin) {
  return new Request(`${origin}/api/github/app/start`, {
    method: 'POST', headers: { origin: requestOrigin }, body: new URLSearchParams({ serviceId }),
  });
}

function installCallback(start: Response, nonce = state(start)) {
  return new Request(`${origin}/api/github/app/setup?installation_id=42&state=${nonce}`, { headers: { cookie: cookie(start) } });
}

function oauthCallback(setup: Response, nonce = state(setup)) {
  return new Request(`${origin}/api/github/app/callback?code=temporary&state=${nonce}`, { headers: { cookie: cookie(setup) } });
}

describe('GitHub App installation and selection', () => {
  beforeEach(() => {
    vi.stubEnv('SOLDECK_GITHUB_APP_BASE_URL', origin);
    vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', 'soldeck-test');
    vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_ID', 'Iv1.client');
    vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_SECRET', 'app-client-secret');
    vi.stubEnv('SOLDECK_GITHUB_APP_PRIVATE_KEY', pem);
    // Every lookup finds its row, in a project the signed-in account can reach.
    query.mockReset().mockResolvedValue({ rows: [{ cloudTargetId: null }], rowCount: 1 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('binds only after matching browser state, exchanging a PKCE code and verifying GitHub account ownership', async () => {
    const github = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (String(url).includes('/login/oauth/access_token')) {
        const form = options?.body as URLSearchParams;
        expect(form.get('code')).toBe('temporary');
        expect(form.get('code_verifier')).toMatch(/^[\w-]{43}$/);
        return Response.json({ access_token: 'github-user' });
      }
      if (String(url).endsWith('/app/installations/42')) {
        const token = new Headers(options?.headers).get('authorization')!.slice('Bearer '.length);
        const [header, payload, signature] = token.split('.');
        expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
        expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({ iss: 'Iv1.client' });
        return Response.json(installation);
      }
      if (String(url).endsWith('/user')) return Response.json({ id: 99, login: 'octocat' });
      if (String(url).includes('/user/installations')) return Response.json({ installations: [installation] });
      throw new Error('Unexpected GitHub request');
    });

    const page = await githubAppSetupPage(new Request(`${origin}/api/github/app/start?serviceId=${serviceId}`));
    expect(await page.text()).toContain('method="post" action="/api/github/app/start"');
    expect(page.headers.get('set-cookie')).toBeNull();
    expect((await startGitHubAppSetup(startRequest('https://other.example'))).status).toBe(403);
    const started = await startGitHubAppSetup(startRequest());
    expect(started.status).toBe(303);
    expect(started.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Lax');
    expect((await continueGitHubAppSetup(installCallback(started, 'different-state'))).status).toBe(403);
    const consent = await continueGitHubAppSetup(installCallback(started));
    expect(new URL(consent.headers.get('location')!).searchParams.get('code_challenge_method')).toBe('S256');
    expect((await finishGitHubAppSetup(oauthCallback(consent, 'different-state'))).status).toBe(403);
    expect(github).not.toHaveBeenCalled();
    const verified = await finishGitHubAppSetup(oauthCallback(consent));
    expect(verified.headers.get('location')).toBe(`${origin}/services/managed/${serviceId}?githubSetup=connected`);
    expect(verified.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(query.mock.calls.find(([sql]) => sql.includes('INSERT INTO github_app_installations'))?.[1])
      .toEqual(['42', DEFAULT_ORGANIZATION_ID, '99', 'octocat', 'you@example.com', 'octocat', 'you@example.com']);
    // The same statement gives the signed-in Google account its own connection to the installation.
    expect(query.mock.calls.find(([sql]) => sql.includes('INSERT INTO github_app_installations'))?.[0])
      .toContain('INSERT INTO github_app_connections');
  });

  it('two Soldecks on one computer setting up GitHub at once keep their own setup cookie in one cookie jar', async () => {
    // A browser keeps cookies per host name and ignores the port: one jar for 127.0.0.1:3000 and :3001.
    const jar = new Map<string, string>();
    const store = (response: Response) => {
      const [name, ...value] = cookie(response)!.split('=');
      jar.set(name!, value.join('='));
    };
    const header = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const other = 'http://127.0.0.1:3001';
    const asSoldeckOn = (address: string, secret: string) => {
      vi.stubEnv('SOLDECK_GITHUB_APP_BASE_URL', address);
      vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_SECRET', secret);
    };
    // The first Soldeck starts a setup, then the second one starts its own.
    const first = await startGitHubAppSetup(startRequest());
    store(first);
    asSoldeckOn(other, 'other-client-secret');
    const second = await startGitHubAppSetup(new Request(`${other}/api/github/app/start`, {
      method: 'POST', headers: { origin: other }, body: new URLSearchParams({ serviceId }),
    }));
    expect(second.status).toBe(303);
    store(second);
    expect(jar.size).toBe(2);
    // GitHub sends the browser back to the first one: its setup is still there.
    asSoldeckOn(origin, 'app-client-secret');
    const back = await continueGitHubAppSetup(new Request(`${origin}/api/github/app/setup?installation_id=42&state=${state(first)}`,
      { headers: { cookie: header() } }));
    expect(back.status).toBe(303);
    expect(new URL(back.headers.get('location')!).searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('shows the setup instructions only on this computer, and never repeats a name the request brought', async () => {
    const loopback = 'http://127.0.0.1:3000';
    const phone = 'https://soldeck.tailnet.ts.net:10000';
    vi.stubEnv('SOLDECK_GITHUB_APP_BASE_URL', loopback);
    // Another site's name pointed at this computer is refused like on every other route.
    const foreign = await githubAppSetupPage(new Request(`${loopback}/api/github/app/start?serviceId=${serviceId}`, {
      headers: { host: 'untrusted.example', 'x-forwarded-host': 'untrusted.example' },
    }));
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).not.toContain('untrusted.example');
    const response = await githubAppSetupPage(new Request(`${loopback}/api/github/app/start?serviceId=${serviceId}`, {
      headers: { host: '127.0.0.1:3000', 'x-forwarded-host': 'untrusted.example' },
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    const page = await response.text();
    expect(page).toContain('On the computer running Soldeck, open <code>' + loopback + '</code>');
    expect(page).not.toContain('untrusted.example');
    const [, scriptNonce, script] = page.match(/<script nonce="([^"]+)">([^<]+)<\/script>/)!;
    expect(response.headers.get('content-security-policy')).toContain(`script-src 'nonce-${scriptNonce}'`);
    for (const browserOrigin of [phone, loopback]) {
      const form = { hidden: true };
      const help = { hidden: false };
      runInNewContext(script, {
        location: { origin: browserOrigin },
        document: {
          querySelector: (selector: string) => selector === 'form' ? form : { dataset: { setupOrigin: loopback } },
          getElementById: () => help,
        },
      });
      expect(form.hidden).toBe(browserOrigin === phone);
      expect(help.hidden).toBe(browserOrigin === loopback);
    }
  });

  it('refuses setup that reaches Soldeck through another address, even one registered with GitHub', async () => {
    const tailnet = 'https://soldeck.tailnet.ts.net:10000';
    const upstream = 'http://127.0.0.1:3000';
    vi.stubEnv('SOLDECK_GITHUB_APP_BASE_URL', tailnet);
    const proxied = await startGitHubAppSetup(new Request(`${upstream}/api/github/app/start`, {
      method: 'POST',
      headers: { origin: tailnet, 'sec-fetch-site': 'same-origin', host: 'soldeck.tailnet.ts.net:10000' },
      body: new URLSearchParams({ serviceId }),
    }));
    expect(proxied.status).toBe(403);
    expect(proxied.headers.get('set-cookie')).toBeNull();
    const picker = await githubAppPicker(new Request(`${upstream}/api/github/app/picker?serviceId=${serviceId}`, {
      headers: { host: 'soldeck.tailnet.ts.net:10000' },
    }));
    expect(picker.status).toBe(403);
  });

  it('rejects linking an installation merely visible to someone who does not own its account', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).includes('/login/oauth/access_token')) return Response.json({ access_token: 'github-user' });
      if (String(url).endsWith('/app/installations/42')) return Response.json(installation);
      if (String(url).endsWith('/user')) return Response.json({ id: 123, login: 'collaborator' });
      return Response.json({ installations: [installation] });
    });
    const started = await startGitHubAppSetup(startRequest());
    const consent = await continueGitHubAppSetup(installCallback(started));
    const rejected = await finishGitHubAppSetup(oauthCallback(consent));
    expect(rejected.headers.get('location')).toContain('githubSetup=denied');
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO github_app_installations'))).toBe(false);
  });

  it('does not query GitHub for an installation the signed-in account has no connection to', async () => {
    const github = vi.spyOn(globalThis, 'fetch');
    query.mockResolvedValueOnce({ rows: [{ cloudTargetId: null }], rowCount: 1 }).mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const response = await githubAppPicker(new Request(`${origin}/api/github/app/picker?serviceId=${serviceId}&installationId=42`));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'GitHub App installation not found.' });
    expect(github).not.toHaveBeenCalled();
    // The lookup is by organization, installation and the signed-in Google account.
    expect(query.mock.lastCall?.[0]).toContain('FROM github_app_connections');
    expect(query.mock.lastCall?.[1]).toEqual([DEFAULT_ORGANIZATION_ID, '42', 'you@example.com']);
  });

  it('returns to repository import after GitHub setup when no Service exists', async () => {
    const github = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).includes('/login/oauth/access_token')) return Response.json({ access_token: 'github-user' });
      if (String(url).endsWith('/app/installations/42')) return Response.json(installation);
      if (String(url).endsWith('/user')) return Response.json({ id: 99, login: 'octocat' });
      return Response.json({ installations: [installation] });
    });
    query.mockImplementation(async (sql: string) => sql.includes('FROM environments')
      ? { rows: [{ cloudTargetId: null }], rowCount: 1 }
      : { rowCount: 1 });

    const entry = await githubAppSetupPage(new Request(`${origin}/api/github/app/start?environmentId=${environmentId}`));
    expect(await entry.text()).toContain(`name="environmentId" value="${environmentId}"`);

    const started = await startGitHubAppSetup(new Request(`${origin}/api/github/app/start`, {
      method: 'POST', headers: { origin }, body: new URLSearchParams({ environmentId }),
    }));
    const consent = await continueGitHubAppSetup(installCallback(started));
    const result = await finishGitHubAppSetup(oauthCallback(consent));
    expect(result.headers.get('location')).toBe(`${origin}/environments/${environmentId}/github-deploy?githubSetup=connected`);
    expect(github).toHaveBeenCalled();
    expect(query.mock.calls.filter(([sql]) => sql.includes('FROM environments')).map(([, params]) => params))
      // Each of the four steps (the page, the start, GitHub's two returns) checks the Environment before it answers.
      .toEqual(Array(4).fill([DEFAULT_ORGANIZATION_ID, environmentId]));
    expect(query.mock.calls.some(([sql]) => sql.includes('FROM managed_resources'))).toBe(false);
  });

  it('without a GitHub App says what is missing and where the guide is, not a settings page that does not exist', async () => {
    vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', '');
    const response = await startGitHubAppSetup(startRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: GITHUB_APP_NOT_SET_UP });
    expect(GITHUB_APP_NOT_SET_UP).toContain('docs/github-app.md');
    const picker = await githubAppPicker(new Request(`${origin}/api/github/app/picker?environmentId=${environmentId}`));
    expect(await picker.json()).toEqual({ available: false, installations: [] });
  });

  it('does not list or query GitHub installations for an Environment outside the tenant', async () => {
    const github = vi.spyOn(globalThis, 'fetch');
    query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const response = await githubAppPicker(new Request(`${origin}/api/github/app/picker?environmentId=${environmentId}&installationId=42`));
    expect(response.status).toBe(404);
    expect(query.mock.calls).toHaveLength(1);
    expect(query.mock.lastCall?.[1]).toEqual([DEFAULT_ORGANIZATION_ID, environmentId]);
    expect(github).not.toHaveBeenCalled();
  });

  it('uses repository-scoped read access and validates the immutable repository ID before resolving a branch', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ token: 'short-lived' }))
      .mockResolvedValueOnce(Response.json(repository))
      .mockResolvedValueOnce(Response.json({ name: 'release/main', commit: { sha: 'a'.repeat(40) } }));
    const client = new GitHubAppClient('Iv1.client', pem, request);
    await expect(client.branch('42', '51', repository.full_name, 'release/main'))
      .resolves.toEqual({ name: 'release/main', commitSha: 'a'.repeat(40) });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      repository_ids: [51], permissions: { contents: 'read', metadata: 'read' },
    });
    expect(request.mock.calls[2][0]).toBe('https://api.github.com/repos/octocat/build/branches/release%2Fmain');
    expect(new Headers(request.mock.calls[2][1]?.headers).get('authorization')).toBe('Bearer short-lived');

    request.mockResolvedValueOnce(Response.json({ token: 'short-lived' }))
      .mockResolvedValueOnce(Response.json({ ...repository, full_name: 'different/build' }));
    await expect(client.branch('42', '51', repository.full_name, 'release/main')).rejects.toThrow('repository moved or changed');
    expect(request).toHaveBeenCalledTimes(5);

    expect(() => parseDeploymentSource({
      sourceType: 'git_cloud_build', repo: 'octocat/build', branch: 'main', buildStrategy: 'dockerfile', githubRepositoryId: '51',
    })).toThrow('connected GitHub App installation');
  });
});
