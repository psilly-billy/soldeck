// Google's error answers, as the errors Soldeck throws: a refusal, a read that stayed unavailable after
// its retries, an API that is off. Every Google call turns its failure into one of these here.
import { googleErrorReason, googleRefusalMessage, isTermsOfServiceRefusal } from './gcp-denied';

export class GcpApiError extends Error {
  readonly status: number;
  readonly endpoint: string;
  /** For an API that is off (reason SERVICE_DISABLED): the service Google named as off, such as `run.googleapis.com`. */
  service?: string;

  constructor(message: string, status: number, endpoint: string, readonly reason?: string) {
    super(message);
    this.name = 'GcpApiError';
    this.status = status;
    this.endpoint = endpoint;
  }
}

/**
 * Google's answer when a project lists a region it cannot use: 403 with the ErrorInfo reason
 * LOCATION_POLICY_VIOLATED and "Permission denied on 'locations/<region>' (or it may not exist)."
 * Google gives it both for a region closed by an organisation policy (gcp.resourceLocations) and
 * for a region it has not opened to the project (such as me-central2, which adds "Access to the
 * region is unavailable"), also in a project with no organisation. Such a region counts as empty
 * only when no location policy applies to the project (`readLocationPolicy`).
 */
export function isClosedRegionAnswer(error: unknown): boolean {
  return error instanceof GcpApiError && error.status === 403 && error.reason === LOCATION_POLICY_VIOLATED;
}

/**
 * A read that Google still answered 429 or 5xx after its retries (transient-read.ts). Its message
 * names what could not be read and what to do; callers show it as it is.
 */
export class GcpReadUnavailableError extends GcpApiError {
  /** Read by `unavailableReadMessage` (packages/core), which other packages use without this class. */
  readonly unavailableRead = true;
  constructor(message: string, status: number, endpoint: string, reason?: string) {
    // Keeps the name GcpApiError: the web API answers every Google error by that name.
    super(message, status, endpoint, reason);
  }
}

export interface GcpErrorPayload {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ '@type'?: string; reason?: string }>;
    /** The older error format: `[{ reason: 'accessNotConfigured', domain: 'usageLimits', ... }]`. */
    errors?: Array<{ reason?: string; domain?: string; message?: string }>;
  };
}

/** The reason Soldeck gives a refusal because the account has not accepted the Google Cloud Terms of Service. */
export const TERMS_OF_SERVICE_REASON = 'TERMS_OF_SERVICE';

/** Google answers this for regions that an organization policy or regional restriction closes to the project. */
const LOCATION_POLICY_VIOLATED = 'LOCATION_POLICY_VIOLATED';

export function gcpErrorReason(payload: GcpErrorPayload | undefined): string | undefined {
  // An API that is off: the ErrorInfo reason SERVICE_DISABLED, or in the older error format (still
  // sent by some APIs, alone or next to the ErrorInfo) the reason `accessNotConfigured`.
  const reason = googleErrorReason(payload) ??
    (payload?.error?.errors?.some(entry => entry?.reason === 'accessNotConfigured') ? 'SERVICE_DISABLED' : undefined);
  if (reason === 'SERVICE_DISABLED' || reason === LOCATION_POLICY_VIOLATED || reason === 'USER_PROJECT_DENIED' ||
      reason === 'IAM_PERMISSION_DENIED') return reason;
  // The account has not accepted the Google Cloud Terms of Service (no single ErrorInfo reason for it).
  if (isTermsOfServiceRefusal(payload?.error?.message, payload?.error?.details)) return TERMS_OF_SERVICE_REASON;
  return undefined;
}

/**
 * The service an API-off answer names: ErrorInfo `metadata.service`, or in the older format the
 * service in the activation link (`…/apis/api/<service>/overview…`). Undefined when it names none.
 */
export function disabledServiceOf(payload: GcpErrorPayload | undefined): string | undefined {
  const pattern = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*\.googleapis\.com$/;
  for (const detail of payload?.error?.details ?? []) {
    const service = (detail as { metadata?: { service?: unknown } })?.metadata?.service;
    if (typeof service === 'string' && pattern.test(service)) return service;
  }
  const texts = [payload?.error?.message, ...(payload?.error?.errors ?? []).map(entry => entry?.message)];
  for (const text of texts) {
    const linked = typeof text === 'string' ? /\/apis\/api\/([a-z0-9.-]+)\//.exec(text)?.[1] : undefined;
    if (linked && pattern.test(linked)) return linked;
  }
  return undefined;
}

/** Google's message, or (for refusals) Google's reason in plain language. */
export function gcpErrorMessage(status: number, payload: GcpErrorPayload | undefined): string {
  return googleRefusalMessage(status, payload, `GCP API request failed with HTTP ${status}.`);
}

/**
 * The error `requestJson` throws when Google answers a read of an API that is off in the project:
 * 403 PERMISSION_DENIED with an ErrorInfo of reason SERVICE_DISABLED that names the service, its
 * title and the project (`consumer`), as Google sends it. A sync that already knows the API is off
 * (Service Usage, `SyncReadSession`) answers with this instead of asking.
 */
export function serviceDisabledError(projectId: string, service: string, serviceTitle: string, url: string): GcpApiError {
  const payload: GcpErrorPayload = { error: {
    code: 403, status: 'PERMISSION_DENIED',
    message: `${serviceTitle} has not been used in project ${projectId} before or it is disabled. Enable it by visiting `
      + `https://console.developers.google.com/apis/api/${service}/overview?project=${projectId} then retry.`,
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
      metadata: { service, serviceTitle, consumer: `projects/${projectId}` } } as { '@type': string; reason: string }],
  } };
  const error = new GcpApiError(gcpErrorMessage(403, payload), 403, url, gcpErrorReason(payload));
  error.service = service;
  return error;
}

export function sanitizeMessage(message: string, secretsToRedact: readonly string[]): string {
  const representations = secretsToRedact.filter(Boolean).flatMap(secret => [
    secret,
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret, 'utf8').toString('base64'),
    Buffer.from(secret, 'utf8').toString('base64url'),
  ]);
  const escaped = [...new Set(representations)].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return escaped.length ? message.replace(new RegExp(escaped.join('|'), 'g'), '[REDACTED]') : message;
}

export const DEFINITIVE_REJECTION_STATUSES = new Set([400, 401, 403, 404, 409, 412, 422]);
