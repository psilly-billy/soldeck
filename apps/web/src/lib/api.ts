/** Browser-side helpers for calling Soldeck's JSON API routes. */
import {
  CONFIRM_OVERRIDES_FIELD, CONFIRMATION_REQUIRED_CODE, parseConfirmOverrides, type OverridableWarning, type OverrideCode,
} from '../../../../packages/core/src/overrides';
import { GCP_PERMISSION_DENIED_CODE } from '../../../../packages/core/src/gcp-permissions';
import { requestOverrideConfirmation } from './override-confirmation';
import { fetchWhenFree, WaitingStoppedError } from './change-queue';
import { plainMessage } from './plain-messages';

export class ApiError extends Error {
  readonly status: number;
  /** The body's `code` (`confirmation_required`, `sign_in_required`, `gcp_permission_denied`…), when it has one. */
  readonly code?: string;
  /** The parsed JSON error body, or null. */
  readonly body: unknown;
  /** The id of the failed request, when the server answered an error it did not foresee (HTTP 500). */
  readonly requestId?: string;

  constructor(message: string, status: number, body: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    const code = body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
    if (typeof code === 'string') this.code = code;
    const requestId = body && typeof body === 'object' ? (body as { requestId?: unknown }).requestId : undefined;
    if (typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(requestId)) this.requestId = requestId;
  }
}

/**
 * While another change runs in the same project the request waits, with the reason shown, and is
 * sent again by itself (see lib/change-queue.ts). It rejects with `WaitingStoppedError` when the
 * user stops waiting.
 */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchWhenFree(url, { cache: 'no-store', ...init });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // The server's `error` is passed through untouched (Google's reason included).
    const message = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : `Request failed (${response.status}). Try again.`;
    throw new ApiError(message, response.status, data);
  }
  if (data === null && response.status !== 204) {
    throw new ApiError('The server returned an invalid JSON response. Try again.', response.status);
  }
  return data as T;
}

/** Sends a JSON body. `method` defaults to POST. */
export function sendJson<T>(url: string, body: unknown, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetchJson<T>(url, {
    method: 'POST',
    ...init,
    headers,
    body: JSON.stringify(body),
  });
}

/** The user chose Cancel in the "Are you sure?" dialog. Callers may ignore it silently. */
export class OverrideCancelledError extends Error {
  readonly cancelled = true;

  constructor() {
    super('Cancelled.');
    this.name = 'OverrideCancelledError';
  }
}

/** True for Cancel in "Are you sure?" and for "Stop waiting" behind another change: nothing was done either way. */
export function isOverrideCancelled(error: unknown): error is OverrideCancelledError {
  return error instanceof OverrideCancelledError || error instanceof WaitingStoppedError;
}

/** The warnings of a 409 `confirmation_required` answer, or null for any other error. */
export function overrideWarnings(error: unknown): OverridableWarning[] | null {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== CONFIRMATION_REQUIRED_CODE) return null;
  const warnings = (error.body as { warnings?: unknown }).warnings;
  if (!Array.isArray(warnings)) return null;
  const valid = warnings.filter((warning): warning is OverridableWarning =>
    Boolean(warning) && typeof warning.code === 'string' && typeof warning.message === 'string');
  return valid.length ? valid : null;
}

/** Rounds of "Are you sure?" for one action before giving up (the server keeps asking). */
const MAX_OVERRIDE_ROUNDS = 5;

/**
 * `sendJson` for actions that may raise overridable warnings. When the server answers 409
 * `confirmation_required`, ONE "Are you sure?" dialog lists every warning; on Confirm the same
 * request is sent again with `confirmOverrides` naming the accepted codes (and again if the server
 * then asks about another warning). On Cancel it rejects with `OverrideCancelledError`:
 *
 *   try {
 *     await sendWithOverrides(`/api/buckets/${id}`, { confirmation: name }, { method: 'DELETE' });
 *   } catch (error) {
 *     if (isOverrideCancelled(error)) return;
 *     setError(errorMessage(error, 'Could not delete the bucket.'));
 *   }
 *
 * A body that is not a plain object (or no body) is sent as `{ confirmOverrides: [...] }` once
 * warnings were accepted. The dialog host is mounted once in the root layout.
 *
 * A caller whose own dialog already asked ("Delete this service?") sends that answer in the body,
 * `{ confirmOverrides: ['permanent_delete'] }`; it is kept on every retry, so the user is not asked twice.
 */
export async function sendWithOverrides<T>(url: string, body?: unknown, init?: RequestInit): Promise<T> {
  const confirmed = new Set<OverrideCode>(parseConfirmOverrides(body));
  for (let round = 0; ; round++) {
    const payload = confirmed.size === 0 || round === 0
      ? body
      : body && typeof body === 'object' && !Array.isArray(body)
        ? { ...(body as Record<string, unknown>), [CONFIRM_OVERRIDES_FIELD]: [...confirmed] }
        : { [CONFIRM_OVERRIDES_FIELD]: [...confirmed] };
    try {
      return payload === undefined
        ? await fetchJson<T>(url, { method: 'POST', ...init })
        : await sendJson<T>(url, payload, init);
    } catch (error) {
      const warnings = overrideWarnings(error);
      if (!warnings) throw error;
      const fresh = warnings.filter(warning => !confirmed.has(warning.code));
      // The server asks again about warnings already accepted: do not loop.
      if (!fresh.length || round >= MAX_OVERRIDE_ROUNDS) throw error;
      const accepted = await requestOverrideConfirmation(warnings);
      if (accepted === null) throw error;
      if (!accepted) throw new OverrideCancelledError();
      for (const warning of warnings) confirmed.add(warning.code);
    }
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * The sentence for an action Google refused at run time (`code: gcp_permission_denied`), or null
 * for any other error. The server's `error` is used as is; when it is empty the sentence is built
 * from `permission` and `project`.
 */
export function deniedMessage(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== GCP_PERMISSION_DENIED_CODE) return null;
  if (error.message) return error.message;
  const { permission, project } = (error.body ?? {}) as { permission?: unknown; project?: unknown };
  if (typeof permission === 'string' && permission) {
    return `Your Google account doesn't have ${permission} in ${typeof project === 'string' && project ? project : 'this project'}.`;
  }
  return 'Google Cloud refused this action for your Google account.';
}

/** The error's message in plain language (see `plainMessage`), or `fallback`. Google's refusals are shown as sent. */
export function errorMessage(error: unknown, fallback: string): string {
  const denied = deniedMessage(error);
  if (denied) return denied;
  const message = error instanceof Error && error.message ? plainMessage(error.message) : fallback;
  // An error the server did not foresee: its cause is in the terminal, next to this id.
  return error instanceof ApiError && error.requestId
    ? `${message} The terminal where Soldeck runs shows why (request ${error.requestId}).`
    : message;
}
