import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { GitHubProviderAdapter } from '../packages/core/src/index';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import {
  backgroundWorkAllowed, backgroundWorkState, clearSoldeckSession, countWaitingBackgroundWork,
  createBackgroundWorkGate, gateBackgroundWork, pollGitHubBranches, runBackgroundSweep,
  runDiscoverySchedulerTick, saveSoldeckSession, readSoldeckSession,
} from '../packages/db/src/index';
import { consumeGitHubWebhookSubscription } from '../apps/worker/src/github-webhook-subscription';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import * as sessionRoute from '../apps/web/src/app/api/auth/session/route';
import { createHarness } from './harness';
import { linkedRequest } from './access-cookie';
import { WAIT_TIME_MS } from './wait-time';

const A = 'a@example.com';
const B = 'b@example.com';

describe('the rule', () => {
  test('work runs only when the session account is the Google account on this computer', () => {
    expect(backgroundWorkState(A, A)).toEqual({ paused: false, reason: null });
    expect(backgroundWorkState('A@Example.com ', A)).toEqual({ paused: false, reason: null });
    // Signed out of Soldeck, never signed in, or no usable Google sign-in on this computer.
    expect(backgroundWorkState(null, A)).toEqual({ paused: true, reason: 'signed_out' });
    expect(backgroundWorkState(null, null)).toEqual({ paused: true, reason: 'signed_out' });
    expect(backgroundWorkState(A, null)).toEqual({ paused: true, reason: 'signed_out' });
    expect(backgroundWorkState('', A)).toEqual({ paused: true, reason: 'signed_out' });
    // The computer's Google account changed: work queued by A must not run as B.
    expect(backgroundWorkState(A, B)).toEqual({ paused: true, reason: 'account_changed' });
  });
});

describe('the gate', () => {
  test('reads the session at every check, caches the Google account lookup, and logs each change once', async () => {
    let session: string | null = null;
    let gcloud: string | null = A;
    let clock = 1_000;
    const lines: string[] = [];
    const readGcloudAccount = vi.fn(async () => gcloud);
    const gate = createBackgroundWorkGate({
      readSessionAccount: async () => session, readGcloudAccount, gcloudCacheMs: 5_000, now: () => clock,
      log: line => lines.push(line),
    });

    expect(await gate.check()).toEqual({ paused: true, reason: 'signed_out' });
    expect(await gate.check()).toEqual({ paused: true, reason: 'signed_out' });
    // Nobody is signed in to Soldeck: the Google account is not even looked up.
    expect(readGcloudAccount).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/paused: nobody is signed in/);

    session = A;
    expect(await gate.check()).toEqual({ paused: false, reason: null });
    await Promise.all([gate.check(), gate.check(), gate.check()]);
    expect(readGcloudAccount).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([lines[0], 'Background work resumed.']);

    // gcloud switched to another account: seen once the short cache has expired.
    gcloud = B;
    expect((await gate.check()).paused).toBe(false);
    clock += 5_001;
    expect(await gate.check()).toEqual({ paused: true, reason: 'account_changed' });
    expect(lines[2]).toMatch(/paused: the Google account on this computer is not the one signed in/);
    // Confirming the new account in Soldeck saves it as the session: work resumes at the next check.
    session = B;
    expect(await gate.check()).toEqual({ paused: false, reason: null });
    // Signing out is seen at once.
    session = null;
    expect(await gate.check()).toEqual({ paused: true, reason: 'signed_out' });
    expect(lines).toHaveLength(5);
    expect(lines.join('\n')).not.toMatch(/@/);
  });

  test('no Google sign-in pauses; a lookup that fails keeps the last answer; a running gate logs nothing at first', async () => {
    let clock = 0;
    let answer: () => Promise<string | null> = async () => null;
    const lines: string[] = [];
    const gate = createBackgroundWorkGate({
      readSessionAccount: async () => A, readGcloudAccount: () => answer(), gcloudCacheMs: 10, now: () => clock,
      log: line => lines.push(line),
    });
    expect(await gate.check()).toEqual({ paused: true, reason: 'signed_out' });
    clock += 11;
    answer = async () => A;
    expect((await gate.check()).paused).toBe(false);
    clock += 11;
    answer = async () => { throw new Error('offline'); };
    expect((await gate.check()).paused).toBe(false);

    const quiet: string[] = [];
    const running = createBackgroundWorkGate({
      readSessionAccount: async () => A, readGcloudAccount: async () => A, log: line => quiet.push(line),
    });
    await running.check();
    expect(quiet).toEqual([]);
    // A lookup that fails before any answer is known counts as no sign-in.
    const unknown = createBackgroundWorkGate({
      readSessionAccount: async () => A, readGcloudAccount: async () => { throw new Error('offline'); },
    });
    expect(await unknown.check()).toEqual({ paused: true, reason: 'signed_out' });
  });
});

describe('the worker', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let gcloud: string | null = A;
  const lines: string[] = [];
  const jobState = async (queue: string, id: string) => {
    const { rows: [row] } = await harness.pool.query<{ state: string; retry_count: number }>(
      'SELECT state, retry_count FROM pgboss.job WHERE name = $1 AND id = $2', [queue, id]);
    return row;
  };
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const newQueue = async () => {
    const name = `background-work-${randomUUID()}`;
    await harness.boss.createQueue(name);
    return name;
  };

  beforeAll(async () => {
    harness = await createHarness();
    const gate = createBackgroundWorkGate({
      readSessionAccount: async () => (await readSoldeckSession(harness.pool))?.account ?? null,
      readGcloudAccount: async () => gcloud, gcloudCacheMs: 0, log: line => lines.push(line),
    });
    gateBackgroundWork(harness.boss, harness.pool, gate, { holdSeconds: 1 });
  });
  afterAll(async () => { await harness?.close(); });
  beforeEach(async () => {
    gcloud = A;
    await clearSoldeckSession(harness.pool);
  });

  test('a queued job is not started while signed out, stays queued, and runs after sign-in', async () => {
    const queue = await newQueue();
    const seen: string[] = [];
    await harness.boss.work<{ n: number }>(queue, { pollingIntervalSeconds: 0.5 }, async ([job]) => { seen.push(job.id); });
    const id = (await harness.boss.send(queue, { n: 1 }, { retryLimit: 2 }))!;

    // Several polls and put-backs later it is still waiting, with no attempt used and no failure.
    await pause(3_000);
    expect(seen).toEqual([]);
    // A waiting job is taken and put straight back about once a second; read it between two of those.
    await expect.poll(() => jobState(queue, id), { timeout: WAIT_TIME_MS }).toEqual({ state: 'created', retry_count: 0 });
    await expect.poll(() => countWaitingBackgroundWork(harness.pool), { timeout: WAIT_TIME_MS }).toBeGreaterThanOrEqual(1);
    expect(await backgroundWorkAllowed(harness.boss)).toBe(false);

    await saveSoldeckSession(harness.pool, A);
    await expect.poll(() => seen, { timeout: WAIT_TIME_MS }).toEqual([id]);
    await expect.poll(() => jobState(queue, id), { timeout: WAIT_TIME_MS }).toEqual({ state: 'completed', retry_count: 0 });
    expect(lines.some(line => /paused: nobody is signed in/.test(line))).toBe(true);
    expect(lines).toContain('Background work resumed.');
    expect(lines.join('\n')).not.toMatch(/@/);
  });

  test('a job that is already running finishes after sign-out; the next one waits', async () => {
    await saveSoldeckSession(harness.pool, A);
    const queue = await newQueue();
    const started: number[] = [];
    const finished: number[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await harness.boss.work<{ n: number }>(queue, { pollingIntervalSeconds: 0.5 }, async ([job]) => {
      started.push(job.data.n);
      if (job.data.n === 1) await held;
      finished.push(job.data.n);
    });
    const first = (await harness.boss.send(queue, { n: 1 }))!;
    await expect.poll(() => started, { timeout: WAIT_TIME_MS }).toEqual([1]);

    await clearSoldeckSession(harness.pool);
    const second = (await harness.boss.send(queue, { n: 2 }))!;
    await pause(1_500);
    expect((await jobState(queue, first)).state).toBe('active');
    release();
    await expect.poll(() => jobState(queue, first), { timeout: WAIT_TIME_MS }).toEqual({ state: 'completed', retry_count: 0 });
    await pause(2_000);
    expect(started).toEqual([1]);
    // A waiting job is taken and put straight back about once a second; read it between two of those.
    await expect.poll(() => jobState(queue, second), { timeout: WAIT_TIME_MS }).toEqual({ state: 'created', retry_count: 0 });

    await saveSoldeckSession(harness.pool, A);
    await expect.poll(() => finished, { timeout: WAIT_TIME_MS }).toEqual([1, 2]);
  });

  test('a changed Google account pauses work until the new account is confirmed', async () => {
    await saveSoldeckSession(harness.pool, A);
    gcloud = B;
    const queue = await newQueue();
    const seen: string[] = [];
    await harness.boss.work(queue, { pollingIntervalSeconds: 0.5 }, async ([job]) => { seen.push(job.id); });
    const id = (await harness.boss.send(queue, {}))!;
    await pause(2_500);
    expect(seen).toEqual([]);
    // A waiting job is taken and put straight back about once a second; read it between two of those.
    await expect.poll(() => jobState(queue, id), { timeout: WAIT_TIME_MS }).toEqual({ state: 'created', retry_count: 0 });
    expect(lines.some(line => /not the one signed in to Soldeck/.test(line))).toBe(true);

    // "Continue as B" saves B as the session.
    await saveSoldeckSession(harness.pool, B);
    await expect.poll(() => seen, { timeout: WAIT_TIME_MS }).toEqual([id]);
  });

  test('a job waiting for a retry keeps its attempt count through a pause', async () => {
    await saveSoldeckSession(harness.pool, A);
    const queue = await newQueue();
    const attempts: number[] = [];
    await harness.boss.work(queue, { pollingIntervalSeconds: 0.5, includeMetadata: true }, async ([job]) => {
      attempts.push(job.retryCount);
      if (attempts.length === 1) {
        await clearSoldeckSession(harness.pool);
        throw new Error('first attempt fails');
      }
    });
    const id = (await harness.boss.send(queue, {}, { retryLimit: 1, retryDelay: 1 }))!;
    await expect.poll(() => attempts, { timeout: WAIT_TIME_MS }).toEqual([0]);
    // The retry comes due while signed out: it is put back as a retry, with its one retry intact.
    await pause(4_000);
    expect(attempts).toEqual([0]);
    // The gate may be holding the job for a moment (taken, then put back), so wait for it to settle.
    await expect.poll(() => jobState(queue, id), { timeout: WAIT_TIME_MS }).toEqual({ state: 'retry', retry_count: 0 });
    expect(attempts).toEqual([0]);

    await saveSoldeckSession(harness.pool, A);
    await expect.poll(() => attempts, { timeout: WAIT_TIME_MS }).toEqual([0, 1]);
    await expect.poll(() => jobState(queue, id), { timeout: WAIT_TIME_MS }).toEqual({ state: 'completed', retry_count: 1 });
  });

  test('a real worker (the connection check) waits for sign-in and then checks the project', async () => {
    const target = await harness.targets.register({ projectId: 'example-dev', displayName: 'Development', defaultRegion: 'europe-west1' });
    harness.fake.setVerification(target, { status: 'healthy', diagnostics: [] });
    await harness.targets.verify(target.id);
    await harness.startWorker();
    await pause(2_500);
    expect(harness.fake.verifications).toEqual([]);
    expect((await harness.targets.list())[0].status).toBe('verifying');

    await saveSoldeckSession(harness.pool, A);
    await expect.poll(async () => (await harness.targets.list())[0].status, { timeout: WAIT_TIME_MS }).toBe('healthy');
    expect(harness.fake.verifications).toHaveLength(1);
  });

  test('a recurring sweep is skipped while paused, not kept, and runs again after sign-in', async () => {
    const queue = await newQueue();
    const sweep = vi.fn(async () => {});
    await runBackgroundSweep(harness.boss, queue, sweep);
    const tick = (await harness.boss.send(queue, {}))!;
    await expect.poll(() => jobState(queue, tick), { timeout: WAIT_TIME_MS }).toMatchObject({ state: 'completed' });
    expect(sweep).not.toHaveBeenCalled();

    await saveSoldeckSession(harness.pool, A);
    await harness.boss.send(queue, {});
    await expect.poll(() => sweep.mock.calls.length, { timeout: WAIT_TIME_MS }).toBe(1);
  });

  test('the sync scheduler and the branch poller do nothing while paused', async () => {
    // A database that refuses every query, and a GitHub client that refuses every call.
    const untouchable = new Proxy({}, { get: () => { throw new Error('the database was used while paused'); } }) as Pool;
    const git = new Proxy({}, { get: () => { throw new Error('GitHub was asked while paused'); } }) as GitHubProviderAdapter;
    expect(await runDiscoverySchedulerTick(untouchable, harness.boss)).toBe(0);
    expect(await pollGitHubBranches(untouchable, harness.boss, git, new AbortController().signal)).toEqual({ queued: [] });

    // Signed in, both go to work (nothing is due in this empty database).
    await saveSoldeckSession(harness.pool, A);
    await expect(runDiscoverySchedulerTick(untouchable, harness.boss)).rejects.toThrow('the database was used');
    expect(await runDiscoverySchedulerTick(harness.pool, harness.boss)).toBe(0);
    expect(await pollGitHubBranches(harness.pool, harness.boss, git, new AbortController().signal)).toEqual({ queued: [] });
  });

  test('a queue nobody gated runs as before (the test harness default)', async () => {
    const other = await createHarness();
    try {
      expect(await backgroundWorkAllowed(other.boss)).toBe(true);
      expect(await readSoldeckSession(other.pool)).toBeNull();
      const queue = `ungated-${randomUUID()}`;
      await other.boss.createQueue(queue);
      const seen: string[] = [];
      await other.boss.work(queue, { pollingIntervalSeconds: 0.5 }, async ([job]) => { seen.push(job.id); });
      const id = await other.boss.send(queue, {});
      await expect.poll(() => seen, { timeout: WAIT_TIME_MS }).toEqual([id]);
    } finally {
      await other.close();
    }
  });
});

describe('the GitHub webhook consumer', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('pulls and acknowledges nothing while paused', async () => {
    const fetchMock = vi.fn(async () => new Response('unexpected', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const sleeps: number[] = [];
    const warnings: string[] = [];
    let allowed = false;
    await consumeGitHubWebhookSubscription(
      {
        subscription: 'projects/example-project/subscriptions/github-webhook',
        secretVersion: 'projects/example-project/secrets/github-webhook/versions/1',
      },
      async () => { throw new Error('a delivery was accepted while paused'); },
      controller.signal,
      undefined,
      {
        mayPull: async () => allowed,
        pausedRetryIntervalMs: 5_000,
        logger: { log: () => {}, warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); } },
        sleep: async ms => {
          sleeps.push(ms);
          // Three paused rounds, then signed in for one round, then stop.
          if (sleeps.length === 3) {
            expect(fetchMock).not.toHaveBeenCalled();
            expect(warnings).toEqual([]);
            allowed = true;
          }
          if (sleeps.length === 4) controller.abort();
        },
      },
    );
    expect(sleeps.slice(0, 3)).toEqual([5_000, 5_000, 5_000]);
    // Once allowed it goes to work again (here it fails for lack of a Google sign-in, and says so).
    expect(warnings).toHaveLength(1);
  });
});

describe('GET /api/auth/session', () => {
  afterEach(() => setGoogleSessionDependencies(null));

  function install(gcloudAccount: string | null, sessionAccount: string | null, waitingWork = 0) {
    const accounts = new FakeAccountAccessAdapter();
    accounts.account = gcloudAccount;
    const store = createMemoryGoogleSessionStore(sessionAccount);
    store.waitingWork = waitingWork;
    setGoogleSessionDependencies({ accounts, store });
    return store;
  }
  const read = async () => (await (await sessionRoute.GET(linkedRequest('http://127.0.0.1:3000/api/auth/session'))).json()).backgroundWork;

  test('reports backgroundWork: running, signed out, and account changed, with the waiting count', async () => {
    install(A, A, 2);
    expect(await read()).toEqual({ paused: false, reason: null, waiting: 2 });
    install(A, null, 3);
    expect(await read()).toEqual({ paused: true, reason: 'signed_out', waiting: 3 });
    install(null, A);
    expect(await read()).toEqual({ paused: true, reason: 'signed_out', waiting: 0 });
    install(B, A, 4);
    expect(await read()).toEqual({ paused: true, reason: 'account_changed', waiting: 4 });

    // Confirming the new account resumes work; signing out pauses it again.
    const confirmed = await sessionRoute.POST(linkedRequest('http://127.0.0.1:3000/api/auth/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'continue', account: B }),
    }));
    expect((await confirmed.json()).backgroundWork).toEqual({ paused: false, reason: null, waiting: 4 });
    expect((await sessionRoute.DELETE(linkedRequest('http://127.0.0.1:3000/api/auth/session', { method: 'DELETE' }))).status).toBe(200);
    expect(await read()).toEqual({ paused: true, reason: 'signed_out', waiting: 4 });
  });

  test('says when GitHub pushes wait in a webhook queue (a subscription is configured)', async () => {
    install(A, null, 1);
    for (const name of ['SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION', 'SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION']) {
      vi.stubEnv(name, 'projects/shop/subscriptions/soldeck-github');
      try {
        expect(await read()).toEqual({ paused: true, reason: 'signed_out', waiting: 1, githubWebhookQueue: true });
      } finally {
        vi.unstubAllEnvs();
      }
    }
    vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION', '  ');
    try {
      expect(await read()).toEqual({ paused: true, reason: 'signed_out', waiting: 1 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a store that cannot count answers 0', async () => {
    const store = install(A, null);
    store.countWaitingWork = async () => { throw new Error('no queue tables yet'); };
    expect(await read()).toEqual({ paused: true, reason: 'signed_out', waiting: 0 });
  });
});
