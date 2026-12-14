import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADC_LOGIN_COMMAND, CLI_LOGIN_COMMAND, GCLOUD_INSTALL_URL, GcloudSignIn, REPLY_PORT_BUSY_MESSAGE, SignInRunningError,
  findGcloudExecutable, gcloudErrorSentence, localPortListening, signInUrlFrom,
  type ChildLike, type GcloudSignInDependencies,
} from '../packages/gcp/src/gcloud-sign-in';

class FakeChild extends EventEmitter implements ChildLike {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  constructor(readonly pid = 4242) { super(); }
  kill() {
    this.killed = true;
    return true;
  }
  /** Ends like a process: streams flushed, then `close`. */
  exit(code: number | null) {
    setImmediate(() => this.emit('close', code, null));
  }
}

interface Spawned { command: string; args: readonly string[]; options: SpawnOptions; child: FakeChild }

/**
 * A fake gcloud. The sign-in command stays open until the test ends it; short commands (auth list,
 * revoke) answer at once with `answers[args.join(' ')]`.
 */
type Answers = Record<string, { code: number; stdout?: string; stderr?: string }>;
const asEnv = (value: Record<string, string>) => value as NodeJS.ProcessEnv;

function fakeGcloud(answers: Answers = {}) {
  const spawned: Spawned[] = [];
  const spawn = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => {
    const child = new FakeChild(4242 + spawned.length);
    spawned.push({ command, args, options, child });
    const answer = answers[args.join(' ')];
    if (answer) {
      setImmediate(() => {
        child.emit('spawn');
        if (answer.stdout) child.stdout.write(answer.stdout);
        if (answer.stderr) child.stderr.write(answer.stderr);
        child.exit(answer.code);
      });
    } else if (!args.includes('login')) {
      setImmediate(() => child.exit(1));
    }
    return child;
  });
  const signIns = () => spawned.filter(entry => entry.args.includes('login'));
  return { spawn, spawned, signIns };
}

const NO_CLI_ACCOUNT: Answers = { 'auth list --filter=status:ACTIVE --format=json': { code: 0, stdout: '[]' } };
const CLI_SIGNED_IN: Answers = {
  'auth list --filter=status:ACTIVE --format=json': { code: 0, stdout: JSON.stringify([{ account: 'cli@example.com', status: 'ACTIVE' }]) },
};

function flow(overrides: Partial<GcloudSignInDependencies> = {}, answers = NO_CLI_ACCOUNT) {
  const gcloud = fakeGcloud(answers);
  const killTree = vi.fn((child: ChildLike) => { (child as FakeChild).killed = true; });
  const onSignedIn = vi.fn(async () => {});
  const signIn = new GcloudSignIn({
    spawn: gcloud.spawn,
    platform: 'linux',
    env: asEnv({ CLOUDSDK_CONFIG: '/tmp/throwaway-gcloud' }),
    findGcloud: () => '/opt/google-cloud-sdk/bin/gcloud',
    killTree,
    readAdcAccount: async () => 'new@example.com',
    onSignedIn,
    ...overrides,
  });
  return { signIn, gcloud, killTree, onSignedIn };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe('GcloudSignIn: the browser sign-in', () => {
  it('starts gcloud auth application-default login, reports progress, and passes Google\'s link through', async () => {
    const { signIn, gcloud } = flow();
    expect(signIn.status().state).toBe('idle');

    const started = signIn.start();
    expect(started.state).toBe('starting');
    expect(started.fallbackCommand).toBe(ADC_LOGIN_COMMAND);
    const [call] = gcloud.spawned;
    expect(call.command).toBe('/opt/google-cloud-sdk/bin/gcloud');
    expect(call.args).toEqual(['auth', 'application-default', 'login']);
    // CLOUDSDK_CONFIG is passed through as set: no flag names a configuration.
    expect(call.options.env).toEqual({ CLOUDSDK_CONFIG: '/tmp/throwaway-gcloud' });
    expect(call.args.join(' ')).not.toMatch(/--configuration|config set/);

    call.child.emit('spawn');
    expect(signIn.status()).toMatchObject({
      state: 'waiting_for_browser',
      message: 'Waiting for you to finish signing in in your browser…',
      url: null,
    });

    call.child.stderr.write('Your browser has been opened to visit:\n\n    https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=abc&scope=x\n\n');
    await tick();
    expect(signIn.status().url).toBe('https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=abc&scope=x');
  });

  it('on Windows runs gcloud.cmd through the shell, quoted', () => {
    const { signIn, gcloud } = flow({ platform: 'win32', findGcloud: () => 'C:\\Program Files\\Google\\gcloud.cmd' });
    signIn.start();
    expect(gcloud.spawned[0].command).toBe('"C:\\Program Files\\Google\\gcloud.cmd"');
    expect(gcloud.spawned[0].options).toMatchObject({ shell: true, detached: false, windowsHide: true });
  });

  it('runs one flow at a time: a second start returns the running flow', () => {
    const { signIn, gcloud } = flow();
    const first = signIn.start();
    const second = signIn.start();
    expect(second.startedAt).toBe(first.startedAt);
    expect(gcloud.signIns()).toHaveLength(1);
  });

  it('is done only when gcloud exits 0 and the new sign-in can be read; then the session is confirmed', async () => {
    const { signIn, gcloud, onSignedIn } = flow({}, CLI_SIGNED_IN);
    signIn.start();
    gcloud.spawned[0].child.exit(0);
    await tick();
    await signIn.settled();
    expect(onSignedIn).toHaveBeenCalledWith('new@example.com');
    expect(signIn.status()).toMatchObject({
      state: 'done', account: 'new@example.com', message: 'Signed in as new@example.com.', offerCliLogin: false,
    });
    expect(signIn.running).toBe(false);
  });

  it('offers the gcloud command\'s own sign-in only when gcloud has no active account', async () => {
    const { signIn, gcloud } = flow({}, NO_CLI_ACCOUNT);
    signIn.start();
    gcloud.spawned[0].child.exit(0);
    await tick();
    await signIn.settled();
    expect(signIn.status()).toMatchObject({ state: 'done', offerCliLogin: true });

    // The optional `gcloud auth login`.
    const cli = signIn.start('cli');
    expect(cli.fallbackCommand).toBe(CLI_LOGIN_COMMAND);
    const login = gcloud.signIns().at(-1)!;
    expect(login.args).toEqual(['auth', 'login']);
    login.child.exit(0);
    await tick();
    await signIn.settled();
    expect(signIn.status()).toMatchObject({ state: 'done', kind: 'cli' });
  });

  it('fails when gcloud exits 0 but no account can be read', async () => {
    const { signIn, gcloud, onSignedIn } = flow({ readAdcAccount: async () => null });
    signIn.start();
    gcloud.spawned[0].child.exit(0);
    await tick();
    await signIn.settled();
    expect(signIn.status().state).toBe('failed');
    expect(signIn.status().message).toContain(ADC_LOGIN_COMMAND);
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('fails with gcloud\'s own sentence when it exits non-zero, and never echoes other output', async () => {
    const { signIn, gcloud } = flow();
    signIn.start();
    const { child } = gcloud.spawned[0];
    child.stderr.write('access_token=ya29.secret-should-not-leak\nERROR: (gcloud.auth.application-default.login) There was a problem with web authentication.\n');
    await tick();
    child.exit(1);
    await tick();
    await signIn.settled();
    const status = signIn.status();
    expect(status.state).toBe('failed');
    expect(status.message).toBe('Google sign-in did not finish: There was a problem with web authentication.');
    expect(JSON.stringify(status)).not.toContain('ya29');
  });

  it('says gcloud is missing, with the install link and the command to run by hand', () => {
    const { signIn, gcloud } = flow({ findGcloud: () => null });
    const status = signIn.start();
    expect(gcloud.spawn).not.toHaveBeenCalled();
    expect(status).toMatchObject({
      state: 'failed', gcloudMissing: true, installUrl: GCLOUD_INSTALL_URL, fallbackCommand: ADC_LOGIN_COMMAND,
    });
  });

  it('treats a spawn ENOENT as gcloud missing', async () => {
    const { signIn, gcloud } = flow();
    signIn.start();
    gcloud.spawned[0].child.emit('error', Object.assign(new Error('spawn gcloud ENOENT'), { code: 'ENOENT' }));
    await signIn.settled();
    expect(signIn.status()).toMatchObject({ state: 'failed', gcloudMissing: true });
  });

  it("stops handing out Google's sign-in link once the flow is over", async () => {
    const { signIn, gcloud } = flow();
    signIn.start();
    const { child } = gcloud.spawned[0];
    child.emit('spawn');
    child.stderr.write('https://accounts.google.com/o/oauth2/auth?state=abc&code_challenge=def\n');
    await tick();
    expect(signIn.status().url).toContain('accounts.google.com');
    expect(signIn.cancel()).toMatchObject({ state: 'cancelled', url: null });
    expect(signIn.status().url).toBeNull();
  });

  it('does not kill a process that already ended when the sign-in is cancelled while the account is read', async () => {
    let release!: (account: string | null) => void;
    const { signIn, gcloud, killTree, onSignedIn } = flow({ readAdcAccount: () => new Promise<string | null>(resolve => { release = resolve; }) });
    signIn.start();
    const { child } = gcloud.spawned[0];
    child.emit('spawn');
    child.exit(0);
    await tick();
    expect(signIn.status().state).toBe('finishing');
    expect(signIn.cancel().state).toBe('cancelled');
    expect(killTree).not.toHaveBeenCalled();
    release('you@example.com');
    await tick();
    expect(signIn.status().state).toBe('cancelled');
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('cancel kills the whole process tree and ignores what the old process does afterwards', async () => {
    const { signIn, gcloud, killTree, onSignedIn } = flow();
    signIn.start();
    const { child } = gcloud.spawned[0];
    child.emit('spawn');
    const cancelled = signIn.cancel();
    expect(cancelled).toMatchObject({ state: 'cancelled', message: 'Sign-in cancelled.' });
    expect(killTree).toHaveBeenCalledWith(child);

    // The killed gcloud still closes (with code 0 even): nothing changes.
    child.exit(0);
    await tick();
    await tick();
    expect(signIn.status().state).toBe('cancelled');
    expect(onSignedIn).not.toHaveBeenCalled();

    // Cancelling again does nothing; a new flow can start.
    expect(signIn.cancel().state).toBe('cancelled');
    expect(signIn.start().state).toBe('starting');
  });

  it('stops after the time limit and kills gcloud', async () => {
    vi.useFakeTimers();
    const { signIn, gcloud, killTree } = flow({ timeoutMs: 5 * 60_000 });
    signIn.start();
    gcloud.spawned[0].child.emit('spawn');
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(signIn.status().state).toBe('waiting_for_browser');
    vi.advanceTimersByTime(1);
    expect(signIn.status()).toMatchObject({ state: 'failed' });
    expect(signIn.status().message).toContain('longer than 5 minutes');
    expect(killTree).toHaveBeenCalledWith(gcloud.spawned[0].child);
  });

  it('a failure in confirming the session fails the flow with its sentence', async () => {
    const { signIn, gcloud } = flow({ onSignedIn: async () => { throw new Error('This Google account is not allowed here.'); } });
    signIn.start();
    gcloud.spawned[0].child.exit(0);
    await tick();
    await signIn.settled();
    expect(signIn.status()).toMatchObject({ state: 'failed', message: 'This Google account is not allowed here.' });
  });
});

describe('GcloudSignIn: revoke and the CLI account', () => {
  it('revokes with gcloud auth application-default revoke --quiet', async () => {
    const { signIn, gcloud } = flow({}, { 'auth application-default revoke --quiet': { code: 0 } });
    await expect(signIn.revoke()).resolves.toEqual({ revoked: true, message: 'Google access on this computer was revoked.' });
    expect(gcloud.spawned[0].args).toEqual(['auth', 'application-default', 'revoke', '--quiet']);
  });

  it('reports gcloud\'s sentence when revoking fails', async () => {
    const { signIn } = flow({}, {
      'auth application-default revoke --quiet': { code: 1, stderr: 'ERROR: (gcloud.auth.application-default.revoke) Application default credentials have not been set up.\n' },
    });
    const result = await signIn.revoke();
    expect(result.revoked).toBe(false);
    expect(result.message).toContain('Application default credentials have not been set up.');
  });

  it('refuses to revoke while a sign-in is running', async () => {
    const { signIn } = flow();
    signIn.start();
    await expect(signIn.revoke()).rejects.toBeInstanceOf(SignInRunningError);
  });

  it('says when gcloud is missing instead of revoking', async () => {
    const { signIn } = flow({ findGcloud: () => null });
    await expect(signIn.revoke()).resolves.toMatchObject({ revoked: false });
  });

  it('reads the gcloud command\'s active account', async () => {
    await expect(flow({}, CLI_SIGNED_IN).signIn.cliAccount()).resolves.toBe('cli@example.com');
    await expect(flow({}, NO_CLI_ACCOUNT).signIn.cliAccount()).resolves.toBeNull();
  });
});

describe('gcloud helpers', () => {
  it('passes only Google sign-in links through', () => {
    expect(signInUrlFrom('go to https://accounts.google.com/o/oauth2/auth?x=1 now')).toBe('https://accounts.google.com/o/oauth2/auth?x=1');
    expect(signInUrlFrom('go to https://evil.example.com/accounts.google.com/x')).toBeNull();
    expect(signInUrlFrom('http://accounts.google.com/o/oauth2/auth')).toBeNull();
  });

  it('takes the last ERROR line without its command prefix', () => {
    expect(gcloudErrorSentence('a\nERROR: (gcloud.x) First.\nERROR: (gcloud.y) Second one.\n')).toBe('Second one.');
    expect(gcloudErrorSentence('all good')).toBeNull();
  });

  it('finds gcloud.cmd on the Windows PATH and gcloud elsewhere, or nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soldeck-gcloud-'));
    try {
      writeFileSync(join(dir, 'gcloud.cmd'), '');
      writeFileSync(join(dir, 'gcloud.exe'), '');
      writeFileSync(join(dir, 'gcloud'), '');
      expect(findGcloudExecutable(asEnv({ Path: dir, PATHEXT: '.EXE;.CMD' }), 'win32')).toBe(join(dir, 'gcloud.cmd'));
      expect(findGcloudExecutable(asEnv({ PATH: dir }), 'linux')).toBe(join(dir, 'gcloud'));
      expect(findGcloudExecutable(asEnv({ PATH: '' }), 'linux')).toBeNull();
      expect(findGcloudExecutable(asEnv({ Path: join(dir, 'empty') }), 'win32')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GcloudSignIn: an earlier sign-in still waiting for its reply', () => {
  it('does not start gcloud when the reply port is taken, and says why', async () => {
    const { signIn, gcloud } = flow({ replyPortBusy: async () => true });
    const status = await signIn.startChecked();
    expect(gcloud.spawned).toHaveLength(0);
    expect(status).toMatchObject({ state: 'failed', message: REPLY_PORT_BUSY_MESSAGE, url: null });
    expect(signIn.running).toBe(false);
    expect(REPLY_PORT_BUSY_MESSAGE).toContain('8085');
  });

  it('starts as usual when the port is free, or when the check itself fails', async () => {
    const free = flow({ replyPortBusy: async () => false });
    expect((await free.signIn.startChecked()).state).toBe('starting');
    expect(free.gcloud.signIns()).toHaveLength(1);

    const broken = flow({ replyPortBusy: async () => { throw new Error('no network'); } });
    expect((await broken.signIn.startChecked('cli')).state).toBe('starting');
    expect(broken.gcloud.signIns()[0].args).toEqual(['auth', 'login']);
  });

  it('returns the running flow without checking again', async () => {
    const replyPortBusy = vi.fn(async () => false);
    const { signIn, gcloud } = flow({ replyPortBusy });
    await signIn.startChecked();
    replyPortBusy.mockResolvedValue(true);
    expect((await signIn.startChecked()).state).toBe('starting');
    expect(replyPortBusy).toHaveBeenCalledTimes(1);
    expect(gcloud.signIns()).toHaveLength(1);
  });

  it('checks the port only on Windows by default (elsewhere gcloud moves to the next free port)', async () => {
    const { signIn, gcloud } = flow({ platform: 'linux' });
    expect((await signIn.startChecked()).state).toBe('starting');
    expect(gcloud.signIns()).toHaveLength(1);
  });

  it('localPortListening tells a listening port from a closed one', async () => {
    const server = createServer(socket => socket.destroy());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    expect(await localPortListening(port)).toBe(true);
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await localPortListening(port)).toBe(false);
  });
});
