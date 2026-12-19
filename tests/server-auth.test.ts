/**
 * Pages do not depend on the proxy alone (apps/web/src/server-auth.ts): `resolvePageAuth` repeats
 * the "this computer, and this user" checks before it looks at the Google account.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { accessCookie } from './access-cookie';

const { headersMock } = vi.hoisted(() => ({ headersMock: vi.fn() }));
vi.mock('next/headers', () => ({ headers: headersMock }));
vi.mock('../apps/web/node_modules/next/headers.js', () => ({ headers: headersMock }));

import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { resolvePageAuth } from '../apps/web/src/server-auth';

function pageRequest(headers: Record<string, string>) {
  headersMock.mockResolvedValue(new Headers(headers));
}

beforeEach(() => {
  const accounts = new FakeAccountAccessAdapter();
  accounts.account = 'you@example.com';
  setGoogleSessionDependencies({ accounts, store: createMemoryGoogleSessionStore('you@example.com') });
});

afterEach(() => {
  setGoogleSessionDependencies(null);
  vi.unstubAllEnvs();
  headersMock.mockReset();
});

test('a page render with the access key, for this computer, is the signed-in account', async () => {
  pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie(), 'x-soldeck-path': '/settings' });
  expect(await resolvePageAuth()).toMatchObject({ status: 'authenticated', actor: { actor: 'you@example.com' } });
});

test('a page render without the access key is refused, though an account is signed in', async () => {
  for (const cookie of [undefined, 'soldeck_access=wrong', 'theme=dark']) {
    pageRequest({ host: '127.0.0.1:3000', 'x-soldeck-path': '/settings', ...(cookie ? { cookie } : {}) });
    const state = await resolvePageAuth();
    expect(state.status, String(cookie)).toBe('unauthenticated');
    expect(state).toMatchObject({ message: expect.stringContaining('This browser is not linked to Soldeck') });
    expect(state).not.toHaveProperty('signInRequired');
  }
});

test('a page render under a Host that is not this computer is refused, with or without the key', async () => {
  for (const cookie of [undefined, accessCookie()]) {
    pageRequest({ host: 'evil.example', 'x-soldeck-path': '/', ...(cookie ? { cookie } : {}) });
    expect(await resolvePageAuth()).toEqual({
      status: 'unauthenticated', message: 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.',
    });
  }
});

test('a setup that could reach beyond this computer is "misconfigured"', async () => {
  vi.stubEnv('SOLDECK_LOCAL_BIND_ADDRESS', '0.0.0.0');
  pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie() });
  expect(await resolvePageAuth()).toMatchObject({ status: 'misconfigured' });
});

test('with the key and nobody signed in, the page asks for the Google sign-in', async () => {
  const accounts = new FakeAccountAccessAdapter();
  accounts.account = null;
  setGoogleSessionDependencies({ accounts, store: createMemoryGoogleSessionStore(null) });
  pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie() });
  expect(await resolvePageAuth()).toMatchObject({ status: 'unauthenticated', signInRequired: true });
});

test('a page is never the address that needs no key, whatever the path header says', async () => {
  // Only the proxy cleans `x-soldeck-path`; this check exists for the case that the proxy did not run.
  for (const path of ['/api/access', '/api/access?link=x']) {
    pageRequest({ host: '127.0.0.1:3000', 'x-soldeck-path': path });
    const state = await resolvePageAuth();
    expect(state.status, path).toBe('unauthenticated');
    expect(state).toMatchObject({ message: expect.stringContaining('This browser is not linked to Soldeck') });
  }
});

test('a path header that is no path of this server is read as the start page, never as another server', async () => {
  for (const path of ['//[::1', '//evil.example/x', 'http://evil.example/', 'x']) {
    pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie(), 'x-soldeck-path': path });
    expect(await resolvePageAuth(), path).toMatchObject({ status: 'authenticated', actor: { actor: 'you@example.com' } });
    pageRequest({ host: '127.0.0.1:3000', 'x-soldeck-path': path });
    expect((await resolvePageAuth()).status, path).toBe('unauthenticated');
  }
  // The address handed to the check is this server's own also when the render carries no Host:
  // a path header that starts with two slashes must not turn it into another server's.
  pageRequest({ cookie: accessCookie(), 'x-soldeck-path': '//evil.example/x' });
  expect((await resolvePageAuth()).status).toBe('authenticated');
});

test('a page render another page started is refused, with the key', async () => {
  for (const from of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'http://127.0.0.1:8080' }] as Record<string, string>[]) {
    pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie(), 'x-soldeck-path': '/settings', ...from });
    expect((await resolvePageAuth()).status, JSON.stringify(from)).toBe('unauthenticated');
  }
  pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie(), 'x-soldeck-path': '/settings', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' });
  expect((await resolvePageAuth()).status).toBe('authenticated');
});

test('a page render that carries an Authorization header is refused, with the key', async () => {
  for (const authorization of ['Bearer soldeck_agent_x', 'Basic eDp5']) {
    pageRequest({ host: '127.0.0.1:3000', cookie: accessCookie(), 'x-soldeck-path': '/settings', authorization });
    expect((await resolvePageAuth()).status, authorization).toBe('unauthenticated');
  }
});
