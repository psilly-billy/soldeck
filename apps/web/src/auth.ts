import { DEFAULT_ORGANIZATION_ID } from '@soldeck/db';
import {
  INSTALL_CONFLICT_CODE, installConflictFromDatabaseError, isInstallConflictError,
} from '../../../packages/core/src/install-identity';
import {
  AuthorizationError,
  NotVisibleToAccountError,
  SignInRequiredError,
  type ActorContext,
} from '../../../packages/core/src/actor';
import { CONFIRMATION_REQUIRED_CODE, isOverrideRequiredError, OverrideRequiredError } from '../../../packages/core/src/overrides';
import { isWaitingForChangeError, WaitingForChangeError, WAITING_FOR_CHANGE_STATUS } from '../../../packages/core/src/waiting-for-change';
import { waitingForChangeBody } from './lib/waiting-for-change';

import { GoogleAccountChangedError, requireGoogleAccount } from './google-session';
import { assertRequestVisible, resolveHiddenProjects } from './project-scope';

/**
 * Who may use this Soldeck, and as whom.
 *
 * Soldeck runs on your own computer and has one way in: the Google account. Every request passes
 * two checks:
 * 1. It comes from this computer. Soldeck listens on 127.0.0.1 only, and refuses a request whose
 *    `Host` is not a loopback name or that another site's page sent (see `assertLocalRequest` and
 *    `assertRequestIsNotCrossSite`). No setting opens Soldeck to another machine.
 * 2. The Google account: Soldeck acts as the Google account gcloud is signed in as on this
 *    computer, once the user confirmed it (see google-session.ts). That account is the actor
 *    recorded in audit entries, and Google alone decides what it may do.
 *
 * The account also sees only the projects it can reach in Google Cloud (round 21, see
 * project-scope.ts): a request that names anything in another stored project is answered 404, and
 * the actor carries the hidden projects so that lists leave them out.
 */

/** The actor of a signed-in request: the Google account. */
export type SignedInActor = ActorContext & {
  googleEmail: string;
};

export class AuthConfigurationError extends Error {
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Refuses (HTTP 503) a way of running Soldeck that could reach beyond this computer: a production
 * build, or a declared bind address that is not loopback. Reads server settings only, never
 * caller-controlled request headers (Host, X-Forwarded-*). Nothing here can widen access.
 */
export function assertLocalOnlyConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv !== '' && nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new AuthConfigurationError('Soldeck runs on your own computer only. Start it with pnpm start.');
  }
  const bindAddress = env.SOLDECK_LOCAL_BIND_ADDRESS?.trim() || '127.0.0.1';
  if (!LOOPBACK_HOSTNAMES.has(bindAddress.toLowerCase())) {
    throw new AuthConfigurationError(
      'SOLDECK_LOCAL_BIND_ADDRESS must be a loopback address (127.0.0.1, ::1, or localhost).',
    );
  }
}

function hostnameOf(value: string): string | null {
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The first check, for every request: Soldeck is set up to serve this computer only (503
 * otherwise), and the `Host` is a loopback name (403 otherwise: another site's name pointed at
 * 127.0.0.1, DNS rebinding). Does not look at the Google account.
 */
export function assertLocalRequest(request: Request, env: NodeJS.ProcessEnv = process.env): void {
  assertLocalOnlyConfiguration(env);
  const host = request.headers.get('host')?.trim();
  if (!host) return;
  const hostname = hostnameOf(host);
  if (!hostname || !LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new AuthorizationError('Open Soldeck at http://127.0.0.1 or http://localhost on this computer.', 403);
  }
}

/**
 * Whoever reaches the loopback port acts as the signed-in Google account, and a web page open in
 * the same browser can reach that port too. So a state-changing request is refused (403) when it
 * carries what only a page on another site would send: an `Origin` that is not this server's own
 * loopback origin, or `Sec-Fetch-Site: cross-site` / `same-site` (a form or fetch from another
 * page). Command-line clients send neither header and are unaffected.
 */
export function assertRequestIsNotCrossSite(request: Request): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return;
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new AuthorizationError('Cross-site request rejected.', 403);
  }
  const origin = request.headers.get('origin')?.trim();
  if (origin) {
    const originHost = hostnameOf(origin);
    let sameOrigin = false;
    try {
      // The port must match too; the name may differ only between loopback names (127.0.0.1 and localhost).
      const expected = new URL(request.url);
      const actual = new URL(origin);
      sameOrigin = actual.protocol === expected.protocol &&
        (actual.port || (actual.protocol === 'https:' ? '443' : '80')) === (expected.port || (expected.protocol === 'https:' ? '443' : '80'));
    } catch {
      sameOrigin = false;
    }
    if (!originHost || !LOOPBACK_HOSTNAMES.has(originHost) || !sameOrigin) {
      throw new AuthorizationError('Cross-site request rejected.', 403);
    }
  }
}

/**
 * The request comes from this computer, and Soldeck is signed in: answers the signed-in Google
 * account. Throws `SignInRequiredError` (401 `sign_in_required`) when Soldeck is not signed in to
 * a Google account, or gcloud is now signed in as someone else. Does not look at where a browser
 * sent the request from; only a handler that checks the `Origin` itself calls this directly.
 */
export async function authenticateRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): Promise<SignedInActor> {
  assertLocalRequest(request, env);
  const account = await requireGoogleAccount({ now: nowMs });
  const reach = await resolveHiddenProjects(DEFAULT_ORGANIZATION_ID, account, nowMs);
  if (!reach) return { actor: account, googleEmail: account, organizationId: DEFAULT_ORGANIZATION_ID };
  const current = await assertRequestVisible(request, DEFAULT_ORGANIZATION_ID, reach);
  return {
    actor: account, googleEmail: account, organizationId: DEFAULT_ORGANIZATION_ID,
    ...(current.hiddenCloudTargetIds.length ? { hiddenCloudTargetIds: current.hiddenCloudTargetIds } : {}),
  };
}

/**
 * The one call every API handler makes: `const actor = await authorizeRequest(request);`.
 * `authenticateRequest`, and a state-changing request must not come from another site's page.
 * Soldeck has no roles, so there is no access level: Google decides what the account may do.
 * Without a request (server-side page code) it checks as a GET.
 */
export async function authorizeRequest(
  request?: Request,
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): Promise<SignedInActor> {
  const effectiveRequest = request ?? new Request('http://127.0.0.1/internal', { method: 'GET' });
  assertRequestIsNotCrossSite(effectiveRequest);
  return authenticateRequest(effectiveRequest, env, nowMs);
}

export function jsonNoStore(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'no-store');
  return Response.json(body, { ...init, headers });
}

/**
 * Every API route's error mapper calls `authErrorResponse` first, so this is also the one place
 * that answers an install-conflict refusal (round 15): the explicit checks' `InstallConflictError`
 * (or a domain error carrying `code: install_conflict`), and the guard trigger's raw Postgres error
 * (SQLSTATE SD409), which would otherwise surface as a 500. Always HTTP 409 with the plain refusal.
 */
export function installConflictResponse(error: unknown): Response | null {
  const refusal = installConflictFromDatabaseError(error) ?? (isInstallConflictError(error) ? error : null);
  if (!refusal || typeof refusal.message !== 'string' || !refusal.message) return null;
  return jsonNoStore({ error: refusal.message, code: INSTALL_CONFLICT_CODE }, { status: 409 });
}

/**
 * An overridable warning (packages/core/src/overrides.ts) as HTTP 409 `confirmation_required`.
 * Answered by `authErrorResponse`, so every route's error mapper handles it with no extra work.
 */
export function overrideRequiredResponse(error: unknown): Response | null {
  if (!isOverrideRequiredError(error)) return null;
  if (error instanceof OverrideRequiredError) return jsonNoStore(error.toBody(), { status: 409 });
  // A domain error that carries `code: confirmation_required` and its warnings.
  const message = (error as { message?: unknown }).message;
  return jsonNoStore({
    error: typeof message === 'string' && message ? message : 'Confirm to continue.',
    code: CONFIRMATION_REQUIRED_CODE,
    warnings: [...(error as unknown as { warnings: readonly unknown[] }).warnings],
  }, { status: 409 });
}

/**
 * A request that would have to wait for a running change (packages/db/src/change-queue.ts) as
 * HTTP 409 `waiting_for_change`: the sentence, what it waits for (`waitingFor`, with a link) and
 * when to send the same request again (`retryAfterSeconds`, also as `Retry-After`). Nothing was
 * changed. A bare PostgreSQL lock timeout (55P03) from a request path that sets its own limit is
 * answered the same way, without naming the change. Answered by `authErrorResponse`, so every
 * route's error mapper handles it.
 */
export function waitingForChangeResponse(error: unknown): Response | null {
  const waiting = isWaitingForChangeError(error) ? error
    : (error as { code?: unknown } | null)?.code === '55P03' ? new WaitingForChangeError(null, null) : null;
  if (!waiting) return null;
  const body = waitingForChangeBody(waiting);
  return jsonNoStore(body, { status: WAITING_FOR_CHANGE_STATUS, headers: { 'Retry-After': String(body.retryAfterSeconds) } });
}

export function authErrorResponse(error: unknown): Response | null {
  const installConflict = installConflictResponse(error);
  if (installConflict) return installConflict;
  const waiting = waitingForChangeResponse(error);
  if (waiting) return waiting;
  const override = overrideRequiredResponse(error);
  if (override) return override;
  if (error instanceof SignInRequiredError) {
    return jsonNoStore(error.toBody(), { status: 401 });
  }
  if (error instanceof GoogleAccountChangedError) {
    return jsonNoStore({ error: error.message, code: error.code, gcloudAccount: error.gcloudAccount }, { status: 409 });
  }
  if (error instanceof AuthConfigurationError) {
    return jsonNoStore({ error: error.message }, { status: 503 });
  }
  // Something in a project the signed-in account cannot reach: the same answer for every route.
  if (error instanceof NotVisibleToAccountError) {
    return jsonNoStore({ error: error.message }, { status: 404 });
  }
  if (error instanceof AuthorizationError) {
    return jsonNoStore({ error: error.message }, { status: error.status });
  }
  return null;
}
