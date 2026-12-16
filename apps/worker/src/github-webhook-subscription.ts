import { setTimeout as delay } from 'node:timers/promises';
import { GitHubProviderAdapter, InvalidDeploymentConfig, WebhookVerificationError } from '@soldeck/core';
import type { GitHubAppClient } from '@soldeck/core/github-app';
import { isUserProjectDenied } from '@soldeck/gcp/gcp-denied';
import {
  getUserAccessToken, invalidateUserCredentials, quotaProjectFor, rememberQuotaProjectRefused,
} from '@soldeck/gcp/gcp-user-credentials';
import { readGoogleError, readGoogleJson } from '@soldeck/gcp/google-json';

interface ReceivedMessage {
  ackId: string;
  message: { data?: string; attributes?: Record<string, string>; publishTime?: string };
}

type AcceptWebhook = (headers: Headers, body: Uint8Array, git: GitHubProviderAdapter, receivedAt?: string) => Promise<unknown>;

type WebhookResourceKind = 'secret_version' | 'subscription';

class CloudRequestError extends Error {
  constructor(
    readonly status: number,
    readonly resourceKind?: WebhookResourceKind,
    readonly resourceName?: string,
  ) {
    super(`Google Cloud request returned HTTP ${status}`);
    this.name = 'CloudRequestError';
  }
}

export interface WebhookSubscriptionOptions {
  mode?: 'repository' | 'app';
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  logRepeatIntervalMs?: number;
  notFoundRetryIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  logger?: Pick<Console, 'log' | 'warn'>;
  /**
   * Asked before every pull. While it answers false (nobody is signed in to Soldeck) nothing is read
   * from Google and no message is pulled or acknowledged, so deliveries wait in the subscription.
   */
  mayPull?: () => Promise<boolean>;
  pausedRetryIntervalMs?: number;
}

const DEFAULT_INITIAL_BACKOFF_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_LOG_REPEAT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_NOT_FOUND_RETRY_INTERVAL_MS = 15 * 60_000;
const DEFAULT_PAUSED_RETRY_INTERVAL_MS = 5_000;

function formatQuietInterval(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

/**
 * Formats an error into a short, safe log reason (HTTP status and sanitized message only).
 * Never includes tokens, secrets, headers, or request/response payloads.
 */
export function summarizeSubscriptionError(error: unknown): string {
  if (error instanceof CloudRequestError) {
    return `HTTP ${error.status}`;
  }
  if (error instanceof Error) {
    const firstLine = (error.message || error.name || 'Unknown error').split(/\r?\n/, 1)[0] ?? '';
    const sanitized = firstLine
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\bya29\.[\w.~+/=-]+/gi, '[redacted]')
      .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    return sanitized || error.name || 'Unknown error';
  }
  return 'Unknown error';
}

async function cloudRequest<T>(
  url: string,
  signal: AbortSignal,
  body?: object,
  resource?: { kind: WebhookResourceKind; name: string },
  projectId?: string,
): Promise<T> {
  let retriedAuth = false;
  let retriedQuota = false;
  for (;;) {
    const token = await getUserAccessToken();
    const quotaProject = quotaProjectFor(projectId);
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(quotaProject ? { 'x-goog-user-project': quotaProject } : {}),
    };
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(95_000)]),
      redirect: 'error',
    });
    if (response.ok) return await readGoogleJson<T>(response);
    if (response.status === 403 && quotaProject && !retriedQuota) {
      const errorPayload = await readGoogleError(response);
      if (isUserProjectDenied(errorPayload)) {
        rememberQuotaProjectRefused(quotaProject);
        retriedQuota = true;
        continue;
      }
      throw new CloudRequestError(response.status, resource?.kind, resource?.name);
    }
    await response.body?.cancel();
    if (response.status !== 401 || retriedAuth) {
      throw new CloudRequestError(response.status, resource?.kind, resource?.name);
    }
    retriedAuth = true;
    invalidateUserCredentials();
  }
}

export async function acceptPubSubWebhook(
  { data, attributes, publishTime }: ReceivedMessage['message'],
  git: GitHubProviderAdapter,
  accept: AcceptWebhook,
): Promise<boolean> {
  if (!data || attributes?.event !== 'push' || !attributes.delivery || !attributes.signature) return false;
  try {
    const headers = new Headers({
      'x-github-delivery': attributes.delivery,
      'x-github-event': attributes.event,
      'x-hub-signature-256': attributes.signature,
    });
    await accept(headers, Buffer.from(data, 'base64'), git, publishTime);
    return true;
  } catch (error) {
    if (error instanceof WebhookVerificationError || error instanceof InvalidDeploymentConfig || error instanceof SyntaxError) return false;
    throw error;
  }
}

export function githubWebhookSubscriptionConfig(env: Readonly<Record<string, string | undefined>>, mode: 'repository' | 'app' = 'repository') {
  const prefix = mode === 'app' ? 'SOLDECK_GITHUB_APP_WEBHOOK_' : 'SOLDECK_GITHUB_WEBHOOK_';
  const subscription = env[`${prefix}SUBSCRIPTION`]?.trim();
  if (!subscription) return undefined;
  const secretVersion = env[`${prefix}SECRET_VERSION`]?.trim();
  const subscriptionProject = subscription.match(/^projects\/([a-z0-9-]+)\/subscriptions\/[\w.-]+$/)?.[1];
  const secretProject = secretVersion?.match(/^projects\/([a-z0-9-]+)\/secrets\/[\w-]+\/versions\/[1-9][0-9]*$/)?.[1];
  if (!subscriptionProject || !secretVersion || subscriptionProject !== secretProject) {
    throw new Error('Configure the webhook subscription and a pinned secret version in the same Google Cloud project.');
  }
  return { subscription, secretVersion };
}

export async function consumeGitHubWebhookSubscription(
  { subscription, secretVersion }: NonNullable<ReturnType<typeof githubWebhookSubscriptionConfig>>,
  accept: AcceptWebhook,
  signal: AbortSignal,
  app?: GitHubAppClient,
  options: WebhookSubscriptionOptions = {},
) {
  const endpoint = `https://pubsub.googleapis.com/v1/${subscription}`;
  const projectId = subscription.match(/^projects\/([a-z0-9-]+)\/subscriptions\/[\w.-]+$/)?.[1];
  const mode = options.mode ?? (app ? 'app' : 'repository');
  const envPrefix = mode === 'app' ? 'SOLDECK_GITHUB_APP_WEBHOOK_' : 'SOLDECK_GITHUB_WEBHOOK_';
  const subscriptionEnvVar = `${envPrefix}SUBSCRIPTION`;
  const secretEnvVar = `${envPrefix}SECRET_VERSION`;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const logRepeatIntervalMs = options.logRepeatIntervalMs ?? DEFAULT_LOG_REPEAT_INTERVAL_MS;
  const notFoundRetryIntervalMs = options.notFoundRetryIntervalMs ?? DEFAULT_NOT_FOUND_RETRY_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number, abortSignal: AbortSignal) => delay(ms, undefined, { signal: abortSignal }));
  const logger = options.logger ?? console;

  let git: GitHubProviderAdapter | undefined;
  let backoffMs = initialBackoffMs;
  let lastErrorReason: string | null = null;
  let lastErrorLoggedAt = -Infinity;
  let suppressedErrors = 0;
  let notFoundLoggedKey: string | null = null;

  while (!signal.aborted) {
    try {
      if (options.mayPull && !(await options.mayPull())) {
        await sleep(options.pausedRetryIntervalMs ?? DEFAULT_PAUSED_RETRY_INTERVAL_MS, signal);
        continue;
      }
      if (!git) {
        const { payload } = await cloudRequest<{ payload?: { data?: string } }>(
          `https://secretmanager.googleapis.com/v1/${secretVersion}:access`,
          signal,
          undefined,
          { kind: 'secret_version', name: secretVersion },
          projectId,
        );
        const secret = Buffer.from(payload?.data ?? '', 'base64').toString('utf8');
        if (!secret) throw new Error('The GitHub webhook secret version is empty.');
        git = new GitHubProviderAdapter(secret, process.env.SOLDECK_GITHUB_TOKEN?.trim(), app, app ? 'app' : 'repository');
        logger.log('Soldeck GitHub webhook subscription configured');
      }

      const { receivedMessages } = await cloudRequest<{ receivedMessages?: ReceivedMessage[] }>(
        `${endpoint}:pull`,
        signal,
        { maxMessages: 1 },
        { kind: 'subscription', name: subscription },
        projectId,
      );
      for (const { message, ackId } of receivedMessages ?? []) {
        const accepted = await acceptPubSubWebhook(message, git, accept);
        if (!accepted) logger.warn('Discarded invalid GitHub webhook message');
        await cloudRequest(
          `${endpoint}:acknowledge`,
          signal,
          { ackIds: [ackId] },
          { kind: 'subscription', name: subscription },
          projectId,
        );
        if (accepted) logger.log('Processed GitHub webhook delivery', message.attributes?.delivery);
      }

      // Reset retry backoff and error deduplication after a clean iteration.
      backoffMs = initialBackoffMs;
      lastErrorReason = null;
      lastErrorLoggedAt = -Infinity;
      suppressedErrors = 0;
      if (notFoundLoggedKey !== null) {
        logger.log(`Soldeck GitHub webhook subscription "${subscription}" is now reachable`);
        notFoundLoggedKey = null;
      }

      if (!receivedMessages?.length) await sleep(500, signal);
    } catch (error) {
      if (signal.aborted) break;

      if (error instanceof CloudRequestError && error.status === 404) {
        // HTTP 404 means the configured Secret Manager version or Pub/Sub subscription does not exist.
        // Log once with actionable env var names and re-check quietly at a long interval.
        backoffMs = initialBackoffMs;
        lastErrorReason = null;
        lastErrorLoggedAt = -Infinity;
        suppressedErrors = 0;

        const key = `${error.resourceKind ?? 'resource'}:${error.resourceName ?? ''}`;
        if (notFoundLoggedKey !== key) {
          const what = error.resourceKind === 'secret_version'
            ? `GitHub webhook secret version "${secretVersion}"`
            : `GitHub webhook Pub/Sub subscription "${subscription}"`;
          const vars = error.resourceKind === 'secret_version'
            ? `${secretEnvVar} and ${subscriptionEnvVar}`
            : `${subscriptionEnvVar} and ${secretEnvVar}`;
          logger.warn(
            `${what} was not found (HTTP 404). Check or unset ${vars}; re-checking quietly every ${formatQuietInterval(notFoundRetryIntervalMs)}.`,
          );
          notFoundLoggedKey = key;
        }
        await sleep(notFoundRetryIntervalMs, signal).catch(() => {});
        continue;
      }

      notFoundLoggedKey = null;
      const reason = summarizeSubscriptionError(error);
      const currentTime = now();
      const reasonChanged = reason !== lastErrorReason;
      const repeatDue = currentTime - lastErrorLoggedAt >= logRepeatIntervalMs;
      const waitMs = backoffMs;
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2);

      if (reasonChanged || repeatDue) {
        const suppressedNote = suppressedErrors > 0 ? ` (${suppressedErrors} similar failures suppressed)` : '';
        logger.warn(
          `GitHub webhook subscription request or processing failed (${reason}). Retrying in ${Math.round(waitMs / 1000)}s.${suppressedNote}`,
        );
        lastErrorReason = reason;
        lastErrorLoggedAt = currentTime;
        suppressedErrors = 0;
      } else {
        suppressedErrors += 1;
      }

      await sleep(waitMs, signal).catch(() => {});
    }
  }
}
