/**
 * Reads from Google Cloud that are safe to repeat, and the one retry every such read goes through.
 *
 * Google answers 429 (RESOURCE_EXHAUSTED) when a per-minute quota is used up, some older APIs answer
 * 403 with the reason `rateLimitExceeded` for the same thing, and 5xx when a server is briefly
 * unavailable; all of these pass within seconds. A read that failed that way is tried again a few
 * times after a short wait, instead of failing the step it belongs to. Anything else (403, 404, 409,
 * a credentials error) is answered at once.
 *
 * Every Google API call in Soldeck goes through `GcpUserTokenProvider.requestJson` (which uses
 * `readWithRetry` for reads) or `googleFetch` below. tests/google-read-retry-guard.test.ts fails when
 * a new call sends a request some other way. Writes are sent once: a write that timed out or got a
 * 5xx may have been done, and repeating it is a decision for the caller, not for this module.
 *
 * One kind of write is the exception (`isEtagGuardedWrite`): an IAM policy write or a Cloud Run
 * traffic change that carries the etag of what it was computed from. Google applies it only while
 * the resource still has that etag, so sending it again can never apply it twice or over someone
 * else's change. Such a write is tried again only after an answer that says it was not done (429,
 * 503, a rate-limit 403), never after a timeout or a network error, and never after a 409/412. A
 * 503 can still hide a change that landed: then the resend gets 409/412 for the etag the first try
 * moved on. So a 409/412 after a resend is checked by reading the resource back
 * (`sendEtagGuardedWrite`): if it already holds what was sent, the write succeeded; if the read-back
 * fails, the outcome is unknown (answered 503), never "rejected". A Cloud Run revision delete goes
 * the same way for another reason: deleting a revision cannot be done twice (see `isEtagGuardedWrite`).
 *
 * Time: one read takes at most `MAX_GOOGLE_READ_MS` (45 s) in all, every try and wait included;
 * each try is cut to what is left of it. `GcpUserTokenProvider.requestJson` shares one such budget
 * across its re-sends after a sign-in refresh or a quota-project refusal.
 */

import { parseGoogleError, readGoogleBody } from './google-json';

/** Waits before the second, third and fourth try: 2 s, 5 s, 10 s (17 s in all, more when Google asks with Retry-After). */
export const TRANSIENT_READ_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];
/** Longest wait a Retry-After header can ask for. */
const MAX_RETRY_AFTER_MS = 30_000;
/** All the waits of one read together never exceed this. */
export const MAX_TRANSIENT_READ_WAIT_MS = 45_000;
/**
 * The whole time one read may take: every try and every wait. Web requests that read Google wait
 * for this at most (plus a moment for a last try, `MIN_TRY_MS`).
 */
export const MAX_GOOGLE_READ_MS = 45_000;
/** A try is not started with less time than this left. */
const MIN_TRY_MS = 1_000;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
/** Reasons Google gives for a rate limit when it answers 403 instead of 429 (Cloud Storage, older APIs). */
const RATE_LIMIT_REASONS = new Set(['ratelimitexceeded', 'userratelimitexceeded', 'rate_limit_exceeded']);

export interface TransientReadOptions {
  delaysMs?: readonly number[];
  /** Waits between tries; it gets the caller's signal, so a cancelled request stops waiting. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The caller's own signal (a cancel, or the deadline of the whole step). Never retried past it. */
  signal?: AbortSignal | null;
  /** Bound on all waits together (default 45 s). */
  maxWaitMs?: number;
  /** When the whole read must be over, tries and waits included (default: `MAX_GOOGLE_READ_MS` from now). */
  deadlineAt?: number;
  /** Clock (tests). */
  now?: () => number;
  /**
   * Try again only after an answer that says nothing was done (429, 503, a rate-limit 403); answer
   * anything else, and a timeout or network error, at once. For etag-guarded writes.
   */
  notDoneOnly?: boolean;
}

export const isTransientStatus = (status: number) => TRANSIENT_STATUSES.has(status);

/**
 * A network failure or a timeout of the request itself (fetch rejects with TypeError, AbortError or
 * TimeoutError). A redirect refused by `redirect: 'error'` also rejects with TypeError ("fetch
 * failed", caused by "unexpected redirect"): that answer does not change by asking again.
 */
function transientFailure(error: unknown) {
  if (error instanceof TypeError) return !/redirect/i.test(String((error.cause as { message?: unknown } | undefined)?.message ?? ''));
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** Google's rate-limit answer in a JSON error body: RESOURCE_EXHAUSTED, or a rate-limit reason. */
export function isRateLimitPayload(payload: unknown): boolean {
  const error = (payload as { error?: { status?: unknown; errors?: unknown; details?: unknown } } | null | undefined)?.error;
  if (!error || typeof error !== 'object') return false;
  if (error.status === 'RESOURCE_EXHAUSTED') return true;
  const reasons = [
    ...(Array.isArray(error.errors) ? error.errors : []),
    ...(Array.isArray(error.details) ? error.details : []),
  ].map(entry => (entry as { reason?: unknown } | null)?.reason).filter((reason): reason is string => typeof reason === 'string');
  return reasons.some(reason => RATE_LIMIT_REASONS.has(reason.toLowerCase()));
}

/** Answers that say Google did not do the request: a quota (429, or a rate-limit 403) or 503 UNAVAILABLE. */
function notDoneAnswer(status: number, payload?: unknown): boolean {
  return status === 429 || status === 503 || (status === 403 && isRateLimitPayload(payload));
}

/** Whether a failed answer is one that passes by itself: 408, 429, 5xx, or a 403 that is really a rate limit. */
export function isTransientAnswer(status: number, payload?: unknown): boolean {
  return isTransientStatus(status) || (status === 403 && isRateLimitPayload(payload));
}

function retryAfterMs(headers: Headers): number | null {
  const header = headers.get('retry-after');
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

/** True when the caller's own deadline ran out (not a cancel by the user). */
function deadlinePassed(signal: AbortSignal | null | undefined) {
  return !!signal?.aborted && (signal.reason as { name?: unknown } | undefined)?.name === 'TimeoutError';
}

/**
 * Waits `ms`, or less when `signal` aborts first (it does not throw: the loop decides what an abort
 * means). Under the test runner the default wait is skipped, so a fake that answers 429 or 503 does
 * not make every test wait 17 seconds; the tries still happen. Tests of the waits pass their own `sleep`.
 */
function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted || process.env.VITEST === 'true') return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** The answer as it was, with its body read already (so its status, headers and body can still be used). */
async function settled(response: Response): Promise<{ response: Response; payload: unknown }> {
  const text = await response.text().catch(() => '');
  const payload = parseGoogleError(text);
  const copy = new Response(response.status === 204 || response.status === 304 ? null : text,
    { status: response.status, statusText: response.statusText, headers: response.headers });
  return { response: copy, payload };
}

/**
 * Sends a read and returns its answer, trying again after 429, 5xx, a rate-limit 403, a network
 * error or a timeout. `send` must build a new request each time (a request body or signal cannot be
 * reused; give each try its own timeout). The last answer is returned as it is, so the caller's own
 * error message still names its HTTP status. Waits follow Retry-After when Google sends one, and all
 * waits together stay within `maxWaitMs`. A cancel by the caller stops at once; when the caller's
 * own deadline passes during a wait, the last answer is returned.
 */
export async function readWithRetry(send: (tryMs: number) => Promise<Response>, options: TransientReadOptions = {}): Promise<Response> {
  const delays = options.delaysMs ?? TRANSIENT_READ_DELAYS_MS;
  const signal = options.signal ?? undefined;
  const pauseFor = (ms: number) => (options.sleep ? (signal ? options.sleep(ms, signal) : options.sleep(ms)) : wait(ms, signal));
  const now = options.now ?? Date.now;
  const deadlineAt = options.deadlineAt ?? now() + MAX_GOOGLE_READ_MS;
  /** How long the next wait may be so that a try still fits in the read's time (negative: no more tries). */
  const room = () => deadlineAt - now() - MIN_TRY_MS;
  let budget = options.maxWaitMs ?? MAX_TRANSIENT_READ_WAIT_MS;
  let last: Response | undefined;
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      // Each try is cut to what is left of the read's time.
      response = await send(Math.max(MIN_TRY_MS, deadlineAt - now()));
    } catch (error) {
      if (signal?.aborted && !deadlinePassed(signal)) throw error;
      // A write that timed out or lost its connection may have been done: never sent again.
      if (options.notDoneOnly) throw error;
      if (attempt >= delays.length || budget <= 0 || room() < 0 || deadlinePassed(signal) || !transientFailure(error)) throw error;
      const pause = Math.min(delays[attempt]!, budget, room());
      budget -= pause;
      await pauseFor(pause);
      if (signal?.aborted && !deadlinePassed(signal)) throw signal.reason;
      if (deadlinePassed(signal)) throw error;
      continue;
    }
    if (response.ok || attempt >= delays.length || budget <= 0 || room() < 0) return response;
    if (!isTransientStatus(response.status) && response.status !== 403) return response;
    const { response: copy, payload } = await settled(response);
    if (!(options.notDoneOnly ? notDoneAnswer(copy.status, payload) : isTransientAnswer(copy.status, payload))) return copy;
    last = copy;
    const pause = Math.min(Math.max(delays[attempt]!, retryAfterMs(copy.headers) ?? 0), budget, room());
    budget -= pause;
    await pauseFor(pause);
    if (signal?.aborted) {
      if (deadlinePassed(signal)) return last;
      throw signal.reason;
    }
  }
}

/** POST methods that only read (IAM and organisation policy and permission checks, log and resource searches). */
const READ_ONLY_POST = /(?::getIamPolicy|:getEffectiveOrgPolicy|:testIamPermissions|\/entries:list|:search|:searchAllResources|:searchAllIamPolicies|:batchGet)$/;

/** Whether a request to Google only reads: GET or HEAD, or a POST method that only reads. */
export function isGoogleRead(method: string | undefined, url: string): boolean {
  const verb = (method ?? 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return true;
  if (verb !== 'POST') return false;
  let path: string;
  try { path = new URL(url).pathname; } catch { return false; }
  return READ_ONLY_POST.test(decodeURIComponent(path));
}

/**
 * A write Google applies only while the resource still has the etag the write carries, and that
 * sets an IAM policy or Cloud Run traffic:
 * - `POST …:setIamPolicy` with `policy.etag` (Resource Manager, Artifact Registry, Cloud Run, IAM, …);
 * - `PUT storage.googleapis.com/storage/v1/b/{bucket}/iam` with `etag` (Cloud Storage bucket IAM);
 * - `PATCH run.googleapis.com/v2/projects/…/services/{service}` with `etag` and `traffic`;
 * - `DELETE run.googleapis.com/v2/projects/…/services/{service}/revisions/{revision}` (image
 *   cleanup). Not etag-guarded (Cloud Run ignores an etag there), but it cannot be done twice: sent
 *   again it finds the revision gone (404), which the caller counts as deleted, or Cloud Run
 *   refuses it because the revision became the latest created or serves traffic. It is not read
 *   back after a 409/412.
 * Without a non-empty etag in the body, the other writes are not guarded, and are sent once.
 */
export function isEtagGuardedWrite(method: string | undefined, url: string, body: unknown): boolean {
  const verb = (method ?? 'GET').toUpperCase();
  if (verb === 'DELETE') {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    return parsed.hostname === 'run.googleapis.com' && body === undefined &&
      /^\/v2\/projects\/[^/]+\/locations\/[^/]+\/services\/[^/]+\/revisions\/[^/:]+$/.test(decodeURIComponent(parsed.pathname));
  }
  if (typeof body !== 'string') return false;
  let parsed: URL;
  let payload: Record<string, unknown>;
  try {
    parsed = new URL(url);
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    payload = value as Record<string, unknown>;
  } catch {
    return false;
  }
  const path = decodeURIComponent(parsed.pathname);
  const hasEtag = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  if (verb === 'POST' && path.endsWith(':setIamPolicy')) {
    const policy = payload.policy as { etag?: unknown } | null | undefined;
    return !!policy && typeof policy === 'object' && hasEtag(policy.etag);
  }
  if (verb === 'PUT' && parsed.hostname === 'storage.googleapis.com' && /^\/storage\/v1\/b\/[^/]+\/iam$/.test(path)) {
    return hasEtag(payload.etag);
  }
  if (verb === 'PATCH' && parsed.hostname === 'run.googleapis.com' &&
      /^\/v2\/projects\/[^/]+\/locations\/[^/]+\/services\/[^/:]+$/.test(path)) {
    return hasEtag(payload.etag) && Array.isArray(payload.traffic);
  }
  return false;
}

export interface GoogleFetchOptions extends Omit<TransientReadOptions, 'signal'> {
  /** Timeout of each try (default 15 s; 0 for none, only for a caller that bounds the request itself). */
  timeoutMs?: number;
  /**
   * Retry a POST that is not a read by its address but is safe to send again because Google
   * deduplicates it (a BigQuery query with its own `requestId`). Never for anything else.
   */
  idempotent?: boolean;
}

/**
 * The one way module code sends a request to a Google API itself (instead of through
 * `GcpUserTokenProvider.requestJson`). A read is retried as `readWithRetry` describes, each try with
 * its own timeout; an etag-guarded write (`isEtagGuardedWrite`) only after 429/503; anything else is
 * sent once. A redirect is an error, so the token goes only to
 * the address asked for. `init.signal` is the caller's signal (cancel or step deadline).
 */
export function googleFetch(
  fetchImpl: typeof fetch, url: string, init: RequestInit = {}, options: GoogleFetchOptions = {},
): Promise<Response> {
  const { timeoutMs = 15_000, idempotent = false, ...retry } = options;
  const caller = init.signal ?? undefined;
  const deadlineAt = retry.deadlineAt ?? (retry.now ?? Date.now)() + MAX_GOOGLE_READ_MS;
  // `tryMs`: what is left of the read's time (only for a retried request).
  const sendOnce = (tryMs?: number) => {
    const ms = tryMs === undefined ? timeoutMs : timeoutMs > 0 ? Math.min(timeoutMs, tryMs) : tryMs;
    const timeout = ms > 0 ? AbortSignal.timeout(ms) : undefined;
    const signal = caller && timeout ? AbortSignal.any([caller, timeout]) : caller ?? timeout;
    return fetchImpl(url, { ...init, redirect: 'error', ...(signal ? { signal } : {}) });
  };
  if (idempotent || isGoogleRead(init.method, url)) return readWithRetry(sendOnce, { ...retry, deadlineAt, signal: caller });
  if (isEtagGuardedWrite(init.method, url, init.body)) {
    const readBack = async (target: string, request: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.delete('content-type');
      const answer = await googleFetch(fetchImpl, target, { ...request, headers, ...(caller ? { signal: caller } : {}) },
        { ...retry, timeoutMs });
      if (!answer.ok) return null;
      // An empty body or a page that is not JSON is no policy: the outcome stays unknown.
      const body = await readGoogleBody(answer);
      return body.kind === 'json' ? body.value : null;
    };
    return sendEtagGuardedWrite(sendOnce, readBack, init.method, url, init.body, { ...retry, deadlineAt, signal: caller });
  }
  return sendOnce();
}

const PRODUCTS: Record<string, string> = {
  'artifactregistry': 'Artifact Registry', 'bigquery': 'BigQuery', 'billingbudgets': 'Billing Budgets',
  'cloudbilling': 'Cloud Billing', 'cloudbuild': 'Cloud Build', 'cloudresourcemanager': 'Resource Manager',
  'cloudscheduler': 'Cloud Scheduler', 'compute': 'Compute Engine', 'iam': 'IAM', 'logging': 'Cloud Logging',
  'monitoring': 'Cloud Monitoring', 'run': 'Cloud Run', 'secretmanager': 'Secret Manager',
  'servicenetworking': 'Service Networking', 'serviceusage': 'Service Usage', 'sqladmin': 'Cloud SQL',
  'storage': 'Cloud Storage', 'cloudasset': 'Cloud Asset Inventory',
};

/** A short, plain name for what a Google read asks for, from its address (no query string). */
export function describeGoogleRead(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'a Google Cloud resource'; }
  const product = PRODUCTS[parsed.hostname.replace(/\.googleapis\.com$/, '')] ?? 'Google Cloud';
  const path = decodeURIComponent(parsed.pathname)
    .replace(/^\/(?:storage\/v1|sql\/v1beta4|v\d+(?:beta\d*|alpha\d*)?)\//, '').replace(/^\/+|\/+$/g, '');
  const [resource = '', method = ''] = path.split(/:(?=[A-Za-z]+$)/);
  const named = parsed.hostname.startsWith('storage.') && resource.startsWith('b/') ? `bucket ${resource.slice(2)}` : resource;
  if (method === 'getIamPolicy') return `the IAM policy of ${named} (${product})`;
  if (method === 'testIamPermissions') return `your permissions on ${named} (${product})`;
  if (resource === 'entries' && method === 'list') return 'the log entries (Cloud Logging)';
  return named ? `${named} (${product})` : product;
}

/**
 * The message for a read that still failed after its retries: what could not be read, why, and
 * what to do. The step stops here; it never goes on with what it could not read.
 */
export function transientReadMessage(url: string, status: number): string {
  return `Soldeck could not read ${describeGoogleRead(url)}: ${transientReason(status)}, also after trying again for a while. `
    + 'Soldeck stopped here instead of going on without it. Wait a minute, then try again.';
}

/**
 * A read that still failed after its retries because Google was busy or limiting requests (its message is
 * `transientReadMessage`). Marked `unavailableRead`, like `GcpReadUnavailableError`, so background work can
 * tell "try again in a minute" from a refusal (`unavailableReadMessage` in packages/core).
 */
export class TransientReadError extends Error {
  readonly unavailableRead = true;
  constructor(url: string, readonly status: number) {
    super(transientReadMessage(url, status));
    this.name = 'TransientReadError';
  }
}

/** The same, for a caller whose message already names what it read: why, and what to do. */
export function transientReadReason(status: number): string {
  const why = transientReason(status);
  return `${why.charAt(0).toUpperCase()}${why.slice(1)}, also after trying again for a while. Wait a minute, then try again.`;
}

function transientReason(status: number) {
  return status === 429 || status === 403
    ? `Google Cloud is limiting requests from your account right now (HTTP ${status}, a per-minute quota)`
    : status === 408 || status === 504 ? `Google Cloud did not answer in time (HTTP ${status})`
    : `Google Cloud was briefly unavailable (HTTP ${status})`;
}

/** Bindings as a comparable list: role, condition and sorted members; empty bindings left out. */
function bindingKeys(bindings: unknown): string[] {
  if (!Array.isArray(bindings)) return [];
  return bindings.flatMap(binding => {
    const { role, members, condition } = (binding ?? {}) as { role?: unknown; members?: unknown; condition?: { expression?: unknown; title?: unknown } };
    const list = Array.isArray(members) ? [...new Set(members.map(String))].sort() : [];
    if (!list.length) return [];
    return [JSON.stringify([String(role), condition ? [condition.expression ?? '', condition.title ?? ''] : null, list])];
  }).sort();
}

/** Traffic targets as a comparable list (Cloud Run leaves out zero values in its answers). */
function trafficKeys(traffic: unknown): string[] {
  if (!Array.isArray(traffic)) return [];
  return traffic.map(target => {
    const { type, revision, percent, tag } = (target ?? {}) as { type?: unknown; revision?: unknown; percent?: unknown; tag?: unknown };
    return JSON.stringify([type ?? '', revision ?? '', Number(percent ?? 0), tag ?? '']);
  }).sort();
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * How to read back what an etag-guarded write set, and the answer to give when it is there: the
 * policy (what setIamPolicy answers), or a finished operation holding the service (Cloud Run).
 */
function readBackOf(method: string | undefined, url: string, body: unknown):
  { url: string; init: RequestInit; landed: (current: unknown) => unknown } | null {
  // A revision delete has nothing to read back: its caller reads the revision.
  if (!isEtagGuardedWrite(method, url, body) || (method ?? '').toUpperCase() === 'DELETE') return null;
  const sent = JSON.parse(body as string) as { policy?: { bindings?: unknown }; bindings?: unknown; traffic?: unknown };
  const parsed = new URL(url);
  const verb = (method ?? 'GET').toUpperCase();
  if (verb === 'POST') {
    const target = url.replace(/:setIamPolicy(?=$|\?)/, ':getIamPolicy');
    const landed = (current: unknown) =>
      sameList(bindingKeys((current as { bindings?: unknown } | null)?.bindings), bindingKeys(sent.policy?.bindings)) ? current : null;
    // Resource Manager v1 and IAM read a policy by POST; the others by GET.
    return /^(cloudresourcemanager|iam)\.googleapis\.com$/.test(parsed.hostname)
      ? { url: target, init: { method: 'POST', body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }) }, landed }
      : { url: `${target}?options.requestedPolicyVersion=3`, init: { method: 'GET' }, landed };
  }
  if (verb === 'PUT') {
    return {
      url: `${parsed.origin}${parsed.pathname}?optionsRequestedPolicyVersion=3`, init: { method: 'GET' },
      landed: current => sameList(bindingKeys((current as { bindings?: unknown } | null)?.bindings), bindingKeys(sent.bindings)) ? current : null,
    };
  }
  return {
    url: `${parsed.origin}${parsed.pathname}`, init: { method: 'GET' },
    landed: current => sameList(trafficKeys((current as { traffic?: unknown } | null)?.traffic), trafficKeys(sent.traffic))
      ? { done: true, response: current } : null,
  };
}

/**
 * Sends an etag-guarded write (`isEtagGuardedWrite`) as the module comment describes. When a resend
 * gets 409/412, the first try may have landed behind its 503, so the resource is read back with
 * `readBack`: if it holds what was sent, the answer is a success (the policy, or a finished Cloud
 * Run operation holding the service); if it holds something else, the 409/412 stands (it changed);
 * if it cannot be read, the answer is 503 (outcome unknown), so callers take their "check again"
 * path, never their "rejected" one.
 */
export async function sendEtagGuardedWrite(
  send: (tryMs?: number) => Promise<Response>,
  readBack: (url: string, init: RequestInit) => Promise<unknown>,
  method: string | undefined, url: string, body: unknown,
  options: TransientReadOptions = {},
): Promise<Response> {
  let tries = 0;
  const response = await readWithRetry(tryMs => { tries += 1; return send(tryMs); }, { ...options, notDoneOnly: true });
  if (tries < 2 || (response.status !== 409 && response.status !== 412)) return response;
  const check = readBackOf(method, url, body);
  if (!check) return response;
  let current: unknown;
  try {
    current = await readBack(check.url, check.init);
  } catch {
    current = null;
  }
  if (current === null || current === undefined) {
    await response.body?.cancel().catch(() => {});
    return Response.json({ error: {
      code: 503, status: 'UNAVAILABLE',
      message: 'Google Cloud answered 503, then 409 to the same change sent again, and Soldeck could not read back whether the first one was made.',
    } }, { status: 503 });
  }
  const landed = check.landed(current);
  if (landed === null) return response;
  await response.body?.cancel().catch(() => {});
  return Response.json(landed, { status: 200 });
}
