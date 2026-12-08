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
import { RequestBodyTooLarge } from './json-body';
import { AuthConfigurationError, assertLocalRequest, assertRequestIsNotCrossSite } from './local-access';
import { assertRequestVisible, resolveHiddenProjects } from './project-scope';

export { AuthConfigurationError, assertLocalOnlyConfiguration, assertLocalRequest, assertRequestIsNotCrossSite } from './local-access';

/**
 * Who may use this Soldeck, and as whom.
 *
 * Soldeck runs on your own computer and has one way in: the Google account. Every request passes
 * three checks:
 * 1. It comes from this computer. Soldeck listens on 127.0.0.1 only, and refuses a request whose
 *    `Host` is not a loopback name or that another site's page sent (see `assertLocalRequest` and
 *    `assertRequestIsNotCrossSite` in local-access.ts). No setting opens Soldeck to another machine.
 * 2. It comes from this user of the computer: it carries the access key (local-access.ts). The
 *    proxy, `apiRoute` and `resolvePageAuth` check this before any code here runs.
 * 3. The Google account: Soldeck acts as the Google account gcloud is signed in as on this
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
 * `authenticateRequest`, and the request must not come from another page (`startedByAnotherPage`).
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
  // A body over the limit of its route (see `apiRoute` and json-body.ts).
  if (error instanceof RequestBodyTooLarge) {
    return jsonNoStore({ error: error.message }, { status: 413 });
  }
  return null;
}
