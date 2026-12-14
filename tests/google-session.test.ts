import { afterEach, expect, test, vi } from 'vitest';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { SignInRequiredError } from '../packages/core/src/actor';
import { authErrorResponse, authorizeRequest } from '../apps/web/src/auth';
import {
  confirmGoogleAccount, createMemoryGoogleSessionStore, GOOGLE_SESSION_CACHE_MS, readGoogleSessionState,
  requireGoogleAccount, setGoogleSessionDependencies, signOutGoogleAccount,
} from '../apps/web/src/google-session';
import * as sessionRoute from '../apps/web/src/app/api/auth/session/route';
import { accessCookie, linkedRequest } from './access-cookie';

afterEach(() => {
  setGoogleSessionDependencies(null);
  vi.unstubAllEnvs();
});

function install(gcloudAccount: string | null, sessionAccount: string | null) {
  const accounts = new FakeAccountAccessAdapter();
  accounts.account = gcloudAccount;
  const store = createMemoryGoogleSessionStore(sessionAccount);
  setGoogleSessionDependencies({ accounts, store });
  return { accounts, store };
}

function jsonRequest(method: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://127.0.0.1:3000/api/auth/session', {
    method, headers: { 'content-type': 'application/json', cookie: accessCookie(), ...headers }, body: JSON.stringify(body),
  });
}

test('signed in only when gcloud and the confirmed session name the same account', async () => {
  install('you@example.com', 'You@Example.com');
  expect(await readGoogleSessionState()).toMatchObject({ signedIn: true, account: 'You@Example.com', gcloudAccount: 'you@example.com' });
  expect(await requireGoogleAccount()).toBe('You@Example.com');

  for (const [gcloud, session] of [[null, 'you@example.com'], ['you@example.com', null], ['other@example.com', 'you@example.com']] as const) {
    install(gcloud, session);
    const error = await requireGoogleAccount().catch(failure => failure);
    expect(error).toBeInstanceOf(SignInRequiredError);
    expect(error.toBody()).toEqual({ error: expect.any(String), code: 'sign_in_required', gcloudAccount: gcloud, sessionAccount: session });
  }
});

test('every API route answers 401 sign_in_required with both accounts when not signed in', async () => {
  install('new@example.com', 'old@example.com');
  const error = await authorizeRequest(new Request('http://127.0.0.1/api/applications')).catch(failure => failure);
  const response = authErrorResponse(error)!;
  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    error: 'Google is now signed in as new@example.com, not old@example.com. Confirm the account to continue.',
    code: 'sign_in_required', gcloudAccount: 'new@example.com', sessionAccount: 'old@example.com',
  });
});

test('the lookup is cached in-process and the session routes invalidate it', async () => {
  const { accounts } = install('you@example.com', 'you@example.com');
  const spy = vi.spyOn(accounts, 'signedInAccount');
  const now = Date.now();
  await readGoogleSessionState({ now });
  await readGoogleSessionState({ now: now + 500 });
  await Promise.all([1, 2, 3].map(() => readGoogleSessionState({ now: now + 1000 })));
  expect(spy).toHaveBeenCalledTimes(1);
  await readGoogleSessionState({ now: now + GOOGLE_SESSION_CACHE_MS + 1 });
  expect(spy).toHaveBeenCalledTimes(2);

  // Signing out is seen at once, without waiting for the cache to expire.
  await signOutGoogleAccount();
  expect((await readGoogleSessionState()).signedIn).toBe(false);
  await confirmGoogleAccount();
  expect((await readGoogleSessionState()).signedIn).toBe(true);
});

test('a session changed somewhere else (another bundle or process) is seen on the next read, with no invalidation', async () => {
  const { store } = install('you@example.com', 'you@example.com');
  expect((await readGoogleSessionState()).signedIn).toBe(true);
  // Signed out behind this module's back: only the database row changed.
  store.session = null;
  expect(await readGoogleSessionState()).toMatchObject({ signedIn: false, account: null, sessionAccount: null });
  // Somebody else signed in meanwhile: this account is not treated as signed in.
  store.session = { account: 'other@example.com', signedInAt: new Date().toISOString() };
  expect(await readGoogleSessionState()).toMatchObject({ signedIn: false, account: null, sessionAccount: 'other@example.com' });
});

test('"Continue as" confirms the current gcloud account, and refuses a stale account name', async () => {
  const { accounts, store } = install('you@example.com', null);
  await expect(confirmGoogleAccount('someone@example.com')).rejects.toMatchObject({ code: 'account_changed', status: 409 });
  expect(store.session).toBeNull();
  const state = await confirmGoogleAccount('YOU@example.com');
  expect(state).toMatchObject({ signedIn: true, account: 'you@example.com' });

  accounts.account = null;
  await expect(confirmGoogleAccount()).rejects.toBeInstanceOf(SignInRequiredError);
});

test('sign-out forgets the session and the account access cache; gcloud stays signed in', async () => {
  const { store, accounts } = install('you@example.com', 'you@example.com');
  const state = await signOutGoogleAccount();
  expect(store.session).toBeNull();
  expect(store.forgotten).toEqual(['you@example.com']);
  expect(state).toMatchObject({ signedIn: false, gcloudAccount: 'you@example.com', sessionAccount: null });
  expect(accounts.account).toBe('you@example.com');
});

test('GET /api/auth/session reports the state without requiring the Google sign-in', async () => {
  install('you@example.com', null);
  const response = await sessionRoute.GET(linkedRequest('http://127.0.0.1:3000/api/auth/session'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    signedIn: false, account: null, gcloudAccount: 'you@example.com', sessionAccount: null,
    signedInAt: null, actor: null,
    backgroundWork: { paused: true, reason: 'signed_out', waiting: 0 },
  });
});

test('POST {action: continue} signs in as the gcloud account; DELETE signs out', async () => {
  const { store } = install('you@example.com', null);
  const signedIn = await sessionRoute.POST(jsonRequest('POST', { action: 'continue', account: 'you@example.com' }));
  expect(signedIn.status).toBe(200);
  const signedInBody = await signedIn.json();
  expect(signedInBody).toMatchObject({ signedIn: true, account: 'you@example.com', actor: 'you@example.com' });
  expect(signedInBody).not.toHaveProperty('authenticated');
  expect(store.session?.account).toBe('you@example.com');
  expect(await authorizeRequest(new Request('http://127.0.0.1/api/x'))).toMatchObject({ actor: 'you@example.com', googleEmail: 'you@example.com' });

  const stale = await sessionRoute.POST(jsonRequest('POST', { action: 'continue', account: 'other@example.com' }));
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: 'account_changed', gcloudAccount: 'you@example.com' });

  for (const body of [{ action: 'other' }, { action: 'continue', extra: 1 }, { action: 'continue', account: 7 }]) {
    expect((await sessionRoute.POST(jsonRequest('POST', body))).status).toBe(400);
  }
  const plain = linkedRequest('http://127.0.0.1:3000/api/auth/session', { method: 'POST', body: '{"action":"continue"}' });
  expect((await sessionRoute.POST(plain)).status).toBe(415);

  const signedOut = await sessionRoute.DELETE(linkedRequest('http://127.0.0.1:3000/api/auth/session', { method: 'DELETE' }));
  expect(signedOut.status).toBe(200);
  // One field answers "is somebody signed in": there is no second one that could disagree with it.
  expect(await signedOut.json()).toEqual({ signedIn: false, gcloudAccount: 'you@example.com' });
  expect(store.session).toBeNull();
  const after = await authorizeRequest(new Request('http://127.0.0.1/api/x')).catch(failure => failure);
  expect(after).toBeInstanceOf(SignInRequiredError);
});

test('continuing needs gcloud to be signed in', async () => {
  install(null, null);
  const response = await sessionRoute.POST(jsonRequest('POST', { action: 'continue' }));
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: 'sign_in_required', gcloudAccount: null });
});

test('a request whose Host is not this computer learns no account names and cannot sign in', async () => {
  const { store } = install('you@example.com', null);
  const remote = { host: 'soldeck.example.com' };
  const response = await sessionRoute.GET(new Request('http://127.0.0.1:3000/api/auth/session', { headers: remote }));
  expect(response.status).toBe(403);
  expect(JSON.stringify(await response.json())).not.toContain('you@example.com');
  const signIn = await sessionRoute.POST(jsonRequest('POST', { action: 'continue' }, remote));
  expect(signIn.status).toBe(403);
  expect(await store.read()).toBeNull();
});
