import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GcpCredentialsError, isSignInRequiredError, quotaProjectFor, rememberQuotaProjectRefused, resetQuotaProjectMemory,
  QUOTA_REFUSAL_MEMORY_MS,
  SignInRequiredError, UserCredentials,
} from '../packages/gcp/src/gcp-user-credentials';

// Every test uses its own temporary folders: the developer's real Google sign-in is never read.
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'soldeck-adc-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

interface Sent { url: string; method: string; body: string; headers: Headers }
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

function google(options: { metadata?: boolean; tokenStatus?: number; tokenError?: string; idEmail?: string; tokenFailures?: number } = {}) {
  const sent: Sent[] = [];
  let minted = 0;
  let failures = options.tokenFailures ?? 0;
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    sent.push({ url, method: init.method ?? 'GET', body: String(init.body ?? ''), headers: new Headers(init.headers) });
    if (url.includes('/computeMetadata/')) {
      if (!options.metadata) throw new TypeError('connect ECONNREFUSED');
      if (url.endsWith('/email')) return new Response('vm@p.iam.gserviceaccount.com', { headers: { 'Metadata-Flavor': 'Google' } });
      if (url.endsWith('/token')) return Response.json({ access_token: `metadata-token-${++minted}`, expires_in: 3599 }, { headers: { 'Metadata-Flavor': 'Google' } });
      if (url.includes('/identity?audience=')) return new Response(jwt({ aud: 'https://svc.run.app', exp: 4102444800 }), { headers: { 'Metadata-Flavor': 'Google' } });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      if (options.tokenStatus) return Response.json({ error: options.tokenError }, { status: options.tokenStatus });
      // Google's token server, briefly failing (seen live: HTTP 500 internal_failure, fine 6 s later).
      if (failures > 0) {
        failures -= 1;
        return Response.json({ error: 'internal_failure', error_description: 'Internal Failure' }, { status: 500 });
      }
      minted += 1;
      return Response.json({
        access_token: `user-token-${minted}`, expires_in: 3599,
        id_token: jwt({ email: options.idEmail ?? 'you@example.com', aud: 'client-id', exp: 4102444800 }),
      });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  return { fetchImpl, sent, minted: () => minted };
}

const userFile = (extra: object = {}) => JSON.stringify({
  type: 'authorized_user', client_id: 'client-id', client_secret: 'client-secret', refresh_token: 'refresh-1', quota_project_id: 'qp', ...extra,
});

function creds(env: Record<string, string | undefined>, fetchImpl: typeof fetch, now?: () => number) {
  return new UserCredentials({
    env: { CLOUDSDK_CONFIG: join(dir, 'gcloud'), ...env }, fetchImpl, now, platform: 'linux', homeDir: dir, readRetry: { sleep: async () => {} },
  });
}

describe('Application Default Credentials order', () => {
  it('1. GOOGLE_APPLICATION_CREDENTIALS wins over the gcloud file', async () => {
    const explicit = join(dir, 'explicit.json');
    await writeFile(explicit, userFile({ refresh_token: 'explicit' }));
    await writeFile(join(dir, 'gcloud-file.json'), userFile());
    const { fetchImpl, sent } = google();
    const c = creds({ GOOGLE_APPLICATION_CREDENTIALS: explicit }, fetchImpl);
    expect(await c.getAccessToken()).toBe('user-token-1');
    expect(new URLSearchParams(sent[0].body).get('refresh_token')).toBe('explicit');
    expect(await c.describe()).toEqual({ source: 'environment_file', path: explicit, fileType: 'authorized_user', quotaProject: 'qp' });
  });

  it('2. the gcloud well-known file (CLOUDSDK_CONFIG, APPDATA on Windows, ~/.config elsewhere)', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'gcloud'));
    const file = join(dir, 'gcloud', 'application_default_credentials.json');
    await writeFile(file, userFile());
    const { fetchImpl, sent } = google();
    const c = creds({}, fetchImpl);
    expect(await c.getAccessToken()).toBe('user-token-1');
    expect(sent.map(s => s.url)).toEqual(['https://oauth2.googleapis.com/token']);
    expect(new URLSearchParams(sent[0].body).get('grant_type')).toBe('refresh_token');
    expect((await c.describe()).source).toBe('gcloud_file');

    expect(new UserCredentials({ env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, platform: 'win32' }).wellKnownFile())
      .toBe(join('C:\\Users\\me\\AppData\\Roaming', 'gcloud', 'application_default_credentials.json'));
    expect(new UserCredentials({ env: {}, platform: 'darwin', homeDir: '/home/me' }).wellKnownFile())
      .toBe(join('/home/me', '.config', 'gcloud', 'application_default_credentials.json'));
  });

  it('3. the metadata server, when there is no file', async () => {
    const { fetchImpl, sent } = google({ metadata: true });
    const c = creds({ GCE_METADATA_HOST: 'metadata.test' }, fetchImpl);
    expect(await c.getAccessToken()).toBe('metadata-token-1');
    expect(sent.every(s => s.url.startsWith('http://metadata.test/') && s.headers.get('Metadata-Flavor') === 'Google')).toBe(true);
    expect(await c.signedInAccount()).toBe('vm@p.iam.gserviceaccount.com');
    expect(await c.describe()).toEqual({ source: 'metadata_server', path: null, fileType: null, quotaProject: null });
    expect(await c.getIdToken('https://svc.run.app')).toContain('.');
  });

  it('nothing found: a sign-in error in plain words, no gcloud command, and the metadata answer is reused for a minute', async () => {
    let now = 1_000_000;
    const { fetchImpl, sent } = google();
    const c = creds({ GCE_METADATA_HOST: '169.254.169.254' }, fetchImpl, () => now);
    const error = await c.getAccessToken().catch(e => e);
    expect(error).toBeInstanceOf(SignInRequiredError);
    expect(error).toBeInstanceOf(GcpCredentialsError);
    expect(isSignInRequiredError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'sign_in_required', status: 401, name: 'GcpCredentialsError' });
    expect(error.message).toBe('Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".');
    expect(error.message).not.toMatch(/gcloud auth/);
    expect(await c.signedInAccount()).toBeNull();
    expect((await c.describe()).source).toBe('none');
    expect(sent.filter(s => s.url.includes('computeMetadata'))).toHaveLength(1);
    now += 61_000;
    await c.getAccessToken().catch(() => undefined);
    expect(sent.filter(s => s.url.includes('computeMetadata'))).toHaveLength(2);
  });

  it('off GCE (no GCE_METADATA_HOST and non-GCE machine): never probes the metadata server over the network', async () => {
    const { fetchImpl, sent } = google({ metadata: true });
    const c = new UserCredentials({
      env: { CLOUDSDK_CONFIG: join(dir, 'gcloud') },
      fetchImpl,
      platform: 'linux',
      homeDir: dir,
      detectGce: async () => false,
    });
    await expect(c.getAccessToken()).rejects.toBeInstanceOf(SignInRequiredError);
    expect(await c.signedInAccount()).toBeNull();
    expect((await c.describe()).source).toBe('none');
    expect(sent).toHaveLength(0);
  });

  it('on GCE with no GCE_METADATA_HOST: calls link-local 169.254.169.254 directly, never DNS metadata.google.internal', async () => {
    const { fetchImpl, sent } = google({ metadata: true });
    const c = new UserCredentials({
      env: { CLOUDSDK_CONFIG: join(dir, 'gcloud') },
      fetchImpl,
      platform: 'linux',
      homeDir: dir,
      detectGce: async () => true,
    });
    expect(await c.getAccessToken()).toBe('metadata-token-1');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(s => s.url.startsWith('http://169.254.169.254/computeMetadata/'))).toBe(true);
    expect(sent.some(s => s.url.includes('metadata.google.internal'))).toBe(false);
  });

  it('GOOGLE_APPLICATION_CREDENTIALS pointing nowhere says so (no fallback to another identity)', async () => {
    const { fetchImpl } = google({ metadata: true });
    const error = await creds({ GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'missing.json') }, fetchImpl).getAccessToken().catch(e => e);
    expect(error).toBeInstanceOf(GcpCredentialsError);
    expect(error.message).toContain('GOOGLE_APPLICATION_CREDENTIALS points to');
    expect(error.message).toContain('which does not exist');
  });
});

describe('failure messages', () => {
  it.each(['invalid_grant', 'invalid_rapt'])('%s means the sign-in expired or was revoked', async code => {
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const { fetchImpl } = google({ tokenStatus: 400, tokenError: code });
    const error = await creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, fetchImpl).getAccessToken().catch(e => e);
    expect(error).toBeInstanceOf(SignInRequiredError);
    expect(error.message).toBe('Your Google sign-in has expired or was revoked. Open Soldeck and click "Sign in with Google" again.');
  });

  it('an unsupported credential type names the type', async () => {
    const file = join(dir, 'adc.json');
    await writeFile(file, JSON.stringify({ type: 'external_account', audience: 'x' }));
    const error = await creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, google().fetchImpl).getAccessToken().catch(e => e);
    expect(error).toBeInstanceOf(GcpCredentialsError);
    expect(error).not.toBeInstanceOf(SignInRequiredError);
    expect(error.message).toContain('its type is "external_account"');
  });

  it('a Google outage is not a sign-in problem', async () => {
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const error = await creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, google({ tokenStatus: 503 }).fetchImpl).getAccessToken().catch(e => e);
    expect(error).toBeInstanceOf(GcpCredentialsError);
    expect(isSignInRequiredError(error)).toBe(false);
    expect(error.status).toBe(503);
  });

  it('a token refresh that Google answers 500 or 429 is tried again, as a read is', async () => {
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const g = google({ tokenFailures: 2 });
    expect(await creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, g.fetchImpl).getAccessToken()).toBe('user-token-1');
    expect(g.sent.filter(entry => entry.url === 'https://oauth2.googleapis.com/token')).toHaveLength(3);
    // A refusal is answered at once.
    const refused = google({ tokenStatus: 400, tokenError: 'invalid_grant' });
    await expect(creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, refused.fetchImpl).getAccessToken()).rejects.toBeInstanceOf(SignInRequiredError);
    expect(refused.sent.filter(entry => entry.url === 'https://oauth2.googleapis.com/token')).toHaveLength(1);
  });
});

describe('token cache', () => {
  it('caches in memory, shares one refresh between concurrent callers, and refreshes 5 minutes before expiry', async () => {
    let now = 0;
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const g = google();
    const c = creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, g.fetchImpl, () => now);
    expect(await Promise.all([c.getAccessToken(), c.getAccessToken(), c.getAccessToken()])).toEqual(['user-token-1', 'user-token-1', 'user-token-1']);
    expect(g.minted()).toBe(1);
    now = 3599_000 - 6 * 60_000;
    expect(await c.getAccessToken()).toBe('user-token-1');
    now = 3599_000 - 4 * 60_000;
    expect(await c.getAccessToken()).toBe('user-token-2');
    // A long OpenTofu run asks for a token that lasts: a younger one than that is replaced.
    now += 20 * 60_000;
    expect(await c.getAccessToken({ minValidityMs: 45 * 60_000 })).toBe('user-token-3');
  });

  it('is dropped when the credential file changes (another account signed in)', async () => {
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const g = google();
    const c = creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, g.fetchImpl);
    expect(await c.getAccessToken()).toBe('user-token-1');
    expect(await c.signedInAccount()).toBe('you@example.com');
    await writeFile(file, userFile({ refresh_token: 'another-account-refresh-token' }));
    expect(await c.getAccessToken()).toBe('user-token-2');
    expect(new URLSearchParams(g.sent.at(-1)!.body).get('refresh_token')).toBe('another-account-refresh-token');
  });

  it('is dropped on invalidate (after a 401) and on forceRefresh', async () => {
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const g = google();
    const c = creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, g.fetchImpl);
    await c.getAccessToken();
    c.invalidate();
    expect(await c.getAccessToken()).toBe('user-token-2');
    expect(await c.getAccessToken({ forceRefresh: true })).toBe('user-token-3');
  });

  it('the signed-in email comes from the sign-in itself; the identity token is the refresh grant one', async () => {
    const file = join(dir, 'adc.json');
    await writeFile(file, userFile());
    const g = google({ idEmail: 'person@example.com' });
    const c = creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, g.fetchImpl);
    expect(await c.signedInAccount()).toBe('person@example.com');
    const id = await c.getIdToken('https://svc.run.app');
    expect(JSON.parse(Buffer.from(id.split('.')[1], 'base64url').toString())).toMatchObject({ email: 'person@example.com' });
  });
});

describe('service account key files', () => {
  it('signs an RS256 assertion locally (no private key leaves the machine)', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const file = join(dir, 'sa.json');
    await writeFile(file, JSON.stringify({
      type: 'service_account', client_email: 'robot@p.iam.gserviceaccount.com', private_key_id: 'k1',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }));
    let assertion = '';
    const fetchImpl = (async (_url: RequestInfo | URL, init: RequestInit = {}) => {
      const body = new URLSearchParams(String(init.body));
      expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      assertion = body.get('assertion')!;
      return Response.json({ access_token: 'sa-token', expires_in: 3600 });
    }) as typeof fetch;
    const c = creds({ GOOGLE_APPLICATION_CREDENTIALS: file }, fetchImpl);
    expect(await c.getAccessToken()).toBe('sa-token');
    const [header, claims, signature] = assertion.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, signature, 'base64url')).toBe(true);
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: 'robot@p.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/cloud-platform',
    });
    expect(await c.signedInAccount()).toBe('robot@p.iam.gserviceaccount.com');
    expect(assertion).not.toContain('PRIVATE KEY');
  });
});

describe('quota project policy', () => {
  afterEach(() => resetQuotaProjectMemory());

  it('bills the target project, never the ADC file one, and stops after Google refuses it', () => {
    expect(quotaProjectFor('target-project')).toBe('target-project');
    expect(quotaProjectFor(null)).toBeNull();
    rememberQuotaProjectRefused('target-project');
    expect(quotaProjectFor('target-project')).toBeNull();
    expect(quotaProjectFor('other-project')).toBe('other-project');
  });

  it('forgets a refusal after a few minutes, so a role granted since is used without a restart', () => {
    const now = Date.UTC(2026, 11, 15, 10, 0, 0);
    rememberQuotaProjectRefused('target-project', now);
    expect(quotaProjectFor('target-project', now + QUOTA_REFUSAL_MEMORY_MS - 1)).toBeNull();
    expect(quotaProjectFor('target-project', now + QUOTA_REFUSAL_MEMORY_MS)).toBe('target-project');
  });

  it('forgets every refusal when the sign-in changes', () => {
    rememberQuotaProjectRefused('target-project');
    new UserCredentials().invalidate();
    expect(quotaProjectFor('target-project')).toBe('target-project');
  });
});
