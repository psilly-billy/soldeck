import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { GcloudSignIn, type ChildLike } from '../packages/gcp/src/gcloud-sign-in';
import {
  createMemoryGoogleSessionStore, readGoogleSessionState, setGoogleSessionDependencies,
} from '../apps/web/src/google-session';
import {
  cancelGoogleSignIn, googleSignInStatus, revokeGoogleSignIn, setGoogleSignInFlow, startGoogleSignIn,
} from '../apps/web/src/google-sign-in-api';
import { POST as startRoute } from '../apps/web/src/app/api/auth/google/start/route';
import { GET as statusRoute } from '../apps/web/src/app/api/auth/google/status/route';
import { accessCookie, linkedRequest } from './access-cookie';

class FakeChild extends EventEmitter implements ChildLike {
  readonly pid = 1234;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill() { return true; }
}

const BASE = 'http://127.0.0.1:3000';

function harness(options: { revokeCode?: number } = {}) {
  const children: Array<{ args: readonly string[]; child: FakeChild }> = [];
  const spawn = vi.fn((_command: string, args: readonly string[]) => {
    const child = new FakeChild();
    children.push({ args, child });
    if (!args.includes('login')) {
      setImmediate(() => {
        if (args.includes('list')) child.stdout.write('[]');
        child.emit('close', args.includes('revoke') ? options.revokeCode ?? 0 : 0, null);
      });
    }
    return child;
  });
  const killTree = vi.fn();
  const flow = new GcloudSignIn({
    spawn, killTree, platform: 'linux', findGcloud: () => '/usr/bin/gcloud',
    readAdcAccount: async () => 'you@example.com',
  });
  setGoogleSignInFlow(flow);
  return { flow, spawn, children, killTree };
}

function post(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: accessCookie(), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
});

afterEach(() => {
  vi.unstubAllEnvs();
  setGoogleSignInFlow(null);
  setGoogleSessionDependencies(null);
});

describe('/api/auth/google: starting the sign-in from the page', () => {
  it('works while signed out and runs one flow at a time', async () => {
    setGoogleSessionDependencies({ accounts: Object.assign(new FakeAccountAccessAdapter(), { account: null }), store: createMemoryGoogleSessionStore(null) });
    const { spawn } = harness();

    const first = await startRoute(post('/api/auth/google/start', {}));
    expect(first.status).toBe(202);
    expect((await first.json()).flow).toMatchObject({ state: 'starting', kind: 'application_default' });

    const second = await startGoogleSignIn(post('/api/auth/google/start', {}));
    expect(second.status).toBe(202);
    expect(spawn.mock.calls.filter(([, args]) => args.includes('login'))).toHaveLength(1);

    const status = await statusRoute(linkedRequest(`${BASE}/api/auth/google/status`));
    expect(status.status).toBe(200);
    expect(status.headers.get('cache-control')).toContain('no-store');
    expect((await status.json()).flow.state).toBe('starting');
  });

  it('starts the optional gcloud command sign-in when asked', async () => {
    const { children } = harness();
    await startGoogleSignIn(post('/api/auth/google/start', { kind: 'cli' }));
    expect(children[0].args).toEqual(['auth', 'login']);
  });

  it('rejects anything but a JSON body, and unknown fields', async () => {
    const { spawn } = harness();
    const form = new Request(`${BASE}/api/auth/google/start`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'kind=cli',
    });
    expect((await startGoogleSignIn(form)).status).toBe(415);
    expect((await startGoogleSignIn(post('/api/auth/google/start', { kind: 'other' }))).status).toBe(400);
    expect((await startGoogleSignIn(post('/api/auth/google/start', { command: 'rm -rf /' }))).status).toBe(400);
    expect((await cancelGoogleSignIn(new Request(`${BASE}/api/auth/google/cancel`, { method: 'POST' }))).status).toBe(415);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses a request from another site', async () => {
    const { spawn } = harness();
    const response = await startGoogleSignIn(post('/api/auth/google/start', {}, { origin: 'https://evil.example' }));
    expect(response.status).toBe(403);
    expect(spawn).not.toHaveBeenCalled();
    const sameOrigin = await startGoogleSignIn(post('/api/auth/google/start', {}, { origin: BASE }));
    expect(sameOrigin.status).toBe(202);
  });

  it('refuses a request whose Host is not this computer', async () => {
    const { spawn } = harness();
    const remote = { host: 'soldeck.example.com' };
    const response = await startGoogleSignIn(post('/api/auth/google/start', {}, remote));
    expect(response.status).toBe(403);
    const status = await googleSignInStatus(new Request(`${BASE}/api/auth/google/status`, { headers: remote }));
    expect(status.status).toBe(403);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('cancel stops the running flow', async () => {
    const { killTree } = harness();
    await startGoogleSignIn(post('/api/auth/google/start', {}));
    const response = await cancelGoogleSignIn(post('/api/auth/google/cancel', {}));
    expect(response.status).toBe(200);
    expect((await response.json()).flow.state).toBe('cancelled');
    expect(killTree).toHaveBeenCalledTimes(1);
  });
});

describe('/api/auth/google/revoke', () => {
  it('needs {"confirm": true}', async () => {
    const { spawn } = harness();
    for (const body of [{}, { confirm: 'yes' }, { confirm: true, also: 1 }]) {
      const response = await revokeGoogleSignIn(post('/api/auth/google/revoke', body));
      expect(response.status).toBe(400);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it('revokes with gcloud and signs Soldeck out', async () => {
    const store = createMemoryGoogleSessionStore('you@example.com');
    setGoogleSessionDependencies({ accounts: new FakeAccountAccessAdapter(), store });
    const { children } = harness();
    const response = await revokeGoogleSignIn(post('/api/auth/google/revoke', { confirm: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ revoked: true, signedIn: false });
    expect(children[0].args).toEqual(['auth', 'application-default', 'revoke', '--quiet']);
    expect(store.session).toBeNull();
    expect((await readGoogleSessionState({ fresh: true })).signedIn).toBe(false);
  });

  it('refuses while a sign-in is running', async () => {
    harness();
    await startGoogleSignIn(post('/api/auth/google/start', {}));
    const response = await revokeGoogleSignIn(post('/api/auth/google/revoke', { confirm: true }));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('sign_in_running');
  });
});
