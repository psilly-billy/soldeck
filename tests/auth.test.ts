import { afterEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import {
  assertLocalOnlyConfiguration,
  assertLocalRequest,
  assertRequestIsNotCrossSite,
  AuthConfigurationError,
  authenticateRequest,
  authErrorResponse,
  authorizeRequest,
} from '../apps/web/src/auth';
import * as sessionRoute from '../apps/web/src/app/api/auth/session/route';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { accessCookie, pretendFrontCheck } from './access-cookie';

afterEach(() => {
  vi.unstubAllEnvs();
  setGoogleSessionDependencies(null);
});

const SIGNED_IN = 'you@example.com';
const LOCAL_ENV: NodeJS.ProcessEnv = { NODE_ENV: 'test', SOLDECK_LOCAL_BIND_ADDRESS: '127.0.0.1' };
const ORIGIN = 'http://127.0.0.1:3000';

function signOut() {
  setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });
}

/** Every setting an older Soldeck read to let another machine in, or to pick who a caller is. */
const REMOVED_SETTINGS = {
  SOLDECK_AUTH_MODE: 'token',
  SOLDECK_OPERATOR_TOKENS: JSON.stringify([{
    tokenDigest: 'a'.repeat(64), actor: 'old@example.com', role: 'admin',
    organizationId: '11111111-1111-4111-8111-111111111111',
  }]),
  SOLDECK_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
  SOLDECK_OIDC_GOOGLE_CLIENT_ID: 'client-id',
  SOLDECK_OIDC_GOOGLE_CLIENT_SECRET: 'client-secret',
  SOLDECK_OIDC_IDENTITIES: '[]',
  SOLDECK_PUBLIC_ORIGIN: 'https://soldeck.example.com',
  SOLDECK_ORGANIZATION_ID: '22222222-2222-4222-8222-222222222222',
  SOLDECK_WEBHOOK_ORGANIZATION_ID: '22222222-2222-4222-8222-222222222222',
  SOLDECK_ORG_ALLOWED_PROJECTS: 'some-project',
};

describe('Soldeck serves this computer only', () => {
  test('a request from this computer acts as the signed-in Google account', async () => {
    const actor = await authorizeRequest(
      new Request(`${ORIGIN}/api/applications`, { headers: { host: '127.0.0.1:3000' } }), LOCAL_ENV,
    );
    expect(actor).toEqual({ actor: SIGNED_IN, googleEmail: SIGNED_IN, organizationId: DEFAULT_ORGANIZATION_ID });
    for (const host of ['localhost:3000', '[::1]:3000', '127.0.0.1']) {
      expect(() => assertLocalRequest(new Request(`${ORIGIN}/api/applications`, { headers: { host } }), LOCAL_ENV)).not.toThrow();
    }
  });

  test('a request whose Host is not this computer is refused', async () => {
    for (const host of ['soldeck.example.com', '10.1.2.3:3000', '192.168.1.20:3000', 'attacker.example:3000', '127.0.0.1.attacker.example']) {
      const request = new Request(`${ORIGIN}/api/applications`, { headers: { host } });
      await expect(authorizeRequest(request, LOCAL_ENV), host).rejects.toMatchObject({ name: 'AuthorizationError', status: 403 });
      await expect(authenticateRequest(request, LOCAL_ENV), host).rejects.toMatchObject({ status: 403 });
    }
  });

  test('forwarding headers cannot make another machine look local', async () => {
    const request = new Request(`${ORIGIN}/api/applications`, {
      headers: {
        host: 'soldeck.example.com',
        'x-forwarded-host': '127.0.0.1:3000',
        'x-forwarded-for': '127.0.0.1',
        forwarded: 'for=127.0.0.1;host=localhost',
      },
    });
    await expect(authorizeRequest(request, LOCAL_ENV)).rejects.toMatchObject({ status: 403 });
  });

  test('a server without its request check, or a bind address beyond this computer, is refused whatever the request says', async () => {
    const request = new Request(`${ORIGIN}/api/applications`, {
      headers: { host: 'localhost:3000', 'x-forwarded-host': '127.0.0.1:3000', 'x-forwarded-for': '127.0.0.1' },
    });
    for (const env of [
      // A production or development server in this process (it has no check in front of it).
      { NODE_ENV: 'production', SOLDECK_LOCAL_BIND_ADDRESS: '127.0.0.1' },
      { NODE_ENV: 'staging' },
      { NODE_ENV: 'test', SOLDECK_LOCAL_BIND_ADDRESS: '0.0.0.0' },
      { NODE_ENV: 'development', SOLDECK_LOCAL_BIND_ADDRESS: '0.0.0.0' },
      { NODE_ENV: 'development', SOLDECK_LOCAL_BIND_ADDRESS: '10.1.2.3' },
      { NODE_ENV: 'development', SOLDECK_LOCAL_BIND_ADDRESS: '::' },
    ] as NodeJS.ProcessEnv[]) {
      expect(() => assertLocalOnlyConfiguration(env)).toThrow(AuthConfigurationError);
      const error = await authorizeRequest(request, env).catch(caught => caught);
      expect(error).toBeInstanceOf(AuthConfigurationError);
      expect(authErrorResponse(error)?.status).toBe(503);
    }
    // A development server counts as this computer only when the check in front of it is in place (tests/front-check.test.ts).
    expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toThrow(AuthConfigurationError);
    const undo = pretendFrontCheck();
    try {
      for (const env of [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'test', SOLDECK_LOCAL_BIND_ADDRESS: '::1' }, { SOLDECK_LOCAL_BIND_ADDRESS: 'localhost' }] as NodeJS.ProcessEnv[]) {
        expect(() => assertLocalOnlyConfiguration(env)).not.toThrow();
      }
      // The production build `pnpm start` serves is this computer only on the same terms: what counts is where it listens.
      expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'production', SOLDECK_LOCAL_BIND_ADDRESS: '127.0.0.1' } as NodeJS.ProcessEnv)).not.toThrow();
      for (const address of ['0.0.0.0', '::', '192.168.1.20']) {
        expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'production', SOLDECK_LOCAL_BIND_ADDRESS: address } as NodeJS.ProcessEnv)).toThrow(AuthConfigurationError);
      }
    } finally {
      undo();
    }
  });

  test('no removed setting lets another machine in or changes who the caller is', async () => {
    const env: NodeJS.ProcessEnv = { ...LOCAL_ENV, ...REMOVED_SETTINGS };
    const remote = new Request('https://soldeck.example.com/api/applications', {
      headers: { host: 'soldeck.example.com', authorization: 'Bearer anything', cookie: 'soldeck_session=anything' },
    });
    await expect(authorizeRequest(remote, env)).rejects.toMatchObject({ status: 403 });

    // On this computer the old settings change nothing: same account, the one fixed organization.
    const local = new Request(`${ORIGIN}/api/applications`, {
      method: 'POST', headers: { host: '127.0.0.1:3000', authorization: 'Bearer anything', origin: ORIGIN },
    });
    expect(await authorizeRequest(local, env)).toEqual({
      actor: SIGNED_IN, googleEmail: SIGNED_IN, organizationId: DEFAULT_ORGANIZATION_ID,
    });
  });

  test('an Authorization header or a cookie does not stand in for the Google sign-in', async () => {
    signOut();
    const request = new Request(`${ORIGIN}/api/applications`, {
      headers: { host: '127.0.0.1:3000', authorization: 'Bearer anything', cookie: 'soldeck_session=anything' },
    });
    const error = await authorizeRequest(request, { ...LOCAL_ENV, ...REMOVED_SETTINGS }).catch(caught => caught);
    expect(error).toMatchObject({ name: 'SignInRequiredError' });
    const response = authErrorResponse(error);
    expect(response?.status).toBe(401);
    expect(response?.headers.get('www-authenticate')).toBeNull();
    expect(await response?.json()).toMatchObject({ code: 'sign_in_required' });
  });
});

describe('A page on another site cannot act as the signed-in account', () => {
  const mutation = (headers: Record<string, string>, method = 'POST') =>
    new Request(`${ORIGIN}/api/applications`, { method, headers: { host: '127.0.0.1:3000', ...headers } });

  test('a request from another origin is refused, whatever its method', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'GET', 'HEAD', 'OPTIONS']) {
      for (const headers of [
        { origin: 'https://attacker.example' },
        { origin: 'http://attacker.example:3000' },
        { origin: 'null' },
        // Another program on this computer, served from another port.
        { origin: 'http://127.0.0.1:8080' },
        { origin: 'http://localhost:5173' },
        // The same port under the other loopback name is another origin: another program may answer there.
        { origin: 'http://localhost:3000' },
        { origin: 'http://127.0.0.1:3000/' },
        { origin: 'http://127.0.0.1:3000/path' },
        { origin: 'http://user@127.0.0.1:3000' },
        { origin: 'http://127.0.0.1' },
        { origin: 'file://' },
        { origin: 'https://127.0.0.1:3000' },
        { 'sec-fetch-site': 'cross-site' },
        { 'sec-fetch-site': 'same-site' },
        { origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
      ] as Record<string, string>[]) {
        await expect(authorizeRequest(mutation(headers, method), LOCAL_ENV), `${method} ${JSON.stringify(headers)}`)
          .rejects.toMatchObject({ name: 'AuthorizationError', status: 403, message: 'Cross-site request rejected.' });
      }
    }
  });

  test('the same origin and command-line clients are accepted', async () => {
    for (const headers of [
      { origin: ORIGIN },
      { origin: 'HTTP://127.0.0.1:3000' },
      { origin: 'http://localhost:3000', host: 'localhost:3000' },
      { origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      { 'sec-fetch-site': 'none' },
      {},
    ] as Record<string, string>[]) {
      expect(await authorizeRequest(mutation(headers), LOCAL_ENV), JSON.stringify(headers)).toMatchObject({ actor: SIGNED_IN });
    }
  });

  test('a read another page started is refused too: nothing is done as the signed-in account for another page', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(() => assertRequestIsNotCrossSite(mutation({ origin: 'https://attacker.example' }, method))).toThrow('Cross-site request rejected.');
      expect(() => assertRequestIsNotCrossSite(mutation({ 'sec-fetch-site': 'same-site' }, method))).toThrow('Cross-site request rejected.');
      expect(() => assertRequestIsNotCrossSite(mutation({ origin: ORIGIN, 'sec-fetch-site': 'same-origin' }, method))).not.toThrow();
      expect(() => assertRequestIsNotCrossSite(mutation({}, method))).not.toThrow();
    }
    const read = new Request(`${ORIGIN}/api/applications`, { headers: { origin: 'https://attacker.example', host: '127.0.0.1:3000' } });
    await expect(authorizeRequest(read, LOCAL_ENV)).rejects.toMatchObject({ name: 'AuthorizationError', status: 403 });
  });

  test('the session routes refuse another site and a Host that is not this computer', async () => {
    const crossSignOut = await sessionRoute.DELETE(new Request(`${ORIGIN}/api/auth/session`, {
      method: 'DELETE', headers: { host: '127.0.0.1:3000', origin: 'https://attacker.example', cookie: accessCookie() },
    }));
    expect(crossSignOut.status).toBe(403);

    const crossContinue = await sessionRoute.POST(new Request(`${ORIGIN}/api/auth/session`, {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', origin: 'https://attacker.example', 'content-type': 'application/json', cookie: accessCookie() },
      body: JSON.stringify({ action: 'continue' }),
    }));
    expect(crossContinue.status).toBe(403);

    // The Host is checked before the access key: these requests carry no cookie.
    for (const handler of [sessionRoute.GET, sessionRoute.DELETE]) {
      const response = await handler(new Request('http://soldeck.example.com/api/auth/session', {
        method: handler === sessionRoute.GET ? 'GET' : 'DELETE', headers: { host: 'soldeck.example.com' },
      }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.' });
    }
  });

  test('the session route no longer accepts an operator token', async () => {
    const response = await sessionRoute.POST(new Request(`${ORIGIN}/api/auth/session`, {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', origin: ORIGIN, 'content-type': 'application/json', cookie: accessCookie() },
      body: JSON.stringify({ token: 'tok-anything' }),
    }));
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  test('POST /api/auth/session caps streamed bytes without Content-Length', async () => {
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"account":"' + 'x'.repeat(4096)));
        controller.enqueue(encoder.encode('x'.repeat(4096) + '"}'));
      },
      cancel,
    });
    const request = new Request('http://localhost/api/auth/session', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: accessCookie() }, body, duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    expect(request.headers.has('content-length')).toBe(false);
    expect((await sessionRoute.POST(request)).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
