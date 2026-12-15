// The client every Google call goes through, as the signed-in Google account.
import {
  GcpCredentialsError,
  quotaProjectFor,
  rememberQuotaProjectRefused,
  SignInRequiredError,
  userCredentials,
  type UserCredentials,
} from './gcp-user-credentials';
import { isUserProjectDenied } from './gcp-denied';
import {
  isEtagGuardedWrite,
  isGoogleRead,
  isTransientAnswer,
  MAX_GOOGLE_READ_MS,
  readWithRetry,
  sendEtagGuardedWrite,
  transientReadMessage,
  type TransientReadOptions,
} from './transient-read';
import {
  type GcpErrorPayload,
  disabledServiceOf,
  GcpApiError,
  gcpErrorMessage,
  gcpErrorReason,
  GcpReadUnavailableError,
  sanitizeMessage,
} from './gcp-api-error';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';

export type GcpFetch = typeof fetch;

export interface GcpOpsAdapterOptions {
  /** Custom fetch implementation for dependency injection and contract testing. */
  fetchImpl?: GcpFetch;
  /**
   * A fixed access token (tests and the live smoke suite). Without it every call uses the signed-in
   * Google account's Application Default Credentials.
   */
  accessToken?: string;
  /** The account email that goes with `accessToken` (tests). */
  account?: string | null;
  /** Credentials to use instead of the process-wide ones (tests). */
  credentials?: UserCredentials;
  /** HTTP request timeout in milliseconds (default: 15000). */
  requestTimeoutMs?: number;
  /** Polling interval in milliseconds for long-running GCP operations and builds (default: 2000). */
  pollIntervalMs?: number;
  /** Maximum number of poll attempts before timing out (default: 180). */
  maxPollAttempts?: number;
  /** A fixed GCS bucket storing OpenTofu state, saved plans, and runtime IAM ledgers for every target (tests). */
  stateBucket?: string;
  /**
   * The recorded state bucket of a target (read-only lookup; never creates one). Used for teardown
   * cleanup when `stateBucket` is not set.
   */
  stateBucketFor?: (target: { organizationId: string; projectId: string; cloudTargetId: string }) => Promise<string | null>;
  /** Waits between tries of a read answered 429 or 5xx (tests shorten them; see transient-read.ts). */
  readRetry?: Omit<TransientReadOptions, 'signal'>;
}

/**
 * Every Google call Soldeck makes goes through here, as the signed-in Google account (its
 * Application Default Credentials, see gcp-user-credentials.ts). No service account in between,
 * no second identity. Also the one place that applies the quota-project policy and turns Google refusals
 * into plain language.
 */
export class GcpUserTokenProvider {
  private readonly fetchImpl: GcpFetch;
  private readonly fixedToken?: string;
  private readonly fixedAccount?: string | null;
  private readonly credentials: UserCredentials;
  private readonly requestTimeoutMs: number;
  private readonly readRetry: Omit<TransientReadOptions, 'signal'>;

  constructor(options: GcpOpsAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fixedToken = options.accessToken?.trim() || undefined;
    this.fixedAccount = options.account;
    this.credentials = options.credentials ?? userCredentials;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.readRetry = options.readRetry ?? {};
  }

  /** Forgets the cached token (the next call refreshes it). */
  clearCache(): void {
    if (!this.fixedToken) this.credentials.invalidate();
  }

  /** The signed-in account's access token. `projectId` is kept for callers; the token is the same for every project. */
  async getAccessToken(_projectId?: string | null, signal?: AbortSignal, forceRefresh = false): Promise<string> {
    signal?.throwIfAborted();
    if (this.fixedToken) return this.fixedToken;
    return this.credentials.getAccessToken({ signal, forceRefresh });
  }

  /** The signed-in account's email (the identity Google records on every change), or null. */
  async signedInAccount(signal?: AbortSignal): Promise<string | null> {
    if (this.fixedToken) return this.fixedAccount ?? null;
    return this.credentials.signedInAccount(signal);
  }

  /** An identity token for calling a private Cloud Run service as the signed-in account. */
  async getRunIdentityToken(_projectId: string, audience: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (this.fixedToken) return this.fixedToken;
    return this.credentials.getIdToken(audience, signal);
  }

  /**
   * Sends one Google API request as the signed-in account and parses the JSON answer.
   * `projectId` is the project the call is about (its quota project), or null for
   * organisation-level calls. A 401 refreshes the sign-in once; a refusal carries Google's reason.
   * A read (GET, or a POST that only reads such as `getIamPolicy`) answered 429, 5xx or a rate-limit
   * 403 is tried again after a short wait (transient-read.ts); a write is sent once, except an
   * etag-guarded IAM policy or Cloud Run traffic write, which is tried again after 429/503 only.
   */
  async requestJson<T>(
    projectId: string | null,
    url: string,
    init: RequestInit = {},
    secretsToRedact: readonly string[] = [],
    requestTimeoutMs?: number,
  ): Promise<T> {
    init.signal?.throwIfAborted();
    let token = await this.getAccessToken(projectId, init.signal ?? undefined);
    init.signal?.throwIfAborted();
    const secrets = () => [token, ...secretsToRedact];
    const safeEndpoint = () => sanitizeMessage(url, secrets());
    let quotaProject = quotaProjectFor(projectId);
    const read = isGoogleRead(init.method, url);
    // One time budget for the whole call: its tries, waits and the re-sends below (after a sign-in
    // refresh or a quota-project refusal) all share it, so a read never takes more than about 45 s.
    const deadlineAt = (this.readRetry.now ?? Date.now)() + MAX_GOOGLE_READ_MS;
    const sendOnce = (tryMs?: number) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      if (quotaProject) headers.set('x-goog-user-project', quotaProject);
      else headers.delete('x-goog-user-project');
      if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      const perTry = requestTimeoutMs ?? this.requestTimeoutMs;
      return this.rawFetch(url, { ...init, headers }, tryMs === undefined ? perTry : Math.min(perTry, tryMs));
    };
    // An IAM policy write or Cloud Run traffic change that carries its etag is tried again only after
    // 429/503 (Google did not do it). A 409/412 after such a resend is checked by reading the resource
    // back (it may be the first try's own change); any other 409/412 goes back to the caller.
    const guarded = !read && isEtagGuardedWrite(init.method, url, init.body);
    // An empty answer is no policy and no service: the outcome stays unknown.
    const readBack = async (target: string, request: RequestInit) => {
      const current = await this.requestJson<Record<string, unknown>>(projectId, target,
        { ...request, ...(init.signal ? { signal: init.signal } : {}) }, secretsToRedact, requestTimeoutMs);
      return Object.keys(current).length ? current : null;
    };
    const retry = { ...this.readRetry, signal: init.signal, deadlineAt };
    // No answer (a timeout or a lost connection): a read was simply not done, but a change may have
    // reached Google before the answer was lost, so it is not said to be "not sent".
    const unanswered = () => new GcpApiError(read ? 'GCP API request could not be sent.'
      : 'Google Cloud did not answer this request, so Soldeck cannot tell whether it was carried out. '
        + 'Check in Google Cloud before you try again.', 502, safeEndpoint());
    const send = () => read ? readWithRetry(sendOnce, retry)
      : guarded ? sendEtagGuardedWrite(sendOnce, readBack, init.method, url, init.body, retry) : sendOnce();

    let response: Response;
    try {
      response = await send();
      if (response.status === 401 && !this.fixedToken) {
        await response.body?.cancel().catch(() => {});
        token = await this.getAccessToken(projectId, init.signal ?? undefined, true);
        response = await send();
        if (response.status === 401) {
          await response.body?.cancel().catch(() => {});
          throw new SignInRequiredError('Google no longer accepts your sign-in. Open Soldeck and click "Sign in with Google" again.');
        }
      }
    } catch (error) {
      init.signal?.throwIfAborted();
      if (error instanceof GcpCredentialsError) throw error;
      throw unanswered();
    }

    if (!response.ok) {
      let payload: GcpErrorPayload | undefined = await readGoogleError(response);
      if (quotaProject && response.status === 403 && isUserProjectDenied(payload)) {
        // The account may not bill API quota to this project: ask again without naming a quota project.
        rememberQuotaProjectRefused(quotaProject);
        quotaProject = null;
        try {
          response = await send();
        } catch {
          init.signal?.throwIfAborted();
          throw unanswered();
        }
        payload = response.ok ? undefined : await readGoogleError(response);
      }
      if (!response.ok) {
        // A read that still failed after its retries says what could not be read and what to do.
        if (read && isTransientAnswer(response.status, payload)) {
          // A 403 that is a rate limit is answered as 429: it is not a refusal of the account.
          throw new GcpReadUnavailableError(sanitizeMessage(transientReadMessage(url, response.status), secrets()),
            response.status === 403 ? 429 : response.status, safeEndpoint(), gcpErrorReason(payload));
        }
        const refusal = new GcpApiError(sanitizeMessage(gcpErrorMessage(response.status, payload), secrets()),
          response.status, safeEndpoint(), gcpErrorReason(payload));
        if (refusal.reason === 'SERVICE_DISABLED') refusal.service = disabledServiceOf(payload);
        throw refusal;
      }
    }

    // An empty body is an empty answer; a body that is not JSON (a proxy's page) is an invalid answer (google-json.ts).
    try { return await readGoogleJson<T>(response); }
    catch (error) {
      init.signal?.throwIfAborted();
      throw new GcpApiError(error instanceof GoogleInvalidAnswerError ? error.message : 'GCP API returned an invalid JSON response.',
        502, safeEndpoint());
    }
  }

  private rawFetch(url: string, init: RequestInit, timeoutMs = this.requestTimeoutMs): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    return this.fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  }
}

/** What the inventory listings need: the signed-in account's client, or one sync's shared reads (`SyncReadSession`). */
export type GcpReads = Pick<GcpUserTokenProvider, 'requestJson'>;
