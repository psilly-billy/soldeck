import { createHmac } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { GitHubProviderAdapter } from '../packages/core/src/deployments';
import {
  acceptPubSubWebhook,
  consumeGitHubWebhookSubscription,
  githubWebhookSubscriptionConfig,
  summarizeSubscriptionError,
} from '../apps/worker/src/github-webhook-subscription';
import { userCredentials } from '../packages/gcp/src/gcp-user-credentials';

/** The signed-in Google account's token (the process-wide credentials, stubbed). */
const useTestToken = () => vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('test-runtime-token');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('passes the original signature, body and delivery ID to the deployment store', async () => {
  const secret = 'test-secret';
  const git = new GitHubProviderAdapter(secret);
  const raw = Buffer.from(JSON.stringify({
    repository: { full_name: 'example/fixture' },
    ref: 'refs/heads/main',
    after: 'b'.repeat(40),
    sender: { login: 'test' },
    commits: [{ message: 'é 🙂' }],
  }) + '\n');
  const delivery = 'aa1db1fd-e6e9-4dae-9fa6-0f775be73c4d';
  const attributes = { signature: 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'), event: 'push', delivery };
  const publishTime = '2026-11-28T19:01:15.426Z';
  const message = { data: raw.toString('base64'), attributes, publishTime };
  const accept = async (headers: Headers, body: Uint8Array, github: GitHubProviderAdapter, receivedAt?: string) => {
    const push = await github.verifyPush(headers, body);
    expect(headers.get('x-github-delivery')).toBe(delivery);
    expect(body).toEqual(raw);
    expect(receivedAt).toBe(publishTime);
    expect(push).toMatchObject({ repo: 'example/fixture', branch: 'main' });
  };

  await expect(acceptPubSubWebhook(message, git, accept)).resolves.toBe(true);
  await expect(acceptPubSubWebhook({ ...message, data: Buffer.from('{}').toString('base64') }, git, accept)).resolves.toBe(false);
  await expect(acceptPubSubWebhook(message, git, async () => { throw new Error('database unavailable'); }))
    .rejects.toThrow('database unavailable');
});

test('requires a pinned secret version from the subscription project', () => {
  const subscription = 'projects/example-project/subscriptions/github-webhook';
  const secretVersion = 'projects/example-project/secrets/github-webhook/versions/1';
  expect(githubWebhookSubscriptionConfig({})).toBeUndefined();
  expect(() => githubWebhookSubscriptionConfig({ SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION: subscription })).toThrow('pinned secret');
  expect(githubWebhookSubscriptionConfig({
    SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION: subscription,
    SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION: secretVersion,
  })).toEqual({ subscription, secretVersion });
});

test('summarizeSubscriptionError strips tokens and keeps only sanitized reason', () => {
  expect(summarizeSubscriptionError(new Error('Failed with Bearer super-secret-token and ya29.abc_123'))).toBe(
    'Failed with Bearer [redacted] and [redacted]',
  );
  expect(summarizeSubscriptionError(new Error('Token ghp_secret12345 rejected\nsecret payload line'))).toBe(
    'Token [redacted] rejected',
  );
});

test('backs off exponentially up to 60s, deduplicates repeated error logs, logs on reason change or interval, and resets on success', async () => {
  useTestToken();
  const controller = new AbortController();
  const warnings: string[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  let clockMs = 0;
  let fetchCount = 0;

  // Scenario:
  // 1-4: 403 error (same reason -> logged once, backoff 5s, 10s, 20s, 40s)
  // 5: 403 error again after advancing past 5m repeat window -> logged again with suppressed count, backoff 60s
  // 6: 500 error (reason changed -> logged immediately, backoff capped at 60s)
  // 7-8: secret fetch 200 + pull 200 empty -> success resets backoff and error state
  // 9: 503 error after success -> logged immediately with reset 5s backoff, then abort
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    fetchCount += 1;
    if (fetchCount <= 5) return new Response('denied', { status: 403 });
    if (fetchCount === 6) return new Response('server error', { status: 500 });
    if (url.endsWith(':access')) {
      return Response.json({ payload: { data: Buffer.from('webhook-secret').toString('base64') } });
    }
    if (url.endsWith(':pull') && fetchCount === 8) {
      return Response.json({ receivedMessages: [] });
    }
    return new Response('unavailable', { status: 503 });
  }));

  await consumeGitHubWebhookSubscription(
    {
      subscription: 'projects/example-project/subscriptions/github-webhook',
      secretVersion: 'projects/example-project/secrets/github-webhook/versions/1',
    },
    async () => undefined,
    controller.signal,
    undefined,
    {
      initialBackoffMs: 5_000,
      maxBackoffMs: 60_000,
      logRepeatIntervalMs: 5 * 60_000,
      now: () => clockMs,
      logger: {
        log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      },
      sleep: async (ms: number) => {
        sleeps.push(ms);
        // Jump clock past the repeat interval right before attempt 5.
        if (sleeps.length === 4) {
          clockMs += 5 * 60_000;
        } else {
          clockMs += ms;
        }
        // Abort after the post-success 503 failure has slept once.
        if (fetchCount >= 9) controller.abort();
      },
    },
  );

  // Backoff sequence: 5s, 10s, 20s, 40s, 60s, 60s, then 500ms idle poll on success, then reset to 5s on next failure.
  expect(sleeps).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 500, 5_000]);

  // Warnings: initial 403, repeat 403 (with 3 suppressed), reason-changed 500, post-success 503.
  expect(warnings).toHaveLength(4);
  expect(warnings[0]).toContain('HTTP 403');
  expect(warnings[0]).not.toContain('test-runtime-token');
  expect(warnings[1]).toContain('HTTP 403');
  expect(warnings[1]).toContain('3 similar failures suppressed');
  expect(warnings[2]).toContain('HTTP 500');
  expect(warnings[3]).toContain('HTTP 503');
  expect(warnings[3]).toContain('Retrying in 5s');
  expect(logs).toContain('Soldeck GitHub webhook subscription configured');
});

test('logs HTTP 404 once with missing resource and env vars, waits quietly on a long interval, and recovers if it appears later', async () => {
  useTestToken();
  const controller = new AbortController();
  const warnings: string[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  let clockMs = 0;
  let step = 0;

  // Steps:
  // 1-3: secret version returns 404 -> logged ONCE, sleeps 15m each time (no repeat even after 45m).
  // 4-5: secret version returns 200, then subscription pull returns 404 -> logs missing subscription ONCE.
  // 6: subscription pull still 404 -> stays silent, sleeps 15m.
  // 7: subscription pull succeeds -> logs recovery and sleeps 500ms, then abort.
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    step += 1;
    if (step <= 3) return new Response('not found', { status: 404 });
    if (url.endsWith(':access')) {
      return Response.json({ payload: { data: Buffer.from('webhook-secret').toString('base64') } });
    }
    if (step <= 6) return new Response('subscription not found', { status: 404 });
    return Response.json({ receivedMessages: [] });
  }));

  await consumeGitHubWebhookSubscription(
    {
      subscription: 'projects/example-sandbox-project/subscriptions/soldeck-github-app-local',
      secretVersion: 'projects/example-sandbox-project/secrets/soldeck-github-app-hook/versions/2',
    },
    async () => undefined,
    controller.signal,
    undefined,
    {
      mode: 'app',
      notFoundRetryIntervalMs: 15 * 60_000,
      logRepeatIntervalMs: 5 * 60_000,
      now: () => clockMs,
      logger: {
        log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      },
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clockMs += ms;
        if (step >= 7) controller.abort();
      },
    },
  );

  expect(sleeps).toEqual([15 * 60_000, 15 * 60_000, 15 * 60_000, 15 * 60_000, 15 * 60_000, 500]);
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain('projects/example-sandbox-project/secrets/soldeck-github-app-hook/versions/2');
  expect(warnings[0]).toContain('SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION');
  expect(warnings[0]).toContain('SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION');
  expect(warnings[1]).toContain('projects/example-sandbox-project/subscriptions/soldeck-github-app-local');
  expect(warnings[1]).toContain('SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION');
  expect(logs.some(line => line.includes('is now reachable'))).toBe(true);
});
