import type { DatabaseRecoveryWindow } from '../../../packages/core/src/database-admin';
import { assertDatabaseRecoveryWindow, parseDatabasePointInTime } from '../../../packages/core/src/database-recovery';
import { createHash } from 'node:crypto';
import type { GitHubAppClient } from '@soldeck/core/github-app';
import {
  CloudSqlSubmissionRejectedError,
  CloudRunOperationNotFoundError,
  CloudSqlTerminalOperationError,
  gcpConsoleUrl,
  isValidCloudRunRevisionName,
  InvalidOperationError,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  parseDatabaseInstanceName,
  parseDatabaseTransferParameters,
  soldeckArtifactRepository,
  prepareServiceTraffic,
  parseServiceTrafficTargets,
  BuildPending, BuildRejected, MigrationRejected, DeploymentConflict, type BuildHooks, type StagedBuildSource,
  JobRolloutPending, JobRolloutRejected, type JobRolloutHooks, ServiceRolloutPending, type RolloutReason,
  ServiceRolloutRejected,
  type ServiceRolloutCheckpoint,
  type ServiceRolloutHooks,
  type ServiceTrafficTarget,
  effectiveTrafficMatches,
  desiredTrafficConfigurationsMatch,
  type CloudRunOperationHandle,
  type DurableServiceTrafficExecutionContext,
  type LiveServiceTrafficSnapshot,
  type ServiceTrafficExecutionInput,
  type ServiceTrafficExecutionResult,
  settledServiceTrafficMatches,
  type CloudAuditContext,
  type CloudAuditItem,
  type CloudAuditPort,
  type CloudSqlBackupSummary,
  type CloudSqlOperationHandle,
  type CloudSqlOperationSnapshot,
  type CloudTarget,
  type DatabaseBackupExecutionInput,
  type DatabaseBackupExecutionResult,
  type DatabaseCloneExecutionInput,
  type DatabaseCloneExecutionResult,
  type DatabaseOperationExecutionInput,
  type DatabaseOperationExecutionResult,
  type DatabaseRestoreExecutionInput,
  type DatabaseBackupDeleteExecutionInput,
  type DatabaseBackupDeleteExecutionResult,
  assertDeletableBackupType,
  backupAlreadyDeletedLog,
  DatabaseBackupNotFoundError,
  type DatabaseRestoreExecutionResult,
  type Day2OperationsPort,
  type DeploymentExecution,
  type DeploymentExecutionPort,
  type DeploymentLog,
  type ExternalResourceScan,
  type InventoryCoverage,
  type DurableDatabaseExecutionContext,
  type TemporaryBucketGrant,
  type ExternalResource,
  type DiscoveryScanContext,
  type ExternalResourceDiscoveryPort,
  type ExternalResourceLogEntry,
  type ExternalResourceObservation,
  type ExternalResourceRevisionOrExecution,
  type ExternalResourceType,
  type ManageableResourceType,
  type ScheduleMetadata,
  scheduleRunJobTarget,
  type ExternalSecretRotateInput,
  type ExternalSecretRotateResult,
  type ObservedCondition,
  type ObservedDatabaseOverview,
  type ObservedServiceAuthentication,
  type ObservedServiceOverview,
  type ObservedServiceTrafficAllocation,
  type ObserveResourceOptions,
  type PostTeardownAuditContext,
  type RunJobExecutionInput,
  type RunJobExecutionResult,
  type SecretValuePort,
  type SecretValueTarget,
} from '@soldeck/core';
import { defaultDiskGrowthLimitGb, estimateScannedCost } from '@soldeck/core';
import {
  GcpCredentialsError, quotaProjectFor, rememberQuotaProjectRefused, SignInRequiredError, userCredentials, type UserCredentials,
} from './gcp-user-credentials';
import { googleErrorReason, googleRefusalMessage, isUserProjectDenied } from './gcp-denied';
import {
  isEtagGuardedWrite, isGoogleRead, isTransientAnswer, MAX_GOOGLE_READ_MS, readWithRetry, sendEtagGuardedWrite, transientReadMessage,
  type TransientReadOptions,
} from './transient-read';
import { stageGitHubAppSource } from './github-app-build-source';
import { SOLDECK_STATE_OBJECT_PREFIXES } from '../../../packages/core/src/system-resources';
import type { SyncReads } from './gcp-sync-reads';

export { GcpCredentialsError, SignInRequiredError, isSignInRequiredError } from './gcp-user-credentials';

export const SOLDECK_MANAGED_BY_LABEL = 'managed-by';
export const SOLDECK_MANAGED_BY_VALUE = 'soldeck';
export const SOLDECK_ENV_LABEL = 'soldeck-env';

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

/** What `readLocationPolicy` found. Plain data, so an apply can carry it from the request to the worker. */
export type LocationPolicyAnswer = { kind: 'none' } | { kind: 'limits' } | { kind: 'unreadable'; reason: string };

/**
 * Whether an organisation policy limits where the project may keep resources
 * (`constraints/gcp.resourceLocations`, inherited ones included: Resource Manager
 * `getEffectiveOrgPolicy`). It decides what a closed region (`isClosedRegionAnswer`) means:
 *
 * - `none`: no such policy. Every closed region is one Google has not opened to the project, and
 *   nothing of the project can be there. It is read as complete and empty. Google answers this with
 *   `listPolicy: { allValues: 'ALLOW' }` (live), or with no `listPolicy` at all.
 * - `limits`: a policy limits the locations. A closed region may still hold resources created
 *   before the policy, so it is not read, and it is named as a gap.
 * - `unreadable`: Soldeck could not read the policy. Treated like `limits`.
 */
export async function readLocationPolicy(
  request: { requestJson<T>(projectId: string, url: string, init?: RequestInit): Promise<T> },
  projectId: string, signal?: AbortSignal,
): Promise<LocationPolicyAnswer> {
  try {
    const policy = await request.requestJson<{ listPolicy?: { allowedValues?: string[]; deniedValues?: string[]; allValues?: string } }>(
      projectId, `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}:getEffectiveOrgPolicy`,
      { method: 'POST', body: JSON.stringify({ constraint: 'constraints/gcp.resourceLocations' }), signal });
    const list = policy?.listPolicy;
    return list && (list.allowedValues?.length || list.deniedValues?.length || list.allValues === 'DENY')
      ? { kind: 'limits' } : { kind: 'none' };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return { kind: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `readLocationPolicy`, read at most once: on the first closed region of a discovery run or an
 * apply, and never when there is none. `answered` is what was read, once it was.
 */
export interface LocationPolicyCheck {
  (): Promise<LocationPolicyAnswer>;
  answered?: LocationPolicyAnswer;
}

/** `known`: an answer read earlier in the same apply; then nothing is read. */
export function locationPolicyCheck(
  request: Parameters<typeof readLocationPolicy>[0], projectId: string, signal?: AbortSignal, known?: LocationPolicyAnswer,
): LocationPolicyCheck {
  let answer: Promise<LocationPolicyAnswer> | undefined = known && Promise.resolve(known);
  const check: LocationPolicyCheck = () => answer ??= readLocationPolicy(request, projectId, signal).then(read => check.answered = read);
  check.answered = known;
  return check;
}

/** The coverage message of a closed region that may hold resources (`readLocationPolicy`). */
export const LOCATION_POLICY_GAP = 'Not read: closed to this project by a location policy.';

/** The map's message for a closed region when no location policy applies: it holds nothing of the project. */
export const REGION_NOT_OPENED = 'Google has not opened this region to this project.';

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

interface GcpErrorPayload {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ '@type'?: string; reason?: string }>;
    /** The older error format: `[{ reason: 'accessNotConfigured', domain: 'usageLimits', ... }]`. */
    errors?: Array<{ reason?: string; domain?: string; message?: string }>;
  };
}

/** Google answers this for regions that an organization policy or regional restriction closes to the project. */
const LOCATION_POLICY_VIOLATED = 'LOCATION_POLICY_VIOLATED';

function gcpErrorReason(payload: GcpErrorPayload | undefined): string | undefined {
  // An API that is off: the ErrorInfo reason SERVICE_DISABLED, or in the older error format (still
  // sent by some APIs, alone or next to the ErrorInfo) the reason `accessNotConfigured`.
  const reason = googleErrorReason(payload) ??
    (payload?.error?.errors?.some(entry => entry?.reason === 'accessNotConfigured') ? 'SERVICE_DISABLED' : undefined);
  if (reason === 'SERVICE_DISABLED' || reason === LOCATION_POLICY_VIOLATED || reason === 'USER_PROJECT_DENIED' ||
      reason === 'IAM_PERMISSION_DENIED') return reason;
  return undefined;
}

/**
 * The service an API-off answer names: ErrorInfo `metadata.service`, or in the older format the
 * service in the activation link (`…/apis/api/<service>/overview…`). Undefined when it names none.
 */
function disabledServiceOf(payload: GcpErrorPayload | undefined): string | undefined {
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
function gcpErrorMessage(status: number, payload: GcpErrorPayload | undefined): string {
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

function sanitizeMessage(message: string, secretsToRedact: readonly string[]): string {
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

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function shortResourceName(fullName: string | undefined): string {
  if (!fullName) return '';
  const parts = fullName.split('/');
  return parts[parts.length - 1] ?? fullName;
}

function parseLocationFromResourceName(fullName: string | undefined, fallback: string): string {
  if (!fullName) return fallback;
  const match = /\/locations\/([^/]+)\//.exec(fullName);
  return match?.[1] ?? fallback;
}

function mapCloudRunStatus(
  conditions?: Array<{ type?: string; state?: string }>,
  reconciling?: boolean,
): string {
  if (reconciling) return 'reconciling';
  const ready = conditions?.find(condition => condition.type === 'Ready');
  if (ready?.state === 'CONDITION_SUCCEEDED') return 'healthy';
  if (ready?.state === 'CONDITION_FAILED') return 'failed';
  if (ready?.state === 'CONDITION_RECONCILING') return 'reconciling';
  return 'healthy';
}

function mapCloudSqlStatus(state?: string): string {
  switch (state) {
    case 'RUNNABLE':
      return 'healthy';
    case 'SUSPENDED':
      return 'suspended';
    case 'FAILED':
      return 'failed';
    case 'PENDING_CREATE':
    case 'MAINTENANCE':
    case 'PENDING_DELETE':
      return 'reconciling';
    default:
      return state ? state.toLowerCase() : 'unknown';
  }
}

function mapLogSeverity(severity?: string): ExternalResourceLogEntry['severity'] {
  switch (severity?.toUpperCase()) {
    case 'DEBUG':
      return 'DEBUG';
    case 'WARNING':
      return 'WARNING';
    case 'ERROR':
    case 'CRITICAL':
    case 'ALERT':
    case 'EMERGENCY':
      return 'ERROR';
    default:
      return 'INFO';
  }
}

function isSoldeckManaged(labels?: Record<string, string>): boolean {
  return labels?.[SOLDECK_MANAGED_BY_LABEL] === SOLDECK_MANAGED_BY_VALUE;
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
    const readBack = (target: string, request: RequestInit) =>
      this.requestJson<unknown>(projectId, target, { ...request, ...(init.signal ? { signal: init.signal } : {}) }, secretsToRedact, requestTimeoutMs);
    const retry = { ...this.readRetry, signal: init.signal, deadlineAt };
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
      throw new GcpApiError('GCP API request could not be sent.', 502, safeEndpoint());
    }

    if (!response.ok) {
      let payload = (await response.json().catch(() => undefined)) as GcpErrorPayload | undefined;
      if (quotaProject && response.status === 403 && isUserProjectDenied(payload)) {
        // The account may not bill API quota to this project: ask again without naming a quota project.
        rememberQuotaProjectRefused(quotaProject);
        quotaProject = null;
        try {
          response = await send();
        } catch {
          init.signal?.throwIfAborted();
          throw new GcpApiError('GCP API request could not be sent.', 502, safeEndpoint());
        }
        payload = response.ok ? undefined : (await response.json().catch(() => undefined)) as GcpErrorPayload | undefined;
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

    if (response.status === 204) {
      return {} as T;
    }
    try { return (await response.json()) as T; }
    catch {
      init.signal?.throwIfAborted();
      throw new GcpApiError('GCP API returned an invalid JSON response.', 502, safeEndpoint());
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
type GcpReads = Pick<GcpUserTokenProvider, 'requestJson'>;

interface ScannedGcpResource<T extends ExternalResourceType = ManageableResourceType> {
  resourceType: T;
  nativeName: string;
  region: string;
  status: string;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

// Cloud Run v2 puts revision- and execution-specific reasons (for example RETIRED) in their own fields.
type CloudRunCondition = Partial<ObservedCondition> & { revisionReason?: string; executionReason?: string };

interface CloudRunContainer {
  image?: string;
  resources?: { limits?: { cpu?: string; memory?: string } };
  ports?: Array<{ containerPort?: number }>;
  env?: Array<{
    name: string;
    value?: string;
    valueSource?: { secretKeyRef?: { secret: string; version: string } };
  }>;
}

interface CloudRunVolume {
  cloudSqlInstance?: { instances?: string[] };
  secret?: { secret?: string };
}

function cloudRunReferences(template?: { containers?: CloudRunContainer[]; volumes?: CloudRunVolume[] }) {
  return {
    secretReferences: [...new Set([
      ...(template?.containers ?? []).flatMap(container =>
        (container.env ?? []).map(variable => variable.valueSource?.secretKeyRef?.secret)),
      ...(template?.volumes ?? []).map(volume => volume.secret?.secret),
    ].filter((name): name is string => Boolean(name)))],
    cloudSqlConnections: [...new Set((template?.volumes ?? []).flatMap(volume => volume.cloudSqlInstance?.instances ?? []))],
  };
}

interface CloudRunTrafficTarget {
  type?: string;
  revision?: string;
  percent?: number;
  tag?: string;
  uri?: string;
}

interface CloudRunServiceResource {
  name?: string;
  etag?: string;
  uri?: string;
  ingress?: string;
  invokerIamDisabled?: boolean;
  labels?: Record<string, string>;
  latestReadyRevision?: string;
  latestCreatedRevision?: string;
  reconciling?: boolean;
  updateTime?: string;
  conditions?: CloudRunCondition[];
  template?: {
    revision?: string;
    volumes?: CloudRunVolume[];
    containers?: CloudRunContainer[];
    serviceAccount?: string;
    maxInstanceRequestConcurrency?: number;
    timeout?: string;
    scaling?: { minInstanceCount?: number; maxInstanceCount?: number };
  };
  traffic?: CloudRunTrafficTarget[];
  trafficStatuses?: CloudRunTrafficTarget[];
}

interface CloudRunRevisionResource {
  name?: string;
  createTime?: string;
  reconciling?: boolean;
  conditions?: CloudRunCondition[];
  containers?: CloudRunContainer[];
}

interface CloudRunJobResource {
  name?: string;
  etag?: string;
  labels?: Record<string, string>;
  terminalCondition?: { state?: string };
  executionCount?: number;
  updateTime?: string;
  reconciling?: boolean;
  conditions?: Array<{ type?: string; state?: string }>;
  latestCreatedExecution?: {
    name?: string;
    createTime?: string;
    completionTime?: string;
  };
  template?: {
    template?: {
      containers?: CloudRunContainer[];
      volumes?: CloudRunVolume[];
      serviceAccount?: string;
      timeout?: string;
      maxRetries?: number;
      [key: string]: unknown;
    };
    taskCount?: number;
    parallelism?: number;
    [key: string]: unknown;
  };
}

interface CloudRunExecutionResource {
  template?: { containers?: CloudRunContainer[] };
  name?: string;
  createTime?: string;
  completionTime?: string;
  runningCount?: number;
  succeededCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  taskCount?: number;
  conditions?: Array<{ type?: string; state?: string }>;
}

type CloudSqlRecoveryConfiguration = {
  pointInTimeRecoveryEnabled?: boolean;
  transactionLogRetentionDays?: number;
};

export async function readCloudSqlRecoveryWindow(
  tokens: GcpUserTokenProvider, projectId: string, instanceUrl: string,
  configuration?: CloudSqlRecoveryConfiguration,
): Promise<DatabaseRecoveryWindow> {
  const window: DatabaseRecoveryWindow = {
    enabled: configuration?.pointInTimeRecoveryEnabled === true,
    transactionLogRetentionDays: configuration?.transactionLogRetentionDays ?? null,
    earliestRecoveryTime: null,
    latestRecoveryTime: null,
    boundsSource: 'unknown',
    checkedAt: new Date().toISOString(),
  };
  if (!window.enabled) return window;
  try {
    const bounds = await tokens.requestJson<{ earliestRecoveryTime?: string; latestRecoveryTime?: string }>(
      projectId, instanceUrl + '/getLatestRecoveryTime',
    );
    const earliestRecoveryTime = parseDatabasePointInTime(bounds.earliestRecoveryTime) ?? null;
    const latestRecoveryTime = parseDatabasePointInTime(bounds.latestRecoveryTime) ?? null;
    return { ...window, earliestRecoveryTime, latestRecoveryTime,
      boundsSource: earliestRecoveryTime || latestRecoveryTime ? 'provider' : 'unknown' };
  } catch (error) {
    if (error instanceof GcpCredentialsError ||
        (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) throw error;
    return window;
  }
}

interface CloudSqlInstanceResource {
  instanceType?: string;
  masterInstanceName?: string;
  name?: string;
  region?: string;
  gceZone?: string;
  state?: string;
  databaseVersion?: string;
  connectionName?: string;
  serviceAccountEmailAddress?: string;
  ipAddresses?: Array<{ ipAddress?: string; type?: string }>;
  settings?: {
    tier?: string;
    availabilityType?: string;
    activationPolicy?: string;
    dataDiskSizeGb?: string | number;
    storageAutoResize?: boolean;
    storageAutoResizeLimit?: string | number;
    deletionProtectionEnabled?: boolean;
    settingsVersion?: string;
    backupConfiguration?: {
      enabled?: boolean;
      startTime?: string;
      pointInTimeRecoveryEnabled?: boolean;
      transactionLogRetentionDays?: number;
      backupRetentionSettings?: { retainedBackups?: number };
    };
    databaseFlags?: Array<{ name?: string; value?: string }>;
    ipConfiguration?: {
      ipv4Enabled?: boolean;
      privateNetwork?: string;
      sslMode?: string;
    };
    userLabels?: Record<string, string>;
  };
}

interface ComputeNetworkResource {
  name?: string;
  selfLink?: string;
  peerings?: Array<{
    name?: string;
    state?: string;
    network?: string;
  }>;
}

interface ServiceNetworkingConnectionResource {
  network?: string;
  peering?: string;
  reservedPeeringRanges?: string[];
}

interface StorageIamPolicy {
  etag?: string;
  version?: number;
  bindings?: Array<{ role: string; members: string[]; condition?: Record<string, unknown> }>;
}

interface CloudSqlBackupRunResource {
  id?: string | number;
  status?: string;
  type?: string;
  description?: string;
  startTime?: string;
  endTime?: string;
  enqueuedTime?: string;
  backupKind?: string;
}

interface SecretManagerSecretResource {
  name?: string;
  labels?: Record<string, string>;
  createTime?: string;
  replication?: {
    automatic?: Record<string, unknown>;
    userManaged?: { replicas?: Array<{ location?: string }> };
  };
}

interface SecretManagerVersionResource {
  name?: string;
  state?: string;
  createTime?: string;
}

interface StorageBucketResource {
  versioning?: { enabled?: boolean };
  iamConfiguration?: { uniformBucketLevelAccess?: { enabled?: boolean }; publicAccessPrevention?: string };
  name?: string;
  location?: string;
  storageClass?: string;
  timeCreated?: string;
  labels?: Record<string, string>;
}

interface CloudLoggingEntry {
  resource?: { labels?: Record<string, string> };
  timestamp?: string;
  receiveTimestamp?: string;
  severity?: string;
  textPayload?: string;
  jsonPayload?: Record<string, unknown>;
  protoPayload?: { methodName?: string; resourceName?: string };
  httpRequest?: {
    requestMethod?: string;
    requestUrl?: string;
    status?: number;
    latency?: string;
  };
}

interface LongRunningOperation<TResponse = Record<string, unknown>> {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string };
  metadata?: Record<string, unknown>;
  response?: TResponse;
}

function migrationExecutionOutcome(operation: LongRunningOperation<CloudRunExecutionResource>) {
  if (operation.done !== true) return 'running';
  const result = operation.response;
  if (operation.error || (result?.failedCount ?? 0) > 0 || (result?.cancelledCount ?? 0) > 0 ||
      result?.conditions?.some(condition => condition.type === 'Completed' && condition.state === 'CONDITION_FAILED')) return 'failed';
  const succeeded = result?.succeededCount ?? 0;
  if (result?.conditions?.some(condition => condition.type === 'Completed' && condition.state === 'CONDITION_SUCCEEDED') ||
      (succeeded > 0 && (!result?.taskCount || succeeded === result.taskCount) && !result?.runningCount)) return 'succeeded';
  return 'unavailable';
}

interface CloudSqlOperation {
  name?: string;
  status?: 'PENDING' | 'RUNNING' | 'DONE';
  endTime?: string;
  error?: { errors?: Array<{ code?: string; message?: string }> };
}

async function listPaginated<TItem, TPage extends { nextPageToken?: string }>(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  baseUrl: string,
  extractItems: (page: TPage) => TItem[] | undefined,
): Promise<TItem[]> {
  const results: TItem[] = [];
  let pageToken: string | undefined;

  do {
    const separator = baseUrl.includes('?') ? '&' : '?';
    const url = pageToken
      ? `${baseUrl}${separator}pageToken=${encodeURIComponent(pageToken)}`
      : baseUrl;
    const page = await tokenProvider.requestJson<TPage>(projectId, url);
    const items = extractItems(page);
    if (Array.isArray(items)) {
      results.push(...items);
    }
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);

  return results;
}

const CONCRETE_REGION_PATTERN = /^[a-z]+-[a-z]+[0-9]+$/;

async function scanProjectResources(
  tokenProvider: GcpReads,
  projectId: string,
  defaultRegion: string,
  signal?: AbortSignal,
  closedRegions: LocationPolicyCheck = locationPolicyCheck(tokenProvider, projectId, signal),
): Promise<{ resources: ScannedGcpResource[]; coverage: InventoryCoverage[] }> {
  signal?.throwIfAborted();
  const encodedProject = encodeURIComponent(projectId);
  const runProject = `https://run.googleapis.com/v2/projects/${encodedProject}`;
  function listing<T extends object>(
    resourceType: InventoryCoverage['resourceType'], scope: string, url: string, collection: string,
    valid: (item: T) => boolean,
  ) {
    return readInventoryListing(tokenProvider, projectId, { resourceType, scope, url, collection, valid, signal });
  }
  const hasName = (item: { name?: string }) => typeof item.name === 'string' && item.name.length > 0;
  const isRunService = (item: CloudRunServiceResource) => typeof item.name === 'string' &&
    /^projects\/[^/]+\/locations\/[a-z]+-[a-z]+[0-9]+\/services\/[^/]+$/.test(item.name);
  const isJobInRegion = (item: CloudRunJobResource, scope: string) => typeof item.name === 'string' &&
    /^projects\/[^/]+\/locations\/[^/]+\/jobs\/[^/]+$/.test(item.name) &&
    parseLocationFromResourceName(item.name, '') === scope;
  const [services, instances, secrets, buckets, locations] = await Promise.all([
    readInventoryListing<CloudRunServiceResource>(tokenProvider, projectId, {
      resourceType: 'service', scope: '*', url: `${runProject}/locations/-/services`, collection: 'services', valid: isRunService, signal,
      // The wildcard listing names regions it could not read. Each one is read directly: a region closed to the
      // project holds nothing only when no location policy applies; anything else keeps the coverage incomplete.
      unreachableRegionUrl: region => `${runProject}/locations/${region}/services`, closedRegions,
    }),
    listing<CloudSqlInstanceResource>('database', '*',
      `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances`, 'items', hasName),
    listing<SecretManagerSecretResource>('secret', '*',
      `https://secretmanager.googleapis.com/v1/projects/${encodedProject}/secrets`, 'secrets', hasName),
    listing<StorageBucketResource>('bucket', '*',
      `https://storage.googleapis.com/storage/v1/b?project=${encodedProject}`, 'items', hasName),
    listing<{ locationId: string }>('job', '*', `https://run.googleapis.com/v1/projects/${encodedProject}/locations`, 'locations',
      item => typeof item.locationId === 'string' && CONCRETE_REGION_PATTERN.test(item.locationId)),
  ]);
  // Jobs are read in every region of the locations list and in every region the services list
  // named as unreachable: the locations list is not stable (live, it left out closed regions the
  // services list named). Without the services list's answer, a job there could be missed unseen.
  const regions = [...new Set([...locations.items.map(item => item.locationId), ...services.unreachable ?? []])].sort();
  locations.coverage.count = regions.length;
  if (services.unreachable === null && locations.coverage.status === 'complete') {
    locations.coverage.status = 'partial';
    locations.coverage.message = 'Soldeck could not read which regions Cloud Run names as unreachable, so jobs there may be missing.';
  }
  const jobLists = [];
  const regionalConcurrency = 5;
  for (let offset = 0; offset < regions.length; offset += regionalConcurrency) {
    signal?.throwIfAborted();
    jobLists.push(...await Promise.all(regions.slice(offset, offset + regionalConcurrency).map(scope =>
      readInventoryListing<CloudRunJobResource>(tokenProvider, projectId, {
        resourceType: 'job', scope, url: `${runProject}/locations/${scope}/jobs`, collection: 'jobs',
        valid: item => isJobInRegion(item, scope), signal, closedRegions,
      }),
    )));
  }

  const scanned: ScannedGcpResource[] = [];

  function collect<T>(list: { items: T[]; coverage: InventoryCoverage }, append: (item: T) => void) {
    for (const item of list.items) {
      try {
        append(item);
      } catch {
        list.coverage.status = 'partial';
        list.coverage.count--;
        list.coverage.message = 'The inventory listing contains invalid resources.';
      }
    }
  }

  collect(services, service => {
    const nativeName = shortResourceName(service.name);
    if (!nativeName) return;
    const region = parseLocationFromResourceName(service.name, defaultRegion);
    scanned.push({
      resourceType: 'service',
      nativeName,
      region,
      status: mapCloudRunStatus(service.conditions, service.reconciling),
      labels: service.labels ?? {},
      metadata: {
        ...cloudRunReferences(service.template),
        images: service.template?.containers?.flatMap(container => container.image ? [container.image] : []),
        cpu: (service.template?.containers?.[0] as { resources?: { limits?: { cpu?: string } } } | undefined)?.resources?.limits?.cpu,
        memory: (service.template?.containers?.[0] as { resources?: { limits?: { memory?: string } } } | undefined)?.resources?.limits?.memory,
        ingress: service.ingress,
        serviceAccount: service.template?.serviceAccount,
        concurrency: service.template?.maxInstanceRequestConcurrency,
        timeout: service.template?.timeout,
        invokerIamDisabled: service.invokerIamDisabled,
        minInstances: service.template?.scaling?.minInstanceCount,
        maxInstances: service.template?.scaling?.maxInstanceCount,
        uri: service.uri ?? null,
        latestReadyRevision: shortResourceName(service.latestReadyRevision) || null,
        updateTime: service.updateTime ?? null,
        labels: service.labels ?? {},
      },
    });
  });

  for (const list of jobLists) collect(list, job => {
    const nativeName = shortResourceName(job.name);
    if (!nativeName) return;
    const region = parseLocationFromResourceName(job.name, defaultRegion);
    scanned.push({
      resourceType: 'job',
      nativeName,
      region,
      status: mapCloudRunStatus(job.conditions, job.reconciling),
      labels: job.labels ?? {},
      metadata: {
        ...cloudRunReferences(job.template?.template),
        images: job.template?.template?.containers?.flatMap(container => container.image ? [container.image] : []),
        cpu: (job.template?.template?.containers?.[0] as { resources?: { limits?: { cpu?: string } } } | undefined)?.resources?.limits?.cpu,
        memory: (job.template?.template?.containers?.[0] as { resources?: { limits?: { memory?: string } } } | undefined)?.resources?.limits?.memory,
        serviceAccount: job.template?.template?.serviceAccount,
        timeout: job.template?.template?.timeout,
        maxRetries: job.template?.template?.maxRetries,
        taskCount: job.template?.taskCount,
        parallelism: job.template?.parallelism,
        executionCount: job.executionCount ?? 0,
        latestExecution: shortResourceName(job.latestCreatedExecution?.name) || null,
        updateTime: job.updateTime ?? null,
        labels: job.labels ?? {},
      },
    });
  });

  collect(instances, instance => {
    if (!instance.name) return;
    scanned.push({
      resourceType: 'database',
      nativeName: instance.name,
      region: instance.region ?? defaultRegion,
      status: mapCloudSqlStatus(instance.state),
      labels: instance.settings?.userLabels ?? {},
      metadata: {
        databaseVersion: instance.databaseVersion ?? null,
        tier: instance.settings?.tier ?? null,
        availabilityType: instance.settings?.availabilityType,
        diskSizeGb: instance.settings?.dataDiskSizeGb,
        diskAutoresize: instance.settings?.storageAutoResize,
        backupEnabled: instance.settings?.backupConfiguration?.enabled,
        pointInTimeRecovery: instance.settings?.backupConfiguration?.pointInTimeRecoveryEnabled,
        deletionProtection: instance.settings?.deletionProtectionEnabled,
        connectionName: instance.connectionName ?? null,
        masterInstanceName: instance.masterInstanceName ?? null,
        labels: instance.settings?.userLabels ?? {},
      },
    });
  });

  collect(secrets, secret => {
    const nativeName = shortResourceName(secret.name);
    if (!nativeName) return;
    const replicaLocations = (secret.replication?.userManaged?.replicas ?? [])
      .flatMap(replica => replica.location ? [replica.location] : []).sort();
    const replicaRegion = replicaLocations[0];
    scanned.push({
      resourceType: 'secret',
      nativeName,
      region: replicaRegion ?? 'global',
      status: 'active',
      labels: secret.labels ?? {},
      metadata: {
        createTime: secret.createTime ?? null,
        replicaLocations,
        replication: secret.replication?.userManaged ? 'user_managed' : secret.replication?.automatic ? 'automatic' : undefined,
        labels: secret.labels ?? {},
      },
    });
  });

  collect(buckets, bucket => {
    if (!bucket.name) return;
    scanned.push({
      resourceType: 'bucket',
      nativeName: bucket.name,
      region: bucket.location ? bucket.location.toLowerCase() : defaultRegion,
      status: 'active',
      labels: bucket.labels ?? {},
      metadata: {
        storageClass: bucket.storageClass ?? null,
        versioningEnabled: bucket.versioning?.enabled,
        uniformBucketLevelAccess: bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled,
        publicAccessPrevention: bucket.iamConfiguration?.publicAccessPrevention,
        timeCreated: bucket.timeCreated ?? null,
        labels: bucket.labels ?? {},
      },
    });
  });

  return { resources: scanned, coverage: [services, instances, secrets, buckets, locations, ...jobLists].map(list => list.coverage) };
}

async function readInventoryListing<T extends object>(
  tokenProvider: GcpReads,
  projectId: string,
  { resourceType, scope, url, collection, valid, signal, closedRegions, unreachableRegionUrl, disabledApiIsEmpty = false }: {
    resourceType: InventoryCoverage['resourceType']; scope: string; url: string; collection: string; valid: (item: T) => boolean;
    signal?: AbortSignal;
    /**
     * A region Google answers as closed (`isClosedRegionAnswer`) is complete and empty when no
     * location policy applies to the project, and otherwise a named gap (`LOCATION_POLICY_GAP`).
     * Without this check a closed region stays denied.
     */
    closedRegions?: LocationPolicyCheck;
    /** Wildcard listing only: read each region named in `unreachable` directly instead of counting it as incomplete. */
    unreachableRegionUrl?: (region: string) => string;
    /** An API that is not turned on in the project holds nothing: the listing is complete and empty. */
    disabledApiIsEmpty?: boolean;
  },
): Promise<{
  items: T[]; coverage: InventoryCoverage;
  /** Wildcard listing only: the regions it named as unreachable, or null when that is not known (a page failed or was malformed). */
  unreachable: string[] | null;
}> {
  const items: T[] = [];
  const unreachableRegions = new Set<string>();
  let unreachableKnown = false;
  let badUnreachable = false;
  const tokens = new Set<string>();
  const warningKeys = ['unreachable', 'unreachables', 'missingZones', 'warning', 'warnings'];
  // `totalSize` is a plain count that Secret Manager adds to its listing. Any other unknown key still marks the page incomplete.
  const listingKeys = new Set([collection, 'nextPageToken', 'kind', 'totalSize', ...warningKeys]);
  let pageToken: string | undefined;
  let incomplete = false;
  const gapRegions: string[] = [];
  let status: InventoryCoverage['status'] = 'complete';
  let message: string | null = null;
  try {
    do {
      signal?.throwIfAborted();
      const pageUrl = new URL(url);
      if (pageToken) pageUrl.searchParams.set('pageToken', pageToken);
      const page = await tokenProvider.requestJson<Record<string, unknown>>(projectId, pageUrl.href, { signal });
      if (!page || typeof page !== 'object' || Array.isArray(page)) throw new Error('Invalid inventory response.');
      if (Object.keys(page).some(key => !listingKeys.has(key))) incomplete = true;
      const collectionValue = page[collection];
      if (collectionValue !== undefined && !Array.isArray(collectionValue)) throw new Error('Invalid inventory collection.');
      for (const item of collectionValue ?? []) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || !valid(item as T)) incomplete = true;
        else items.push(item as T);
      }
      for (const key of warningKeys) {
        const warning = page[key];
        if (!warning || (Array.isArray(warning) && warning.length === 0)) continue;
        if (key === 'unreachable' && unreachableRegionUrl && Array.isArray(warning) &&
            warning.every(region => typeof region === 'string' && CONCRETE_REGION_PATTERN.test(region))) {
          for (const region of warning as string[]) unreachableRegions.add(region);
        } else {
          if (key === 'unreachable') badUnreachable = true;
          incomplete = true;
        }
      }
      const next = page.nextPageToken;
      if (next !== undefined && typeof next !== 'string') throw new Error('Invalid inventory page token.');
      pageToken = next || undefined;
      if (pageToken && (tokens.has(pageToken) || tokens.size >= 199)) {
        throw new Error('Inventory pagination did not complete.');
      }
      if (pageToken) tokens.add(pageToken);
    } while (pageToken);
    unreachableKnown = !badUnreachable;
    if (unreachableRegionUrl && unreachableRegions.size > 0) {
      const regions = [...unreachableRegions];
      for (let offset = 0; offset < regions.length; offset += 5) {
        const probes = await Promise.all(regions.slice(offset, offset + 5).map(region =>
          readInventoryListing<T>(tokenProvider, projectId, {
            resourceType, scope: region, url: unreachableRegionUrl(region), collection, valid, signal, closedRegions,
          })));
        for (const probe of probes) {
          if (probe.coverage.status === 'complete') items.push(...probe.items);
          else if (probe.coverage.message === LOCATION_POLICY_GAP) gapRegions.push(probe.coverage.scope);
          else incomplete = true;
        }
      }
    }
    if (incomplete || gapRegions.length) {
      status = 'partial';
      message = [incomplete ? 'The inventory listing was incomplete.' : '', locationPolicyGapMessage(gapRegions)].filter(Boolean).join(' ');
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (closedRegions && items.length === 0 && tokens.size === 0 && isClosedRegionAnswer(error)) {
      return (await closedRegions()).kind === 'none'
        ? { items: [], coverage: { resourceType, scope, status: 'complete', count: 0, message: null }, unreachable: [] }
        : { items: [], coverage: { resourceType, scope, status: 'denied', count: 0, message: LOCATION_POLICY_GAP }, unreachable: null };
    }
    const offApi = items.length === 0 && tokens.size === 0 && isApiDisabledError(error);
    if (offApi && disabledApiIsEmpty) return { items: [], coverage: { resourceType, scope, status: 'complete', count: 0, message: null }, unreachable: [] };
    // An API that is off is not a refusal of the account: say so, and how to turn it on.
    if (offApi) {
      // The service Google named as off (Cloud Storage may name storage-api.googleapis.com), else the host read.
      const service = (error as GcpApiError).service ?? new URL(url).hostname;
      return { items: [], unreachable: null,
        coverage: apiOffCoverage(resourceType, scope, service, projectId) };
    }
    status = items.length ? 'partial'
      : (error instanceof GcpApiError || error instanceof GcpCredentialsError) &&
        (error.status === 401 || error.status === 403) ? 'denied' : 'failed';
    message = status === 'denied' ? 'Permission to list resources was denied.' : 'The inventory listing could not be completed.';
  }
  const coverage: InventoryCoverage = { resourceType, scope, status, count: items.length, message };
  return { items, coverage, unreachable: unreachableKnown ? [...unreachableRegions].sort() : null };
}

/** The coverage message of a listing that left out regions closed by a location policy. Empty when none. */
function locationPolicyGapMessage(regions: readonly string[]): string {
  return regions.length ? `Not read in ${[...regions].sort().join(', ')}: closed to this project by a location policy.` : '';
}

/** The coverage message of a listing whose API is off in the project. */
const INVENTORY_KIND_NAMES: Record<InventoryCoverage['resourceType'], string> = {
  service: 'Cloud Run services', job: 'Cloud Run jobs', database: 'Cloud SQL instances',
  secret: 'Secret Manager secrets', bucket: 'Cloud Storage buckets', schedule: 'Cloud Scheduler jobs',
};

/**
 * The coverage of a listing whose API is off in the project: `unavailable`, the service Google named
 * as off, the command that turns it on, and a sentence naming the kind that was not read.
 */
export function apiOffCoverage(
  resourceType: InventoryCoverage['resourceType'], scope: string, service: string, projectId: string,
): InventoryCoverage {
  const enableCommand = `gcloud services enable ${service} --project=${projectId}`;
  return {
    resourceType, scope, status: 'unavailable', count: 0, service, enableCommand,
    message: `${INVENTORY_KIND_NAMES[resourceType] ?? 'These resources'} were not read: the ${service} API is turned off in this project. `
      + `Turn it on in APIs & Services (or: ${enableCommand}), then sync again.`,
  };
}

/** "Delete project" could read none of the project's listings: nothing it shows would be true. */
export class ProjectContentsUnreadableError extends Error {}

/**
 * Google's answer for an API that is not turned on in the project: the reason SERVICE_DISABLED
 * (ErrorInfo, or `accessNotConfigured` in the older format, see `gcpErrorReason`). Only an answer
 * with no reason at all falls back to Google's own sentence, in full: a 403 that merely says
 * something "is disabled" (a billing account, a key) is not an API that is off.
 */
function isApiDisabledError(error: unknown): boolean {
  if (!(error instanceof GcpApiError) || error.status !== 403) return false;
  if (error.reason !== undefined) return error.reason === 'SERVICE_DISABLED';
  return /\bhas not been used in project \S+ before or it is disabled\b/i.test(error.message);
}

const SCHEDULER_API = 'https://cloudscheduler.googleapis.com/v1';

interface CloudSchedulerJobResource {
  name?: string;
  description?: string;
  schedule?: string;
  timeZone?: string;
  state?: string;
  userUpdateTime?: string;
  scheduleTime?: string;
  lastAttemptTime?: string;
  httpTarget?: { uri?: string; httpMethod?: string };
  pubsubTarget?: { topicName?: string };
  appEngineHttpTarget?: { relativeUri?: string; httpMethod?: string };
}

/** Cloud Scheduler's state as the status Soldeck stores. */
function mapSchedulerStatus(state?: string): string {
  switch (state) {
    case 'ENABLED': return 'enabled';
    case 'PAUSED': return 'paused';
    case 'DISABLED': return 'disabled';
    case 'UPDATE_FAILED': return 'failed';
    default: return 'unknown';
  }
}

/**
 * The address an HTTP target calls, without its query string, fragment or any user and password in
 * it: those can hold tokens, and Soldeck stores this in its database. Headers and bodies are never read.
 */
function schedulerTargetAddress(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    const url = new URL(uri);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function schedulerJobMetadata(job: CloudSchedulerJobResource): ScheduleMetadata {
  const text = (value: unknown, max = 500) => typeof value === 'string' && value ? value.slice(0, max) : null;
  const address = schedulerTargetAddress(job.httpTarget?.uri);
  const targetJob = scheduleRunJobTarget(address);
  const appEnginePath = text(job.appEngineHttpTarget?.relativeUri)?.split(/[?#]/)[0] ?? null;
  return {
    schedule: text(job.schedule),
    timeZone: text(job.timeZone),
    state: text(job.state),
    description: text(job.description),
    targetKind: targetJob ? 'run_job' : job.httpTarget ? 'http' : job.pubsubTarget ? 'pubsub'
      : job.appEngineHttpTarget ? 'app_engine' : 'unknown',
    targetUri: job.httpTarget ? address : appEnginePath,
    httpMethod: text(job.httpTarget?.httpMethod ?? job.appEngineHttpTarget?.httpMethod),
    targetTopic: text(job.pubsubTarget?.topicName),
    targetJob,
    nextRunTime: text(job.scheduleTime),
    lastAttemptTime: text(job.lastAttemptTime),
    updateTime: text(job.userUpdateTime),
  };
}

/**
 * Cloud Scheduler jobs in every location of the project. Scheduler has no "all locations" listing
 * for jobs, so the locations are listed first and then the jobs of each one. The result is one
 * coverage entry (`schedule`, `*`): complete only when the locations and every location's jobs
 * were read. A project where the Cloud Scheduler API is not turned on holds no scheduler jobs: that
 * is a complete, empty answer, not a failed sync.
 *
 * Soldeck's own schedules (the schedule of a managed Job) are in this list too: scheduler jobs carry
 * no labels, so the inventory step (packages/db, `dropSoldeckSchedules`) drops them by name.
 */
export async function scanSchedulerJobs(
  tokenProvider: GcpReads, projectId: string, signal?: AbortSignal,
  closedRegions: LocationPolicyCheck = locationPolicyCheck(tokenProvider, projectId, signal),
): Promise<{ resources: ScannedGcpResource<'schedule'>[]; coverage: InventoryCoverage }> {
  signal?.throwIfAborted();
  const project = `${SCHEDULER_API}/projects/${encodeURIComponent(projectId)}`;
  const locations = await readInventoryListing<{ locationId: string }>(tokenProvider, projectId, {
    resourceType: 'schedule', scope: '*', url: `${project}/locations`, collection: 'locations', signal, disabledApiIsEmpty: true,
    valid: item => typeof item.locationId === 'string' && /^[a-z][a-z0-9-]*$/.test(item.locationId),
  });
  const regions = [...new Set(locations.items.map(item => item.locationId))];
  const jobLists: Awaited<ReturnType<typeof readInventoryListing<CloudSchedulerJobResource>>>[] = [];
  // About 35 locations, each one small read (measured live in round 19): ten at a time keeps a sync short.
  const regionalConcurrency = 10;
  for (let offset = 0; offset < regions.length; offset += regionalConcurrency) {
    signal?.throwIfAborted();
    jobLists.push(...await Promise.all(regions.slice(offset, offset + regionalConcurrency).map(scope =>
      readInventoryListing<CloudSchedulerJobResource>(tokenProvider, projectId, {
        resourceType: 'schedule', scope, url: `${project}/locations/${scope}/jobs`, collection: 'jobs', signal,
        closedRegions, disabledApiIsEmpty: true,
        valid: item => typeof item.name === 'string' &&
          /^projects\/[^/]+\/locations\/[^/]+\/jobs\/[^/]+$/.test(item.name) &&
          parseLocationFromResourceName(item.name, '') === scope,
      }),
    )));
  }

  const resources: ScannedGcpResource<'schedule'>[] = [];
  for (const list of jobLists) {
    for (const job of list.items) {
      resources.push({
        resourceType: 'schedule',
        nativeName: shortResourceName(job.name),
        region: list.coverage.scope,
        status: mapSchedulerStatus(job.state),
        labels: {},
        metadata: { ...schedulerJobMetadata(job) },
      });
    }
  }

  const lists = [locations.coverage, ...jobLists.map(list => list.coverage)];
  const incomplete = lists.filter(entry => entry.status !== 'complete');
  const status: InventoryCoverage['status'] = incomplete.length === 0 ? 'complete'
    : resources.length > 0 || lists.some(entry => entry.status === 'complete' && entry !== locations.coverage) ? 'partial'
      : incomplete.every(entry => entry.status === 'denied') ? 'denied'
        : incomplete.some(entry => entry.status === 'partial') ? 'partial' : 'failed';
  // Locations closed by a location policy are named; any other gap keeps the general message.
  const gaps = incomplete.filter(entry => entry.message === LOCATION_POLICY_GAP);
  const message = status === 'complete' ? null
    : gaps.length === incomplete.length ? locationPolicyGapMessage(gaps.map(entry => entry.scope))
      : status === 'denied' ? 'Permission to list resources was denied.'
        : status === 'partial' ? 'The inventory listing was incomplete.' : 'The inventory listing could not be completed.';
  return { resources, coverage: { resourceType: 'schedule', scope: '*', status, count: resources.length, message } };
}

async function scanCompleteProjectResources(
  tokenProvider: GcpUserTokenProvider, projectId: string, defaultRegion: string, signal?: AbortSignal,
) {
  const { resources, coverage } = await scanProjectResources(tokenProvider, projectId, defaultRegion, signal);
  if (coverage.some(entry => entry.status !== 'complete')) throw new Error('GCP inventory is incomplete.');
  return resources;
}

function formatHttpRequestLog(httpRequest: NonNullable<CloudLoggingEntry['httpRequest']>): string {
  const method = httpRequest.requestMethod?.trim() || 'HTTP';
  const url = httpRequest.requestUrl?.trim() || '/';
  const statusPart = typeof httpRequest.status === 'number' ? ` -> ${httpRequest.status}` : '';
  const latencyPart = httpRequest.latency?.trim() ? ` (${httpRequest.latency.trim()})` : '';
  return `${method} ${url}${statusPart}${latencyPart}`;
}

export async function fetchCloudLogPage(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  filter: string,
  pageSize = 25,
  pageToken?: string,
  signal?: AbortSignal,
): Promise<{ entries: ExternalResourceLogEntry[]; nextPageToken?: string }> {
  const response = await tokenProvider.requestJson<{ entries?: CloudLoggingEntry[]; nextPageToken?: string }>(
    projectId,
    'https://logging.googleapis.com/v2/entries:list',
    {
      method: 'POST',
      signal,
      body: JSON.stringify({
        resourceNames: [`projects/${projectId}`],
        filter,
        orderBy: 'timestamp desc',
        pageSize,
        pageToken,
      }),
    },
  );

  const entries = (response.entries ?? []).map(entry => {
    const message =
      entry.textPayload ??
      (typeof entry.jsonPayload?.message === 'string'
        ? entry.jsonPayload.message
        : entry.jsonPayload
          ? JSON.stringify(entry.jsonPayload)
          : entry.protoPayload?.methodName ??
            (entry.httpRequest ? formatHttpRequestLog(entry.httpRequest) : '(empty log entry)'));
    return {
      timestamp: entry.timestamp ?? entry.receiveTimestamp ?? new Date().toISOString(),
      severity: mapLogSeverity(entry.severity),
      message,
      ...(entry.resource?.labels?.revision_name && { revisionName: entry.resource.labels.revision_name }),
    };
  });
  return { entries, nextPageToken: response.nextPageToken || undefined };
}

async function pollCloudRunOperation<TResponse = Record<string, unknown>>(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  operation: LongRunningOperation<TResponse>,
  pollIntervalMs: number,
  maxPollAttempts: number,
  throwTerminalError = true,
): Promise<LongRunningOperation<TResponse>> {
  let current = operation;
  let attempts = 0;

  while (!current.done) {
    if (!current.name) {
      throw new GcpApiError('Cloud Run operation response did not include an operation name.', 500, 'run.googleapis.com');
    }
    if (attempts >= maxPollAttempts) {
      throw new GcpApiError(`Timed out waiting for Cloud Run operation ${current.name}.`, 504, current.name);
    }
    attempts += 1;
    await sleep(pollIntervalMs);
    current = await tokenProvider.requestJson<LongRunningOperation<TResponse>>(
      projectId,
      `https://run.googleapis.com/v2/${current.name}`,
    );
  }

  if (current.error && throwTerminalError) {
    throw new GcpApiError(
      current.error.message ?? `Cloud Run operation ${current.name ?? ''} failed.`,
      current.error.code ?? 500,
      current.name ?? 'run.googleapis.com',
    );
  }

  return current;
}

function observeCloudRunConditions(conditions: CloudRunCondition[] = []): ObservedCondition[] {
  return conditions.map(({ type, state, reason, revisionReason, executionReason, message }) => ({
    type: type ?? 'UNKNOWN',
    state: state ?? 'UNKNOWN',
    reason: reason ?? revisionReason ?? executionReason,
    message,
  }));
}

function observeCloudRunTraffic(entries: CloudRunTrafficTarget[] = []): ObservedServiceTrafficAllocation[] {
  return entries.map(({ type, revision, percent, tag, uri }) => ({
    type: type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? 'latest'
      : type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' ? 'revision'
      : 'unknown',
    revision: shortResourceName(revision) || undefined,
    percent: percent ?? 0,
    tag,
    uri,
  }));
}

function observeServiceAuthentication(
  invokerIamDisabled: boolean | undefined,
  allUsersInvoker: boolean | undefined,
): ObservedServiceAuthentication {
  const evidence = { invokerIamDisabled, allUsersInvoker };
  if (invokerIamDisabled === true) {
    return {
      ...evidence,
      state: 'anonymous_allowed',
      evidence: 'invoker_check_disabled',
      detail: 'Invoker IAM check is disabled on this Cloud Run service (anonymous requests are allowed within ingress rules).',
    };
  }
  if (allUsersInvoker === true) {
    return {
      ...evidence,
      state: 'anonymous_allowed',
      evidence: 'direct_service_policy',
      detail: 'The Service IAM policy directly grants Cloud Run invocation to allUsers. Ingress rules still apply.',
    };
  }
  if (allUsersInvoker === false) {
    return {
      ...evidence,
      state: 'unknown',
      evidence: 'direct_service_policy',
      detail: 'Soldeck could not tell whether this service is public. No direct public-access grant was found; inherited access rules were not checked.',
    };
  }
  return {
    ...evidence,
    state: 'unknown',
    evidence: 'unavailable',
    detail: 'The Service IAM policy could not be read. Verify policy access and inherited permissions in GCP Console.',
  };
}

async function inspectAllUsersInvoker(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  serviceUrl: string,
): Promise<boolean | undefined> {
  try {
    const policy = await tokenProvider.requestJson<{
      bindings?: Array<{ role?: string; members?: string[]; condition?: object }>;
    }>(projectId, `${serviceUrl}:getIamPolicy?options.requestedPolicyVersion=3`);
    return (policy.bindings ?? []).some(binding =>
      (binding.role === 'roles/run.invoker' || binding.role === 'roles/run.servicesInvoker') &&
      binding.members?.includes('allUsers') && !binding.condition,
    );
  } catch {
    return undefined;
  }
}

/** At most this many buckets are checked for Soldeck state per discovery (two small listings each). */
const STATE_PROBE_BUCKET_LIMIT = 50;

/**
 * Whether a bucket holds Soldeck state objects (`soldeck/`, `soldeck-artifacts/`, noncurrent
 * versions included): true, false, or null when it could not be checked. A display hint only: the
 * bucket deletion worker checks again itself before deleting anything.
 */
export async function bucketHoldsSoldeckState(
  tokenProvider: GcpReads, projectId: string, bucketName: string,
): Promise<boolean | null> {
  try {
    for (const prefix of SOLDECK_STATE_OBJECT_PREFIXES) {
      const query = new URLSearchParams({ prefix, versions: 'true', maxResults: '1', fields: 'items(name),nextPageToken' });
      const body = await tokenProvider.requestJson<{ items?: Array<{ name?: string }>; nextPageToken?: string } | null>(
        projectId, `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}/o?${query}`,
        { signal: AbortSignal.timeout(8_000) });
      // An empty page with a continuation token cannot rule anything out: treat it as holding state.
      if (body?.items?.length || body?.nextPageToken) return true;
    }
    return false;
  } catch {
    return null;
  }
}

async function markBucketsHoldingSoldeckState(
  tokenProvider: GcpReads, projectId: string, resources: ScannedGcpResource[],
) {
  const buckets = resources.filter(resource => resource.resourceType === 'bucket').slice(0, STATE_PROBE_BUCKET_LIMIT);
  await Promise.all(buckets.map(async bucket => {
    if (await bucketHoldsSoldeckState(tokenProvider, projectId, bucket.nativeName)) bucket.metadata.holdsSoldeckState = true;
  }));
}

export class GcpExternalResourceDiscoveryAdapter implements ExternalResourceDiscoveryPort {
  private readonly tokenProvider: GcpUserTokenProvider;

  constructor(
    options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider,
    /** The worker's sync: the project map of the same sync reads the same listings from here (`SyncReads`). */
    private readonly syncReads?: SyncReads,
  ) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
  }

  async discoverExternalResources(target: Readonly<CloudTarget>, context?: DiscoveryScanContext): Promise<ExternalResourceScan & {
    snapshotResources: ExternalResourceScan['resources'];
  }> {
    // The project map of the same sync reads the same listings from this session; any other scan reads alone.
    const session = await this.syncReads?.join(target.projectId, 'inventory', context?.syncId);
    try {
      return await this.scanForSync(session ?? this.tokenProvider, target);
    } finally {
      session?.release('inventory');
    }
  }

  private async scanForSync(reads: GcpReads, target: Readonly<CloudTarget>) {
    // One read of the location policy for the whole sync, and only when a region answers as closed.
    const closedRegions = locationPolicyCheck(reads, target.projectId);
    const [{ resources, coverage }, schedules] = await Promise.all([
      scanProjectResources(reads, target.projectId, target.defaultRegion, undefined, closedRegions),
      scanSchedulerJobs(reads, target.projectId, undefined, closedRegions),
    ]);
    // Only this scan looks into buckets, each look with its own time limit: not a shared read.
    await markBucketsHoldingSoldeckState(this.tokenProvider, target.projectId, resources);
    const stripLabels = ({ resourceType, nativeName, region, status, metadata }: ScannedGcpResource<ExternalResourceType>) =>
      ({ resourceType, nativeName, region, status, metadata });
    // `managed-by=soldeck` resources stay in: the inventory step (packages/db, `classifySoldeckLabelled`)
    // drops this install's own and keeps another install's as read-only items. Labels stay in metadata.
    // Cloud Scheduler jobs are listed but not compared between syncs, so they stay out of the snapshot.
    return {
      coverage: [...coverage, schedules.coverage],
      resources: [...resources, ...schedules.resources].map(stripLabels),
      snapshotResources: resources.map(stripLabels),
    };
  }

  /**
   * Everything in the project that "Delete project" lists, read now as the signed-in account.
   * Read-only. The same listings as a sync, but every bucket is looked into for Soldeck's records
   * (a sync stops after the first 50): a bucket that could not be looked into says so
   * (`metadata.holdsSoldeckStateUnknown`). Labels stay in `metadata.labels`, and this install's
   * own resources stay in: the caller sorts them.
   */
  async readProjectContents(target: Readonly<Pick<CloudTarget, 'projectId' | 'defaultRegion'>>, signal?: AbortSignal): Promise<ExternalResourceScan> {
    // First the project itself. The listings below turn a failed request into "not complete", so a
    // read that cannot work at all must fail here: signed out (also a 401 Google keeps answering)
    // throws SignInRequiredError, anything else (network, 403) throws, and the caller shows the
    // latest sync instead of a project that looks empty.
    await this.tokenProvider.requestJson(target.projectId,
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(target.projectId)}`, { signal });
    const closedRegions = locationPolicyCheck(this.tokenProvider, target.projectId, signal);
    const [{ resources, coverage }, schedules] = await Promise.all([
      scanProjectResources(this.tokenProvider, target.projectId, target.defaultRegion, signal, closedRegions),
      scanSchedulerJobs(this.tokenProvider, target.projectId, signal, closedRegions),
    ]);
    const buckets = resources.filter(resource => resource.resourceType === 'bucket');
    const concurrency = 10;
    for (let offset = 0; offset < buckets.length; offset += concurrency) {
      signal?.throwIfAborted();
      await Promise.all(buckets.slice(offset, offset + concurrency).map(async bucket => {
        const holds = await bucketHoldsSoldeckState(this.tokenProvider, target.projectId, bucket.nativeName);
        if (holds === true) bucket.metadata.holdsSoldeckState = true;
        if (holds === null) bucket.metadata.holdsSoldeckStateUnknown = true;
      }));
    }
    const allCoverage = [...coverage, schedules.coverage];
    if (!allCoverage.some(entry => entry.status === 'complete')) {
      throw new ProjectContentsUnreadableError('Google Cloud answered none of the listings of this project.');
    }
    return {
      coverage: allCoverage,
      resources: [...resources, ...schedules.resources].map(({ resourceType, nativeName, region, status, metadata }) =>
        ({ resourceType, nativeName, region, status, metadata })),
    };
  }

  async observeExternalResource(
    target: Readonly<CloudTarget>,
    resource: Readonly<ExternalResource>,
    options?: ObserveResourceOptions,
  ): Promise<ExternalResourceObservation> {
    const logRevisionName = options?.logRevisionName;
    if (logRevisionName !== undefined && !isValidCloudRunRevisionName(logRevisionName)) {
      throw new Error('Invalid revision name filter.');
    }

    const projectId = target.projectId;
    const encodedProject = encodeURIComponent(projectId);
    const encodedRegion = encodeURIComponent(resource.region);
    const encodedName = encodeURIComponent(resource.nativeName);

    let liveStatus = resource.status;
    let serviceUrl: string | undefined;
    let serviceOverview: ObservedServiceOverview | undefined;
    let revisionsNextPageToken: string | undefined;
    let logFilterRevision: string | undefined;
    let logsUnavailableReason: string | undefined;
    let databaseOverview: ObservedDatabaseOverview | undefined;
    let revisionsOrExecutions: ExternalResourceRevisionOrExecution[] = [];
    let logFilter = '';

    switch (resource.resourceType) {
      case 'service': {
        const serviceEndpoint = `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/services/${encodedName}`;
        const requestedPageSize = options?.revisionsPageSize ?? 20;
        const pageSize = Number.isNaN(requestedPageSize)
          ? 20
          : Math.min(50, Math.max(1, Math.trunc(requestedPageSize)));
        const pageTokenParam = options?.revisionsPageToken
          ? `&pageToken=${encodeURIComponent(options.revisionsPageToken)}`
          : '';
        const [service, revisionsResp, allUsersInvoker] = await Promise.all([
          this.tokenProvider.requestJson<CloudRunServiceResource>(projectId, serviceEndpoint),
          this.tokenProvider.requestJson<{ revisions?: CloudRunRevisionResource[]; nextPageToken?: string }>(
            projectId,
            `${serviceEndpoint}/revisions?pageSize=${pageSize}${pageTokenParam}`,
          ),
          inspectAllUsersInvoker(this.tokenProvider, projectId, serviceEndpoint),
        ]);
        liveStatus = mapCloudRunStatus(service.conditions, service.reconciling);
        serviceUrl = service.uri || undefined;
        revisionsNextPageToken = revisionsResp.nextPageToken || undefined;

        const desiredTraffic = observeCloudRunTraffic(service.traffic);
        const effectiveTraffic = observeCloudRunTraffic(service.trafficStatuses);
        const template = service.template;
        const container = template?.containers?.[0];
        const envVarNames: string[] = [];
        const secretRefs: NonNullable<ObservedServiceOverview['secretRefs']> = [];
        for (const env of container?.env ?? []) {
          const ref = env.valueSource?.secretKeyRef;
          if (ref) {
            secretRefs.push({ envName: env.name, secret: ref.secret, version: ref.version });
          } else {
            envVarNames.push(env.name);
          }
        }
        serviceOverview = {
          nativeResourceName: service.name,
          etag: service.etag,
          uri: service.uri,
          ingress: service.ingress,
          authentication: observeServiceAuthentication(service.invokerIamDisabled, allUsersInvoker),
          serviceAccount: template?.serviceAccount,
          latestReadyRevision: service.latestReadyRevision,
          latestCreatedRevision: service.latestCreatedRevision,
          updateTime: service.updateTime,
          reconciling: service.reconciling,
          conditions: observeCloudRunConditions(service.conditions),
          desiredTraffic,
          effectiveTraffic,
          cpu: container?.resources?.limits?.cpu,
          memory: container?.resources?.limits?.memory,
          port: container?.ports?.[0]?.containerPort,
          concurrency: template?.maxInstanceRequestConcurrency,
          timeout: template?.timeout,
          minInstances: template?.scaling?.minInstanceCount,
          maxInstances: template?.scaling?.maxInstanceCount,
          image: container?.image,
          envVarNames,
          secretRefs,
        };

        const trafficEntries = service.trafficStatuses ?? service.traffic ?? [];
        const latestReady = shortResourceName(service.latestReadyRevision);
        function targetRevision(entry: CloudRunTrafficTarget): string {
          if (entry.revision) return shortResourceName(entry.revision);
          return entry.type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? latestReady : '';
        }
        const trafficByRevision = new Map<string, number>();
        for (const entry of trafficEntries) {
          const revision = targetRevision(entry);
          if (revision && typeof entry.percent === 'number') {
            trafficByRevision.set(revision, (trafficByRevision.get(revision) ?? 0) + entry.percent);
          }
        }
        const tagEntries = [...(service.trafficStatuses ?? []), ...(service.traffic ?? [])];
        revisionsOrExecutions = (revisionsResp.revisions ?? []).map(rev => {
          const id = shortResourceName(rev.name);
          const trafficPercent = trafficByRevision.get(id);
          const tags = new Set<string>();
          const tagUrls = new Set<string>();
          for (const entry of tagEntries) {
            if (!id || targetRevision(entry) !== id || !entry.tag) continue;
            tags.add(entry.tag);
            if (entry.uri) tagUrls.add(entry.uri);
          }
          return {
            id,
            label: id,
            status: mapCloudRunStatus(rev.conditions, rev.reconciling),
            createdAt: rev.createTime ?? new Date().toISOString(),
            ...(trafficPercent !== undefined ? { trafficPercent } : {}),
            tags: [...tags],
            tagUrls: [...tagUrls],
            image: rev.containers?.[0]?.image,
            conditions: observeCloudRunConditions(rev.conditions),
            reconciling: rev.reconciling,
          };
        });
        logFilter = `resource.type="cloud_run_revision" AND resource.labels.service_name="${resource.nativeName}" AND resource.labels.location="${resource.region}"`;
        if (logRevisionName !== undefined) {
          logFilter += ` AND resource.labels.revision_name="${logRevisionName}"`;
          logFilterRevision = logRevisionName;
        }
        break;
      }

      case 'job': {
        const [job, executionsResp] = await Promise.all([
          this.tokenProvider.requestJson<CloudRunJobResource>(
            projectId,
            `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}`,
          ),
          this.tokenProvider.requestJson<{ executions?: CloudRunExecutionResource[] }>(
            projectId,
            `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}/executions?pageSize=10`,
          ),
        ]);
        liveStatus = mapCloudRunStatus(job.conditions, job.reconciling);
        revisionsOrExecutions = (executionsResp.executions ?? []).map(exec => {
          const id = shortResourceName(exec.name);
          const status =
            (exec.failedCount ?? 0) > 0
              ? 'failed'
              : (exec.runningCount ?? 0) > 0
                ? 'running'
                : (exec.succeededCount ?? 0) > 0
                  ? 'succeeded'
                  : mapCloudRunStatus(exec.conditions, false);
          return {
            id,
            label: id,
            status,
            createdAt: exec.createTime ?? new Date().toISOString(),
          };
        });
        logFilter = `resource.type="cloud_run_job" AND resource.labels.job_name="${resource.nativeName}" AND resource.labels.location="${resource.region}"`;
        break;
      }

      case 'database': {
        const [instance, backupsResp, opsResp] = await Promise.all([
          this.tokenProvider.requestJson<CloudSqlInstanceResource>(
            projectId,
            `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedName}`,
          ),
          this.tokenProvider.requestJson<{ items?: CloudSqlBackupRunResource[] }>(
            projectId,
            `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedName}/backupRuns?maxResults=10`,
          ),
          this.tokenProvider
            .requestJson<{ items?: Array<CloudSqlOperation & { operationType?: string; startTime?: string; insertTime?: string }> }>(
              projectId,
              `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/operations?instance=${encodedName}&maxResults=6`,
            )
            .catch(() => ({ items: [] })),
        ]);
        const stopped = instance.state === 'RUNNABLE' && instance.settings?.activationPolicy === 'NEVER';
        liveStatus = stopped ? 'stopped' : mapCloudSqlStatus(instance.state);
        const ips = instance.ipAddresses ?? [];
        const privateIp = ips.find(ip => ip.type === 'PRIVATE')?.ipAddress;
        const publicIp = ips.find(ip => ip.type === 'PRIMARY')?.ipAddress;
        const diskSizeRaw = instance.settings?.dataDiskSizeGb;
        const diskSizeGb = diskSizeRaw !== undefined && Number.isFinite(Number(diskSizeRaw)) ? Number(diskSizeRaw) : undefined;
        const iamFlag = instance.settings?.databaseFlags?.find(f => f.name === 'cloudsql.iam_authentication');
        databaseOverview = {
          state: instance.state ?? 'UNKNOWN',
          ...(instance.settings?.activationPolicy ? { activationPolicy: instance.settings.activationPolicy } : {}),
          ...(instance.databaseVersion ? { databaseVersion: instance.databaseVersion } : {}),
          ...(instance.settings?.tier ? { tier: instance.settings.tier } : {}),
          ...(instance.settings?.availabilityType ? { availabilityType: instance.settings.availabilityType } : {}),
          ...(instance.gceZone ? { gceZone: instance.gceZone } : {}),
          ...(diskSizeGb !== undefined ? { diskSizeGb } : {}),
          ...(instance.settings?.storageAutoResize !== undefined ? { diskAutoresize: instance.settings.storageAutoResize } : {}),
          diskAutoresizeLimitGb: Number(instance.settings?.storageAutoResizeLimit ?? 0),
          ...(instance.settings?.backupConfiguration?.backupRetentionSettings?.retainedBackups !== undefined
            ? { backupRetentionCount: instance.settings.backupConfiguration.backupRetentionSettings.retainedBackups } : {}),
          databaseFlags: (instance.settings?.databaseFlags ?? []).flatMap(flag =>
            typeof flag.name === 'string' && typeof flag.value === 'string' ? [{ name: flag.name, value: flag.value }] : []),
          ...(privateIp ? { privateIp } : {}),
          ...(publicIp ? { publicIp } : {}),
          ...(instance.connectionName ? { connectionName: instance.connectionName } : {}),
          ...(instance.settings?.backupConfiguration?.enabled !== undefined
            ? { backupEnabled: instance.settings.backupConfiguration.enabled }
            : {}),
          ...(instance.settings?.backupConfiguration?.startTime
            ? { backupStartTime: instance.settings.backupConfiguration.startTime }
            : {}),
          ...(instance.settings?.backupConfiguration?.pointInTimeRecoveryEnabled !== undefined
            ? { pointInTimeRecovery: instance.settings.backupConfiguration.pointInTimeRecoveryEnabled }
            : {}),
          iamAuthEnabled: iamFlag?.value === 'on',
          ...(instance.settings?.deletionProtectionEnabled !== undefined
            ? { deletionProtection: instance.settings.deletionProtectionEnabled }
            : {}),
          recentOperations: (opsResp.items ?? []).slice(0, 6).map(op => ({
            id: op.name ?? 'unknown',
            operationType: op.operationType ?? 'UPDATE',
            status: (op.status ?? 'UNKNOWN').toLowerCase(),
            startedAt: op.startTime ?? op.insertTime ?? new Date().toISOString(),
            ...(op.endTime ? { endedAt: op.endTime } : {}),
          })),
        };
        revisionsOrExecutions = (backupsResp.items ?? []).map(backup => {
          const cleanDesc = backup.description
            ? backup.description.replace(/\s*\([0-9a-f]{8}-[0-9a-f-]{27}\)\s*$/i, '').trim()
            : '';
          const fallbackLabel = backup.type === 'AUTOMATED'
            ? 'Automated backup'
            : backup.type === 'ON_DEMAND'
              ? 'On-demand backup'
              : `Backup ${backup.id ?? ''}`.trim();
          return {
            id: String(backup.id ?? 'unknown'),
            label: cleanDesc || fallbackLabel,
            status: (backup.status ?? 'unknown').toLowerCase(),
            createdAt: backup.startTime ?? backup.enqueuedTime ?? new Date().toISOString(),
          };
        });
        logFilter = `resource.type="cloudsql_database" AND resource.labels.database_id="${projectId}:${resource.nativeName}"`;
        break;
      }

      case 'secret': {
        const versionsResp = await this.tokenProvider.requestJson<{
          versions?: SecretManagerVersionResource[];
        }>(
          projectId,
          `https://secretmanager.googleapis.com/v1/projects/${encodedProject}/secrets/${encodedName}/versions?pageSize=10`,
        );
        const versions = versionsResp.versions ?? [];
        const hasEnabled = versions.some(v => v.state === 'ENABLED');
        liveStatus = hasEnabled || versions.length === 0 ? 'active' : 'disabled';
        revisionsOrExecutions = versions.map(ver => {
          const id = shortResourceName(ver.name);
          return {
            id,
            label: `v${id}`,
            status: (ver.state ?? 'unknown').toLowerCase(),
            createdAt: ver.createTime ?? new Date().toISOString(),
          };
        });
        logFilter = `protoPayload.resourceName:"projects/${projectId}/secrets/${resource.nativeName}"`;
        break;
      }

      case 'bucket': {
        await this.tokenProvider.requestJson<StorageBucketResource>(
          projectId,
          `https://storage.googleapis.com/storage/v1/b/${encodedName}`,
        );
        liveStatus = 'active';
        revisionsOrExecutions = [];
        logFilter = `resource.type="gcs_bucket" AND resource.labels.bucket_name="${resource.nativeName}"`;
        break;
      }

      case 'schedule': {
        const job = await this.tokenProvider.requestJson<CloudSchedulerJobResource>(
          projectId,
          `${SCHEDULER_API}/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}`,
        );
        liveStatus = mapSchedulerStatus(job.state);
        revisionsOrExecutions = [];
        break;
      }
    }

    let logs: ExternalResourceLogEntry[] = [];
    try {
      if (logFilter && options?.includeLogs !== false) {
        logs = (await fetchCloudLogPage(this.tokenProvider, projectId, logFilter, 25)).entries;
      }
    } catch (error) {
      if (resource.resourceType !== 'service') throw error;
      logsUnavailableReason = 'Could not read Cloud Logging entries (check Logging Viewer permissions).';
    }

    return {
      resourceId: resource.id,
      resourceType: resource.resourceType,
      nativeName: resource.nativeName,
      region: resource.region,
      ownership: 'external',
      liveStatus,
      ...(serviceUrl ? { serviceUrl } : {}),
      ...(serviceOverview ? { serviceOverview } : {}),
      ...(revisionsNextPageToken ? { revisionsNextPageToken } : {}),
      ...(logFilterRevision ? { logFilterRevision } : {}),
      ...(logsUnavailableReason ? { logsUnavailableReason } : {}),
      ...(databaseOverview ? { databaseOverview } : {}),
      observedAt: new Date().toISOString(),
      consoleUrl:
        resource.consoleUrl ||
        gcpConsoleUrl(projectId, resource.region, resource.resourceType, resource.nativeName),
      revisionsOrExecutions,
      logs,
    };
  }
}

interface CloudBuildSource {
  gitSource?: { url?: string; revision?: string };
  storageSource?: Partial<Omit<StagedBuildSource, 'directory'>>;
}

interface CloudBuildResource {
  tags?: string[];
  images?: string[];
  steps?: { name?: string; entrypoint?: string; args?: string[]; dir?: string }[];
  source?: CloudBuildSource;
  id?: string;
  status?:
    | 'STATUS_UNKNOWN'
    | 'PENDING'
    | 'QUEUED'
    | 'WORKING'
    | 'SUCCESS'
    | 'FAILURE'
    | 'INTERNAL_ERROR'
    | 'TIMEOUT'
    | 'CANCELLED'
    | 'EXPIRED';
  statusDetail?: string;
  logUrl?: string;
  results?: {
    images?: Array<{ name?: string; digest?: string }>;
  };
}

interface GcpDeploymentAdapterOptions extends GcpOpsAdapterOptions {
  /** Returns log lines for changes it made on the way (APIs turned on). */
  prepareImageBuild?: (projectId: string, region: string) => Promise<readonly string[] | void>;
  githubApp?: Pick<GitHubAppClient, 'repositoryToken'>;
  githubAppSourceBucket?: string;
  githubAppSourceBucketProject?: string;
  githubArchiveFetch?: typeof fetch;
  /**
   * Image cleanup around every rollout of an image (image-cleanup.ts). `beforeRollout` removes
   * Soldeck's "unused" mark from the image before a revision or job can use it; when it throws,
   * nothing is rolled out. `afterRollout` runs after the rollout, also when it failed (it may have
   * created the revision first), and returns log lines; it never fails the deploy.
   */
  imageCleanup?: {
    beforeRollout(execution: DeploymentExecution, image: string): Promise<readonly string[] | void>;
    afterRollout(execution: DeploymentExecution, image: string): Promise<readonly string[]>;
  };
}

const githubSourceBucketLabel = 'soldeck-github-app-source';
const githubSourceRetentionDays = 3;

interface GitHubSourceBucket {
  softDeletePolicy?: { retentionDurationSeconds?: string };
  projectNumber?: string;
  labels?: Record<string, string>;
  iamConfiguration?: {
    publicAccessPrevention?: string;
    uniformBucketLevelAccess?: { enabled?: boolean };
  };
  lifecycle?: { rule?: Array<{
    action: { type: string };
    condition: Record<string, unknown>;
  }> };
}

function isPrivateGitHubSourceBucket(bucket: GitHubSourceBucket): boolean {
  return bucket.iamConfiguration?.publicAccessPrevention === 'enforced' &&
    bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled === true;
}

export class GcpDeploymentExecutionAdapter implements DeploymentExecutionPort {
  private readonly tokenProvider: GcpUserTokenProvider;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;

  constructor(private readonly options: GcpDeploymentAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 450;
  }

  private async githubRepositoryToken(execution: DeploymentExecution) {
    if (execution.source.sourceType !== 'git_cloud_build') return;
    const { githubInstallationId, githubRepositoryId, repo } = execution.source;
    if (!githubInstallationId && !githubRepositoryId) return;
    const { githubApp } = this.options;
    if (!githubApp || !githubInstallationId || !githubRepositoryId) {
      throw new DeploymentConflict('Configure GitHub App access for this deployment.');
    }
    return githubApp.repositoryToken(githubInstallationId, githubRepositoryId, repo);
  }

  async verifyGitSourceAccess(execution: DeploymentExecution): Promise<void> {
    await this.githubRepositoryToken(execution);
  }

  async prepareGitHubSourceBucket(execution: Pick<DeploymentExecution, 'projectId' | 'region'>): Promise<string> {
    const { projectId, region } = execution;
    const { githubAppSourceBucket, githubAppSourceBucketProject } = this.options;
    const shared = Boolean(githubAppSourceBucket && !githubAppSourceBucketProject);
    const bucket = githubAppSourceBucket && (shared || projectId === githubAppSourceBucketProject)
      ? githubAppSourceBucket
      : `${projectId}-github-app-source`;

    const project = encodeURIComponent(projectId);
    const bucketsUrl = 'https://storage.googleapis.com/storage/v1/b';
    const bucketUrl = `${bucketsUrl}/${encodeURIComponent(bucket)}`;
    const readBucket = () => this.tokenProvider.requestJson<GitHubSourceBucket>(projectId, bucketUrl);
    if (shared) {
      let existing: GitHubSourceBucket;
      try {
        existing = await readBucket();
      } catch (error) {
        if (error instanceof GcpApiError && error.status === 403) {
          throw new GcpApiError(`Your Google account doesn't have storage.buckets.get on the shared source bucket "${bucket}", so Soldeck cannot check its privacy settings.`, error.status, bucketUrl);
        }
        if (error instanceof GcpApiError && error.status === 404) {
          throw new GcpApiError(`The configured shared source bucket "${bucket}" is missing. Restore it or configure project-managed source storage.`, error.status, bucketUrl);
        }
        throw error;
      }
      if (!isPrivateGitHubSourceBucket(existing)) {
        throw new DeploymentConflict('The shared GitHub App source bucket requires enforced public access prevention and uniform bucket-level access.');
      }
      return bucket;
    }

    const prefix = `soldeck-github-app/${projectId}/`;
    const [target, identity] = await Promise.all([
      this.tokenProvider.requestJson<{ projectNumber?: string }>(projectId,
        `https://cloudresourcemanager.googleapis.com/v1/projects/${project}`),
      this.tokenProvider.requestJson<{ serviceAccountEmail?: string }>(projectId,
        `https://cloudbuild.googleapis.com/v1/projects/${project}/locations/global/defaultServiceAccount`),
    ]);
    const projectNumber = target.projectNumber;
    const email = identity.serviceAccountEmail?.split('/').at(-1);
    if (!projectNumber || !/^\d+$/.test(projectNumber) ||
        (email !== `${projectNumber}@cloudbuild.gserviceaccount.com` &&
          email !== `${projectNumber}-compute@developer.gserviceaccount.com`)) {
      throw new DeploymentConflict('Could not identify the default Cloud Build service account in the target Cloud Project.');
    }

    let metadata: GitHubSourceBucket;
    try {
      metadata = await readBucket();
    } catch (error) {
      if (!(error instanceof GcpApiError) || error.status !== 404) throw error;
      try {
        metadata = await this.tokenProvider.requestJson<GitHubSourceBucket>(projectId, `${bucketsUrl}?project=${project}`, {
          method: 'POST',
          body: JSON.stringify({
            name: bucket,
            location: region,
            labels: { 'soldeck-purpose': githubSourceBucketLabel },
            iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
            lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: githubSourceRetentionDays, matchesPrefix: [prefix] } }] },
            softDeletePolicy: { retentionDurationSeconds: '0' },
          }),
        });
      } catch (createError) {
        if (!(createError instanceof GcpApiError) || createError.status !== 409) throw createError;
        metadata = await readBucket();
      }
    }

    if (String(metadata.projectNumber) !== projectNumber ||
        metadata.labels?.['soldeck-purpose'] !== githubSourceBucketLabel ||
        !isPrivateGitHubSourceBucket(metadata) ||
        (metadata.softDeletePolicy?.retentionDurationSeconds ?? '0') !== '0' ||
        metadata.lifecycle?.rule?.length !== 1 ||
        !metadata.lifecycle.rule.some(({ action, condition }) => action.type === 'Delete' &&
          condition.age === githubSourceRetentionDays && Object.keys(condition).length === 2 &&
          Array.isArray(condition.matchesPrefix) && condition.matchesPrefix.includes(prefix))) {
      throw new DeploymentConflict('The configured GitHub App source bucket does not match the managed bucket ownership, privacy, or lifecycle settings.');
    }

    const role = 'roles/storage.objectViewer';
    const member = `serviceAccount:${email}`;
    const condition = {
      title: 'soldeck-github-app-build-source',
      expression: `resource.name.startsWith(${JSON.stringify(`projects/_/buckets/${bucket}/objects/${prefix}`)})`,
    };
    const iamUrl = `${bucketUrl}/iam`;
    for (let attempt = 1; ; attempt++) {
      const policy = await this.tokenProvider.requestJson<StorageIamPolicy>(projectId,
        `${iamUrl}?optionsRequestedPolicyVersion=3`);
      const bindings = policy.bindings ?? [];
      const grant = bindings.find(binding => binding.role === role &&
        binding.condition?.title === condition.title && binding.condition.expression === condition.expression);
      if (grant?.members.includes(member)) return bucket;
      if (!policy.etag) throw new Error('Cloud Storage did not provide a source bucket IAM policy etag.');
      if (grant) grant.members.push(member);
      else bindings.push({ role, members: [member], condition });

      try {
        await this.tokenProvider.requestJson<StorageIamPolicy>(projectId, iamUrl, {
          method: 'PUT',
          body: JSON.stringify({ ...policy, version: 3, bindings }),
        });
        return bucket;
      } catch (error) {
        if (!(error instanceof GcpApiError) || ![409, 412].includes(error.status) || attempt === 3) throw error;
      }
    }
  }

  async build(execution: DeploymentExecution, log: DeploymentLog, hooks?: BuildHooks): Promise<{ image: string }> {
    if (execution.source.sourceType !== 'git_cloud_build') throw new Error('Cloud Build needs a Git source.');
    const shortSha = execution.commitSha.slice(0, 12);
    const tag = `soldeck-deploy-${execution.deploymentId}`;
    const targetImage = `${execution.region}-docker.pkg.dev/${execution.projectId}/${soldeckArtifactRepository()}/${execution.resourceName}:${execution.deploymentId}`;
    const { githubRepositoryId } = execution.source;
    let staged: StagedBuildSource | undefined;
    let buildId = hooks?.buildId;
    const repositoryToken = await this.githubRepositoryToken(execution);
    if (!buildId && !hooks?.submitted && this.options.prepareImageBuild) {
      await log('Checking build APIs, image storage and build access before submitting Cloud Build.\n');
      for (const note of await this.options.prepareImageBuild(execution.projectId, execution.region) ?? []) await log(`${note}
`);
    }
    if (repositoryToken && githubRepositoryId) {
      const { githubArchiveFetch } = this.options;
      if (buildId) {
        if (!hooks?.stagedSource) throw new BuildPending('The Cloud Build submission is missing its stored source generation.');
        staged = hooks.stagedSource;
      } else if (!hooks?.submitted) {
        const githubAppSourceBucket = await this.prepareGitHubSourceBucket(execution);
        staged = await stageGitHubAppSource(execution, githubRepositoryId, repositoryToken,
          githubAppSourceBucket, this.tokenProvider, githubArchiveFetch);
      }
    }
    if (!buildId && hooks?.submitted) {
      throw new BuildPending(`Cloud Build submission is unconfirmed. Look for ${tag} in Google Cloud Build before recovering this Deployment.`);
    }
    const source: CloudBuildSource = staged
      ? { storageSource: { bucket: staged.bucket, object: staged.object, generation: staged.generation } }
      : { gitSource: { url: `https://github.com/${execution.source.repo}.git`, revision: execution.commitSha } };
    const buildBody =
      execution.source.buildStrategy === 'buildpacks'
        ? {
            source,
            steps: [
              {
                name: 'gcr.io/k8s-skaffold/pack',
                entrypoint: 'pack',
                args: ['build', targetImage, '--builder=gcr.io/buildpacks/builder:latest'],
                ...(staged ? { dir: staged.directory } : {}),
              },
            ],
            images: [targetImage],
            tags: ['soldeck', tag],
          }
        : {
            source,
            steps: [
              {
                name: 'gcr.io/cloud-builders/docker',
                args: ['build', '-t', targetImage, '.'],
                ...(staged ? { dir: staged.directory } : {}),
              },
            ],
            images: [targetImage],
            tags: ['soldeck', tag],
          };

    const buildsUrl = `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(execution.projectId)}/builds`;
    let current: CloudBuildResource;
    if (buildId) {
      current = await this.tokenProvider.requestJson<CloudBuildResource>(
        execution.projectId, `${buildsUrl}/${encodeURIComponent(buildId)}`,
      );
      const actualSource = current.source;
      const matchesSource = staged
        ? actualSource?.storageSource?.bucket === staged.bucket && actualSource.storageSource.object === staged.object &&
          actualSource.storageSource.generation === staged.generation
        : actualSource?.gitSource?.revision === execution.commitSha && actualSource.gitSource.url === source.gitSource?.url;
      const [expectedStep] = buildBody.steps;
      const actualStep = current.steps?.[0];
      if (current.steps?.length !== 1 || actualStep?.name !== expectedStep.name ||
        (actualStep.entrypoint || '') !== ('entrypoint' in expectedStep ? expectedStep.entrypoint : '') ||
        JSON.stringify(actualStep.args) !== JSON.stringify(expectedStep.args) ||
        (staged && actualStep.dir !== staged.directory) ||
        (!current.tags?.includes(tag) && (staged || !current.tags?.includes(`soldeck-deploy-${execution.deploymentId.slice(0, 8)}`))) ||
        !current.images?.includes(targetImage) || !matchesSource) {
        throw new BuildPending(`Cloud Build ${buildId} does not match the expected Git commit, build strategy, and image. Verify the build in Google Cloud.`);
      }
    } else {
      await log(
        `Triggering Cloud Build (${execution.source.buildStrategy}) for ${execution.source.repo}@${shortSha} in ${execution.projectId}...
`,
      );
      await this.tokenProvider.getAccessToken(execution.projectId);
      if (staged) await hooks?.saveIntent(staged);
      else await hooks?.saveIntent();
      const started = await this.tokenProvider.requestJson<{
        id?: string;
        metadata?: { build?: CloudBuildResource };
      }>(execution.projectId, buildsUrl, { method: 'POST', body: JSON.stringify(buildBody) }).catch(error => {
        if (hooks && error instanceof GcpApiError && [400, 401, 403, 404, 422].includes(error.status)) {
          throw new BuildRejected(error.message);
        }
        throw error;
      });
      buildId = started.metadata?.build?.id ?? started.id;
      if (!buildId) {
        throw new BuildPending(`Cloud Build did not return a build ID. Look for ${tag} in Google Cloud Build.`);
      }
      await hooks?.saveBuildId(buildId);
      await log(`Cloud Build ${buildId} queued.
`);
      current = started.metadata?.build ?? { id: buildId, status: 'QUEUED' };
    }

    let attempts = 0;

    while (
      current.status === undefined ||
      current.status === 'STATUS_UNKNOWN' ||
      current.status === 'PENDING' ||
      current.status === 'QUEUED' ||
      current.status === 'WORKING'
    ) {
      if (attempts >= this.maxPollAttempts) {
        throw new GcpApiError(`Timed out waiting for Cloud Build ${buildId}.`, 504, buildId);
      }
      attempts += 1;
      await sleep(this.pollIntervalMs);
      current = await this.tokenProvider.requestJson<CloudBuildResource>(
        execution.projectId,
        `${buildsUrl}/${encodeURIComponent(buildId)}`,
      );
    }

    if (current.status !== 'SUCCESS') {
      const detail = current.statusDetail ? `: ${current.statusDetail}` : '';
      await log(`Cloud Build ${buildId} failed (${current.status}${detail}).\n`);
      if (hooks) throw new BuildRejected(`Cloud Build ${buildId} ended with status ${current.status}${detail}.`);
      throw new GcpApiError(
        `Cloud Build ${buildId} ended with status ${current.status}${detail}.`,
        500,
        `cloudbuild/${buildId}`,
      );
    }

    const result = current.results?.images?.find(image => image.name === targetImage);
    if (!result?.digest || !/^sha256:[a-f0-9]{64}$/.test(result.digest)) {
      throw new BuildRejected('Cloud Build did not return the digest of the published image.');
    }
    const builtImage = `${targetImage.slice(0, targetImage.lastIndexOf(':'))}@${result.digest}`;
    await log(`Cloud Build ${buildId} succeeded. Image: ${builtImage}\n`);
    return { image: builtImage };
  }

  async migrate(
    execution: DeploymentExecution,
    job: { id: string; name: string },
    log: DeploymentLog,
    hooks?: { correlationId?: string; onOperationStarted?: (operationName: string) => Promise<void> },
  ): Promise<void> {
    const encodedProject = encodeURIComponent(execution.projectId);
    const encodedRegion = encodeURIComponent(execution.region);
    const encodedJob = encodeURIComponent(job.name);

    await log(`Starting pre-deploy migration Job "${job.name}" in ${execution.projectId}/${execution.region}...\n`);

    const jobUrl = `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedJob}`;
    const overridePermission = 'run.jobs.runWithOverrides';
    const supported = hooks?.correlationId
      ? await this.tokenProvider.requestJson<{ permissions?: string[] }>(execution.projectId, jobUrl + ':testIamPermissions', {
        method: 'POST', body: JSON.stringify({ permissions: [overridePermission] }), signal: AbortSignal.timeout(30_000),
      }).catch(error => {
        // A refusal means the account may not run the Job with overrides: it runs without the
        // correlation variable. A check that could not be answered (429 or 5xx after its retries)
        // stops here instead of starting the Job on a guess.
        if (error instanceof GcpApiError && isTransientAnswer(error.status)) throw error;
        return null;
      })
      : null;
    const body = hooks?.correlationId && supported?.permissions?.includes(overridePermission)
      ? { overrides: { containerOverrides: [{ env: [{ name: 'SOLDECK_MIGRATION_CORRELATION_ID', value: hooks.correlationId }] }] } }
      : {};
    const op = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      execution.projectId, jobUrl + ':run', { method: 'POST', body: JSON.stringify(body) },
    ).catch(error => {
      if (error instanceof GcpCredentialsError ||
          (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status))) {
        throw new MigrationRejected(error.message);
      }
      throw error;
    });

    if (op.name && hooks?.onOperationStarted) await hooks.onOperationStarted(op.name);
    await this.waitForMigration(execution.projectId, op, log, `Job "${job.name}"`);
  }

  async pollMigration(execution: DeploymentExecution, operationName: string, log: DeploymentLog): Promise<void> {
    await log(`Resuming pre-deploy migration operation ${operationName}...\n`);
    await this.waitForMigration(execution.projectId, { name: operationName }, log, `operation ${operationName}`);
  }

  async readMigrationOperation(execution: DeploymentExecution, operationName: string) {
    if (!/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/operations\/[a-zA-Z0-9_-]+$/.test(operationName)) {
      return 'unavailable' as const;
    }
    const current = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      execution.projectId, 'https://run.googleapis.com/v2/' + operationName,
      { signal: AbortSignal.timeout(10_000), redirect: 'error' },
    );
    const state = migrationExecutionOutcome(current);
    return state === 'failed' || state === 'succeeded' ? 'terminal' as const : state;
  }

  async verifyMigrationOperation(execution: DeploymentExecution, jobName: string, operationName: string,
    correlationId: string, submittedAt: Date) {
    const { projectId, region } = execution;
    const match = /^projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\/operations\/([a-zA-Z0-9_-]+)$/.exec(operationName);
    if (!match || match[2] !== region) return false;
    const path = `/locations/${region}/jobs/${jobName}`;
    const base = 'https://run.googleapis.com/v2/';
    const request = { signal: AbortSignal.timeout(10_000), redirect: 'error' as const };
    const job = await this.tokenProvider.requestJson<CloudRunJobResource>(projectId, base + 'projects/' + projectId + path, request);
    const canonicalProject = job.name?.endsWith(path) ? job.name.split('/')[1] : undefined;
    if (!canonicalProject || (canonicalProject !== projectId && !/^\d+$/.test(canonicalProject)) ||
        (match[1] !== projectId && match[1] !== canonicalProject)) return false;
    const operation = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      projectId, base + operationName, request,
    );
    const linkedExecution = operation.response?.name ?? operation.metadata?.name;
    if (typeof linkedExecution !== 'string') return false;
    const [, project, , location, , jobComponent, , runName] = linkedExecution.split('/');
    if (linkedExecution !== `projects/${project}/locations/${location}/jobs/${jobComponent}/executions/${runName}` ||
        (project !== projectId && project !== canonicalProject) || location !== region || jobComponent !== jobName ||
        !/^[a-z0-9-]{1,127}$/.test(runName)) return false;
    const run = await this.tokenProvider.requestJson<CloudRunExecutionResource>(projectId, base + linkedExecution, request);
    return (run.name === linkedExecution ||
      run.name === `projects/${canonicalProject}${path}/executions/${runName}`) &&
      !!run.createTime && Date.parse(run.createTime) >= submittedAt.getTime() - 5000 &&
      !!run.template?.containers?.some(container => container.env?.some(variable =>
        variable.name === 'SOLDECK_MIGRATION_CORRELATION_ID' && variable.value === correlationId));
  }

  private async waitForMigration(
    projectId: string,
    operation: LongRunningOperation<CloudRunExecutionResource>,
    log: DeploymentLog,
    label: string,
  ): Promise<void> {
    const completed = await pollCloudRunOperation(
      this.tokenProvider,
      projectId,
      operation,
      this.pollIntervalMs,
      this.maxPollAttempts,
      false,
    );
    if (completed.error) throw new MigrationRejected(completed.error.message ?? 'Cloud Run reported that the migration failed.');

    const executionName = shortResourceName(
      completed.response?.name ?? (typeof completed.metadata?.name === 'string' ? completed.metadata.name : undefined),
    );
    const outcome = migrationExecutionOutcome(completed);
    if (outcome === 'failed') {
      await log(`Pre-deploy migration ${label} failed (${executionName}).\n`);
      throw new MigrationRejected(`Pre-deploy migration ${label} failed in execution ${executionName}.`);
    }

    if (outcome !== 'succeeded') {
      throw new DeploymentConflict('Cloud Run did not verify a successful migration Job execution.');
    }

    await log(`Pre-deploy migration ${label} completed (${executionName || 'done'}).\n`);
  }

  async rollout(
    execution: DeploymentExecution,
    image: string,
    log: DeploymentLog,
    hooks: JobRolloutHooks,
  ): Promise<{ revisionName: string }> {
    if (execution.resourceType === 'service') throw new Error('Managed Service rollouts require a durable candidate checkpoint.');
    for (const line of await this.options.imageCleanup?.beforeRollout(execution, hooks.checkpoint?.image ?? image) ?? []) await log(`${line}\n`);
    try {
      return await this.rolloutJob(execution, image, log, hooks);
    } finally {
      await this.afterImageRollout(execution, hooks.checkpoint?.image ?? image, log);
    }
  }

  /** Image cleanup after a rollout, whatever its outcome: log lines only, never a failure of the deploy. */
  private async afterImageRollout(execution: DeploymentExecution, image: string, log: DeploymentLog) {
    if (!this.options.imageCleanup) return;
    try {
      for (const line of await this.options.imageCleanup.afterRollout(execution, image)) await log(`${line}\n`);
    } catch (error) {
      await log(`Image cleanup could not check the images after this deploy: ${error instanceof Error ? error.message : String(error)}
`);
    }
  }

  private async rolloutJob(
    execution: DeploymentExecution,
    image: string,
    log: DeploymentLog,
    hooks: JobRolloutHooks,
  ): Promise<{ revisionName: string }> {

    const { projectId, resourceName } = execution;
    const url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(execution.region)}/jobs/${encodeURIComponent(resourceName)}`;
    const read = () => this.tokenProvider.requestJson<CloudRunJobResource>(projectId, url);
    const complete = async () => {
      const revisionName = `${resourceName}-${execution.commitSha.slice(0, 8)}`;
      await log(`Updated Cloud Run Job "${resourceName}" (${revisionName}).\n`);
      return { revisionName };
    };

    let checkpoint = hooks.checkpoint;
    let operation: LongRunningOperation<CloudRunJobResource> | undefined;
    let pendingMessage = 'Cloud Run has not verified the requested Job image.';
    if (checkpoint?.submitted) {
      if (checkpoint.operationName) operation = { name: checkpoint.operationName };
    } else {
      const live = await read();
      const containers = live.template?.template?.containers;
      if (!live.etag || !containers?.length) {
        throw new JobRolloutPending('Cloud Run did not return the Job etag and containers needed to update its image.');
      }
      if (!checkpoint) {
        checkpoint = { image, etag: live.etag, submitted: false };
        await hooks.save(checkpoint);
      }
      const targetImage = checkpoint.image;
      await log(`Updating Cloud Run Job "${resourceName}" image to ${checkpoint.image}...\n`);
      await hooks.beforeMutation();
      checkpoint = { ...checkpoint, submitted: true };
      await hooks.save(checkpoint);
      try {
        operation = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunJobResource>>(
          // jobs.patch has no update mask: it replaces the whole Job. Send the Job as just read
          // (Cloud Run ignores its output-only fields) with only the first container's image changed.
          projectId, url, {
            method: 'PATCH',
            body: JSON.stringify({
              ...live,
              etag: checkpoint.etag,
              template: {
                ...live.template,
                template: {
                  ...live.template?.template,
                  containers: containers.map((container, index) =>
                    index === 0 ? { ...container, image: targetImage } : container),
                },
              },
            }),
          },
        );
      } catch (error) {
        if (error instanceof GcpCredentialsError ||
          (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status))) {
          throw new JobRolloutRejected(error.message);
        }
        if (error instanceof Error) pendingMessage = error.message;
      }
      if (operation?.name) {
        try {
          await hooks.save({ ...checkpoint, operationName: operation.name });
        } catch {
          throw new JobRolloutPending('Cloud Run accepted the Job update, but its operation name could not be saved.');
        }
      }
    }

    let terminalError: NonNullable<LongRunningOperation<CloudRunJobResource>['error']> | undefined;
    if (operation) {
      const terminal = await pollCloudRunOperation(this.tokenProvider, projectId, operation, this.pollIntervalMs, this.maxPollAttempts, false)
        .catch((error: unknown) => {
          if (error instanceof Error) pendingMessage = error.message;
        });
      if (terminal && !terminal.error) return complete();
      terminalError = terminal?.error;
      if (terminalError) pendingMessage = terminalError.message ?? 'Cloud Run rejected the Job update.';
    }

    const live = await read().catch(() => undefined);
    const liveImage = live?.template?.template?.containers?.[0]?.image;
    if (live && live.reconciling !== true && liveImage && live.terminalCondition?.state === 'CONDITION_SUCCEEDED' &&
        liveImage === checkpoint.image) {
      return complete();
    }
    if (terminalError && live && live.reconciling !== true && liveImage &&
        (liveImage !== checkpoint.image || live.terminalCondition?.state === 'CONDITION_FAILED')) {
      throw new JobRolloutRejected(pendingMessage);
    }
    throw new JobRolloutPending(pendingMessage);
  }

  async rolloutService(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks):
    Promise<{ revisionName: string; promoted: boolean; reason?: RolloutReason }> {
    for (const line of await this.options.imageCleanup?.beforeRollout(execution, image) ?? []) await log(`${line}\n`);
    try {
      return await this.rolloutServiceRevision(execution, image, log, hooks);
    } finally {
      await this.afterImageRollout(execution, image, log);
    }
  }

  private async rolloutServiceRevision(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks):
    Promise<{ revisionName: string; promoted: boolean; reason?: RolloutReason }> {
    const { projectId, region, resourceName, deploymentId } = execution;
    const url = cloudRunServiceUrl(projectId, region, resourceName);
    const revisionName = `${resourceName}-${createHash('sha256').update(deploymentId).digest('hex').slice(0, 13)}`;
    if (!isValidCloudRunRevisionName(revisionName)) throw new Error('The candidate revision name is invalid.');
    if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('The candidate requires an immutable image digest.');
    const read = () => this.tokenProvider.requestJson<CloudRunServiceResource>(projectId, url);
    const readCandidate = async () => {
      try {
        return await this.tokenProvider.requestJson<CloudRunRevisionResource>(projectId, `${url}/revisions/${revisionName}`);
      } catch (error) {
        if (error instanceof GcpApiError && error.status === 404) return null;
        throw error;
      }
    };
    let checkpoint = hooks.checkpoint;
    let live: CloudRunServiceResource;
    try { live = await read(); }
    catch (error) {
      if (checkpoint?.submitted) throw new ServiceRolloutPending('Cloud Run could not be read to recover the submitted rollout.');
      throw error;
    }
    const isPinned = (service: CloudRunServiceResource, traffic: ServiceTrafficTarget[]) => {
      const desired = observeCloudRunTraffic(service.traffic);
      const effective = observeCloudRunTraffic(service.trafficStatuses);
      return !service.reconciling && desired.every(entry => entry.type === 'revision' && entry.revision) &&
        desiredTrafficConfigurationsMatch(traffic, desired) &&
        effectiveTrafficMatches(traffic, effective, shortResourceName(service.latestReadyRevision));
    };
    if (!checkpoint) {
      if (live.reconciling || !live.etag) throw new Error('Cloud Run Service is still reconciling. Try again once it settles.');
      const latestReady = shortResourceName(live.latestReadyRevision);
      const effective = observeCloudRunTraffic(live.trafficStatuses);
      const configured = observeCloudRunTraffic(live.traffic);
      const observed = configured.length ? configured : effective;
      const pinned = new Map<string, ServiceTrafficTarget>();
      for (const entry of observed) {
        const revision = entry.revision ?? (entry.type === 'latest' ? latestReady : undefined);
        if (!revision || entry.type === 'unknown') throw new Error('Cloud Run did not identify the revision for an active traffic allocation.');
        const key = JSON.stringify([revision, entry.tag]);
        const existing = pinned.get(key);
        if (existing) existing.percent += entry.percent;
        else pinned.set(key, { type: 'revision', revision, percent: entry.percent, ...(entry.tag ? { tag: entry.tag } : {}) });
      }
      const baseline = parseServiceTrafficTargets([...pinned.values()]);
      if (!effectiveTrafficMatches(baseline, effective, latestReady)) {
        throw new Error('Desired traffic differs from effective traffic. Wait for Cloud Run to settle.');
      }
      checkpoint = { baseline, phase: 'pin', etag: live.etag };
      await hooks.save(checkpoint);
    }
    const baseline = checkpoint.baseline;
    const promotedTraffic: ServiceTrafficTarget[] = [
      { type: 'revision', revision: revisionName, percent: 100 },
      ...baseline.filter(target => target.tag).map(target => ({ ...target, percent: 0 })),
    ];
    const transition = async (phase: ServiceRolloutCheckpoint['phase']) => {
      if (!live.etag) throw new ServiceRolloutPending('Cloud Run did not return the etag needed to continue rollout.');
      checkpoint = { baseline, phase, etag: live.etag };
      await hooks.save(checkpoint);
    };
    const apply = async (
      step: ServiceRolloutCheckpoint,
      updateMask: string,
      body: object,
      verified: () => Promise<boolean>,
      canSubmit: () => Promise<boolean> = async () => true,
    ) => {
      let uncertain = Boolean(step.submitted);
      try {
        if (await verified()) return;
        let operation: LongRunningOperation<CloudRunServiceResource>;
        if (step.operationName) {
          operation = { name: step.operationName };
        } else {
          if (live.reconciling || live.etag !== step.etag) {
            if (!step.submitted) throw new InvalidOperationError('Cloud Run changed during staging. Refresh before trying again.');
            throw new ServiceRolloutPending('Cloud Run changed after submission. The rollout must be reconciled before it can continue.');
          }
          if (!await canSubmit()) throw new ServiceRolloutPending('Automatic promotion changed after submission. Recheck the live traffic before releasing the rollout lock.');
          await hooks.beforeMutation?.();
          await hooks.save({ ...step, submitted: true });
          uncertain = true;
          try {
            operation = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunServiceResource>>(
              projectId, `${url}?updateMask=${updateMask}`,
              { method: 'PATCH', body: JSON.stringify({ etag: step.etag, ...body }) },
            );
          } catch (error) {
            if (!step.submitted && (error instanceof GcpCredentialsError ||
                (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status)))) {
              throw new ServiceRolloutRejected(error.message);
            }
            throw error;
          }
          if (operation.name) await hooks.save({ ...step, submitted: true, operationName: operation.name });
        }
        const terminal = await pollCloudRunOperation(this.tokenProvider, projectId, operation, this.pollIntervalMs, this.maxPollAttempts, false);
        if (terminal.error) throw new ServiceRolloutRejected(terminal.error.message ?? 'Cloud Run rejected the rollout step.');
        live = await read();
        if (!await verified()) throw new ServiceRolloutPending('Cloud Run has not verified the requested rollout state.');
      } catch (error) {
        if (error instanceof InvalidOperationError || error instanceof ServiceRolloutRejected || error instanceof ServiceRolloutPending) throw error;
        if (!uncertain || (typeof error === 'object' && error && 'severity' in error && 'code' in error)) throw error;
        throw new ServiceRolloutPending(error instanceof Error ? error.message : 'Cloud Run rollout state could not be verified.');
      }
    };
    const trafficBody = (traffic: ServiceTrafficTarget[]) =>
      traffic.map(target => ({ ...target, type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' }));

    if (checkpoint.phase === 'pin') {
      await apply(checkpoint, 'traffic', { traffic: trafficBody(baseline) }, async () => isPinned(live, baseline));
      await log('Pinned serving traffic to its current revisions.\n');
      await transition('stage');
    }
    if (checkpoint.phase === 'stage') {
      if (!checkpoint.submitted && !isPinned(live, baseline)) {
        throw new InvalidOperationError('Service traffic changed before the candidate revision was staged.');
      }
      const containers = live.template?.containers ?? [];
      if (!containers.length) throw new ServiceRolloutPending('Cloud Run did not return the Service containers.');
      await apply(checkpoint, 'template.revision,template.containers', {
        template: { revision: revisionName, containers: containers.map((container, index) => index === 0 ? { ...container, image } : container) },
      }, async () => {
        if (!isPinned(live, baseline)) return false;
        const revision = await readCandidate();
        return Boolean(revision && readyCloudRunRevision(revision) && revision.containers?.[0]?.image === image);
      });
      await log(`Candidate revision "${revisionName}" is ready with 0% traffic.
`);
      if (!await hooks.allowPromotion()) return { revisionName, promoted: false };
      await transition('promote');
    }
    if (!checkpoint.submitted && !await hooks.allowPromotion()) return { revisionName, promoted: false };
    if (!checkpoint.submitted && !isPinned(live, baseline)) {
      return { revisionName, promoted: false, reason: 'traffic_changed' satisfies RolloutReason };
    }
    if (promotedTraffic.length > 10) {
      return { revisionName, promoted: false, reason: 'tag_limit' satisfies RolloutReason };
    }
    await apply(checkpoint, 'traffic', { traffic: trafficBody(promotedTraffic) }, async () => isPinned(live, promotedTraffic), hooks.allowPromotion);
    await log(`Promoted revision "${revisionName}" to 100% traffic.
`);
    return { revisionName, promoted: true };
  }

}

export type { CloudSqlBackupSummary } from '../../../packages/core/src/operations';

const DEFINITIVE_REJECTION_STATUSES = new Set([400, 401, 403, 404, 409, 412, 422]);
const TARGET_NETWORK_NOT_READY_MESSAGE =
  'Target environment networking is not ready. Provision a Managed Database or configure the target VPC and Private Services Access connection before cloning.';

class CloneLabelCleanupNotNeeded extends Error {}
class CloneLabelCleanupWarning extends Error {}

/**
 * The storage growth limit to give a clone: the one asked for, or the default for its disk size, never
 * below that size (0 stays no limit). Cloud SQL copies the source's setting, "no limit" too. Undefined
 * when the clone already has it or its disk does not grow by itself.
 */
function cloneGrowthLimit(clone: CloudSqlInstanceResource, requested: number | undefined): number | undefined {
  if (clone.settings?.storageAutoResize !== true) return undefined;
  const size = Number(clone.settings.dataDiskSizeGb);
  const knownSize = Number.isFinite(size) && size > 0 ? size : 0;
  const wanted = requested ?? defaultDiskGrowthLimitGb(knownSize || 10);
  const limit = wanted === 0 ? 0 : Math.max(wanted, knownSize);
  return Number(clone.settings.storageAutoResizeLimit ?? 0) === limit ? undefined : limit;
}

function describeGrowthLimit(limit: number) {
  return limit === 0 ? 'no limit' : `${limit} GB`;
}

function environmentNetworkName(organizationId: string, environmentId: string): string {
  const hash = createHash('sha256')
    .update(`${organizationId}/${environmentId}`)
    .digest('hex')
    .slice(0, 20);
  return `soldeck-${hash}`;
}

function parseGlobalNetworkRef(raw: string | undefined): { project: string; name: string } | null {
  if (!raw) return null;
  const match = raw.trim().match(/(?:^|\/)projects\/([^/]+)\/global\/networks\/([^/?#]+)$/);
  return match ? { project: match[1], name: match[2] } : null;
}

function cloudRunServiceUrl(projectId: string, region: string, nativeName: string): string {
  return `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/services/${encodeURIComponent(nativeName)}`;
}

function readyCloudRunRevision(revision: CloudRunRevisionResource): boolean {
  return revision.conditions?.some(condition => condition.type === 'Ready' && condition.state === 'CONDITION_SUCCEEDED') ?? false;
}

export class GcpDay2OperationsAdapter implements Day2OperationsPort, SecretValuePort {
  private readonly tokenProvider: GcpUserTokenProvider;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;

  constructor(options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 450;
  }

  async readServiceTrafficState(projectId: string, region: string, nativeName: string): Promise<LiveServiceTrafficSnapshot> {
    const url = cloudRunServiceUrl(projectId, region, nativeName);
    const [service, revisions] = await Promise.all([
      this.tokenProvider.requestJson<CloudRunServiceResource>(projectId, url),
      this.tokenProvider.requestJson<{ revisions?: CloudRunRevisionResource[] }>(projectId, `${url}/revisions?pageSize=100`),
    ]);
    return {
      etag: service.etag,
      reconciling: service.reconciling === true,
      latestReadyRevision: shortResourceName(service.latestReadyRevision) || undefined,
      readyRevisions: (revisions.revisions ?? []).filter(readyCloudRunRevision).map(revision => shortResourceName(revision.name)),
      desiredTraffic: observeCloudRunTraffic(service.traffic),
      effectiveTraffic: observeCloudRunTraffic(service.trafficStatuses),
    };
  }

  async pollCloudRunOperation(handle: CloudRunOperationHandle) {
    try {
      const op = await this.tokenProvider.requestJson<LongRunningOperation<Record<string, unknown>>>(
        handle.projectId, `https://run.googleapis.com/v2/${handle.operationName}`,
      );
      return { done: op.done === true, error: op.error ? op.error.message ?? 'Cloud Run operation failed.' : undefined, response: op.response };
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) {
        throw new CloudRunOperationNotFoundError('Cloud Run did not find the recorded operation.');
      }
      throw error;
    }
  }

  async updateServiceTraffic(input: ServiceTrafficExecutionInput, context: DurableServiceTrafficExecutionContext): Promise<ServiceTrafficExecutionResult> {
    const { projectId, region, nativeName } = input;
    const url = cloudRunServiceUrl(projectId, region, nativeName);
    const read = () => this.readServiceTrafficState(projectId, region, nativeName);
    const { previousTraffic, snapshot } = await context.runCloudRunTrafficStep('service-traffic', {
      prepare: async () => {
        const live = await read();
        const missing = [...new Set(input.desiredTraffic.map(target => target.revision))]
          .filter(revision => !live.readyRevisions.includes(revision));
        await Promise.all(missing.map(async revision => {
          try {
            const resource = await this.tokenProvider.requestJson<CloudRunRevisionResource>(
              projectId, `${url}/revisions/${encodeURIComponent(revision)}`,
            );
            if (readyCloudRunRevision(resource)) live.readyRevisions.push(revision);
          } catch (error) {
            if (!(error instanceof GcpApiError && error.status === 404)) throw error;
          }
        }));
        if (!live.etag) throw new InvalidOperationError('Cloud Run did not return a Service etag.');
        return prepareServiceTraffic(input, live);
      },
      submit: async ({ finalTraffic, etag }) => {
        try {
          const op = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunServiceResource>>(
            projectId, `${url}?updateMask=traffic`, {
              method: 'PATCH',
              body: JSON.stringify({
                etag,
                traffic: finalTraffic.map(target => ({ ...target, type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' })),
              }),
            },
          );
          if (!op.name) throw new OperationSubmissionUnknownError('Cloud Run did not return an operation handle.');
          return { projectId, operationName: op.name };
        } catch (error) {
          if (error instanceof GcpApiError && [409, 412].includes(error.status)) {
            throw new InvalidOperationError('Cloud Run rejected the traffic update because the Service changed or is busy. Refresh before retrying.');
          }
          if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status))) {
            throw new InvalidOperationError(error.message);
          }
          throw error;
        }
      },
      verifySettled: async ({ finalTraffic }) => {
        const live = await read();
        if (live.reconciling) throw new OperationDeferredError('Cloud Run Service is still reconciling.', { state: 'postprocessing' });
        if (!settledServiceTrafficMatches(finalTraffic, live)) {
          throw new InvalidOperationError('Cloud Run traffic did not settle at the requested allocations.');
        }
        return live;
      },
    });
    return { previousTraffic, effectiveTraffic: snapshot.effectiveTraffic, desiredTraffic: snapshot.desiredTraffic,
      etag: snapshot.etag, logs: [`Verified traffic on Cloud Run Service "${nativeName}".`] };
  }

  private async submitCloudSqlMutation(
    projectId: string,
    url: string,
    init: RequestInit,
    action: string,
  ): Promise<CloudSqlOperationHandle> {
    let op: CloudSqlOperation;
    try {
      op = await this.tokenProvider.requestJson<CloudSqlOperation>(projectId, url, init);
    } catch (error) {
      if (error instanceof GcpCredentialsError) {
        throw new CloudSqlSubmissionRejectedError(`Cloud SQL ${action} did not start. ${error.message}`, 'SIGN_IN_REQUIRED');
      }
      if (error instanceof GcpApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status)) {
        if (error.status === 409) {
          throw new CloudSqlSubmissionRejectedError(
            `Cloud SQL ${action} could not start because another operation is already running on this instance. Wait for it to finish and try again.`,
            '409',
          );
        }
        if (error.status === 403 || error.status === 401) {
          throw new CloudSqlSubmissionRejectedError(
            `Google Cloud refused the Cloud SQL ${action}. ${error.message}`,
            String(error.status),
          );
        }
        throw new CloudSqlSubmissionRejectedError(
          `Cloud SQL ${action} was rejected (HTTP ${error.status}). Check the instance configuration and try again.`,
          String(error.status),
        );
      }
      throw new OperationSubmissionUnknownError(
        `Cloud SQL ${action} submission outcome could not be confirmed due to a transient or transport error. Inspect Cloud SQL operation history before retrying.`,
      );
    }

    if (typeof op?.name !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(op.name)) {
      throw new OperationSubmissionUnknownError(
        `Cloud SQL ${action} returned an accepted response without a valid operation handle. Inspect Cloud SQL operation history before retrying.`,
      );
    }

    return { projectId, operationName: op.name };
  }

  async getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot> {
    const encodedProject = encodeURIComponent(handle.projectId);
    const encodedName = encodeURIComponent(handle.operationName);
    const op = await this.tokenProvider.requestJson<CloudSqlOperation>(
      handle.projectId,
      `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/operations/${encodedName}`,
    );

    if (op.status === 'PENDING' || op.status === 'RUNNING') {
      return { status: op.status, handle };
    }
    if (op.status === 'DONE') {
      const errors = (op.error?.errors ?? []).map(err => ({
        code: typeof err.code === 'string' && err.code.trim() ? err.code.trim() : 'CLOUD_SQL_ERROR',
        message: typeof err.message === 'string' && err.message.trim() ? err.message.trim() : 'Cloud SQL operation failed.',
      }));
      return {
        status: 'DONE',
        handle,
        ...(op.endTime ? { endTime: op.endTime } : {}),
        errors,
      };
    }

    throw new OperationDeferredError(
      'Cloud SQL returned an unrecognized operation status; will retry reconciliation.',
      { state: 'polling', providerOperation: handle },
    );
  }

  private async matchesProjectNetwork(
    rawRef: string | undefined,
    expectedProjectId: string,
    expectedNetworkName: string,
    resolveProjectNumber: () => Promise<string | null>,
  ): Promise<boolean> {
    const parsed = parseGlobalNetworkRef(rawRef);
    if (!parsed || parsed.name !== expectedNetworkName) return false;
    if (parsed.project === expectedProjectId) return true;
    if (!/^\d+$/.test(parsed.project)) return false;
    const projectNumber = await resolveProjectNumber();
    return projectNumber !== null && parsed.project === projectNumber;
  }

  private createProjectNumberResolver(projectId: string, selfLink?: string): () => Promise<string | null> {
    let cachedProjectNumber: string | null | undefined;
    const encodedProject = encodeURIComponent(projectId);
    return async (): Promise<string | null> => {
      if (cachedProjectNumber !== undefined) return cachedProjectNumber;
      const fromSelfLink = parseGlobalNetworkRef(selfLink);
      if (fromSelfLink && /^\d+$/.test(fromSelfLink.project)) {
        cachedProjectNumber = fromSelfLink.project;
        return cachedProjectNumber;
      }
      try {
        const project = await this.tokenProvider.requestJson<{ projectNumber?: string }>(
          projectId,
          `https://cloudresourcemanager.googleapis.com/v1/projects/${encodedProject}`,
        );
        cachedProjectNumber = project.projectNumber ? String(project.projectNumber) : null;
      } catch (error) {
        if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) {
          throw new InvalidOperationError(
            `Unable to verify target environment VPC networking in project "${projectId}": Google Cloud refused it for your Google account. ${error.message}`,
          );
        }
        cachedProjectNumber = null;
      }
      return cachedProjectNumber;
    };
  }

  private async verifyTargetNetworkReady(projectId: string, networkName: string): Promise<void> {
    const encodedProject = encodeURIComponent(projectId);
    const encodedNetwork = encodeURIComponent(networkName);

    let network: ComputeNetworkResource;
    try {
      network = await this.tokenProvider.requestJson<ComputeNetworkResource>(
        projectId,
        `https://compute.googleapis.com/compute/v1/projects/${encodedProject}/global/networks/${encodedNetwork}`,
      );
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) {
        throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
      }
      if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) {
        throw new InvalidOperationError(
          `Unable to verify target environment VPC networking in project "${projectId}": Google Cloud refused it for your Google account. ${error.message}`,
        );
      }
      throw new InvalidOperationError(
        `Could not verify target environment VPC networking in project "${projectId}". Check Compute Engine API access and try again.`,
      );
    }

    const expectedNetworkRef = `projects/${projectId}/global/networks/${networkName}`;
    let connectionsResponse: { connections?: ServiceNetworkingConnectionResource[] };
    try {
      connectionsResponse = await this.tokenProvider.requestJson<{
        connections?: ServiceNetworkingConnectionResource[];
      }>(
        projectId,
        `https://servicenetworking.googleapis.com/v1/services/servicenetworking.googleapis.com/connections?network=${encodeURIComponent(expectedNetworkRef)}`,
      );
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) {
        throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
      }
      if (error instanceof GcpCredentialsError || (error instanceof GcpApiError && (error.status === 401 || error.status === 403))) {
        throw new InvalidOperationError(
          `Unable to verify target environment Private Services Access in project "${projectId}": Google Cloud refused it for your Google account. ${error.message}`,
        );
      }
      throw new InvalidOperationError(
        `Could not verify target environment Private Services Access in project "${projectId}". Check Service Networking API access and try again.`,
      );
    }

    const resolveProjectNumber = this.createProjectNumberResolver(projectId, network.selfLink);

    const peerings = network.peerings ?? [];
    for (const connection of connectionsResponse.connections ?? []) {
      const hasRanges = Array.isArray(connection.reservedPeeringRanges) && connection.reservedPeeringRanges.length > 0;
      if (!hasRanges || !connection.peering) continue;
      const networkMatches = await this.matchesProjectNetwork(
        connection.network,
        projectId,
        networkName,
        resolveProjectNumber,
      );
      if (!networkMatches) continue;
      const matchingPeering = peerings.find(p => p.name === connection.peering);
      if (matchingPeering?.state === 'ACTIVE') {
        return;
      }
    }

    throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
  }

  async inspectExternalReplica(projectId: string, instanceName: string): Promise<string> {
    const url = 'https://sqladmin.googleapis.com/v1/projects/' + encodeURIComponent(projectId) +
      '/instances/' + encodeURIComponent(instanceName);
    const replica = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(projectId, url);
    if (isSoldeckManaged(replica.settings?.userLabels) ||
        replica.instanceType !== 'READ_REPLICA_INSTANCE' || !replica.masterInstanceName) {
      throw new InvalidOperationError('Select an external Cloud SQL read replica with a primary instance.');
    }
    return replica.masterInstanceName;
  }

  async executeDatabaseOperation(
    input: DatabaseOperationExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseOperationExecutionResult> {
    const projectId = input.projectId;
    const instance = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(input.nativeName)}`;
    const action = input.operationType.slice(3);
    let url = `${instance}/${action}`;
    let method = 'POST';
    let body: object | undefined;

    try {
      await context.runCloudSqlStep('primary', {
        prepare: async () => {
          switch (input.operationType) {
            case 'db_start':
            case 'db_stop':
              url = instance;
              method = 'PATCH';
              body = { settings: { activationPolicy: input.operationType === 'db_start' ? 'ALWAYS' : 'NEVER' } };
              break;
            case 'db_promote_replica':
              if (input.ownership !== 'external' ||
                  await this.inspectExternalReplica(projectId, input.nativeName) !== input.masterInstanceName) {
                throw new InvalidOperationError('The read replica primary changed before promotion.');
              }
              url = instance + '/promoteReplica';
              break;
            case 'db_restart':
              break;
            case 'db_failover': {
              const { state, settings } = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(projectId, instance);
              if (settings?.activationPolicy === 'NEVER') {
                throw new InvalidOperationError('Start the Cloud SQL instance before requesting failover.');
              }
              if (state !== 'RUNNABLE') {
                throw new InvalidOperationError('Failover requires a Cloud SQL instance in the RUNNABLE state.');
              }
              if (settings?.availabilityType !== 'REGIONAL') {
                throw new InvalidOperationError('Failover requires a regional high-availability Cloud SQL instance.');
              }
              if (!settings.settingsVersion || !/^\d+$/.test(settings.settingsVersion)) {
                throw new InvalidOperationError('Cloud SQL did not provide a settings version for failover.');
              }
              body = { failoverContext: { settingsVersion: settings.settingsVersion } };
              break;
            }
            case 'db_export':
            case 'db_import': {
              const { gsUri, fileType, databaseName, ...csvOptions } = parseDatabaseTransferParameters(input);
              const { serviceAccountEmailAddress } = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(projectId, instance);
              if (!serviceAccountEmailAddress) {
                throw new InvalidOperationError('Cloud SQL did not provide an instance service account for the storage transfer.');
              }
              const bucket = gsUri.slice('gs://'.length).split('/')[0];
              const exporting = input.operationType === 'db_export';
              const role = exporting ? 'roles/storage.objectCreator' : 'roles/storage.objectViewer';
              try {
                await context.ensureTemporaryBucketGrant({ projectId, bucket, member: `serviceAccount:${serviceAccountEmailAddress}`, role });
              } catch (error) {
                if (error instanceof InvalidOperationError) throw error;
                const bucketPurpose = exporting ? 'destination' : 'source';
                throw new InvalidOperationError(
                  `Could not grant ${role} to the Cloud SQL instance service account on the ${bucketPurpose} bucket "${bucket}". Your Google account needs storage.buckets.setIamPolicy on that bucket.`,
                );
              }
              const tableName = 'tableName' in csvOptions ? csvOptions.tableName : undefined;
              const selectTable = tableName?.split('.').map(identifier => `"${identifier}"`).join('.');
              body = exporting
                ? {
                    exportContext: {
                      uri: gsUri, fileType, databases: [databaseName],
                      ...(selectTable && { csvExportOptions: { selectQuery: `SELECT * FROM ${selectTable}` } }),
                    },
                  }
                : {
                    importContext: {
                      uri: gsUri, fileType, database: databaseName,
                      ...(tableName && { csvImportOptions: { table: tableName } }),
                    },
                  };
              break;
            }
          }
        },
        submit: () => this.submitCloudSqlMutation(
          projectId,
          url,
          { method, ...(body && { body: JSON.stringify(body) }) },
          action,
        ),
      });
    } catch (error) {
      if (
        error instanceof OperationDeferredError ||
        error instanceof OperationSubmissionUnknownError ||
        error instanceof CloudSqlSubmissionRejectedError ||
        error instanceof InvalidOperationError
      ) {
        throw error;
      }
      if (error instanceof CloudSqlTerminalOperationError) {
        throw new CloudSqlTerminalOperationError(
          `Cloud SQL ${action} failed. Check Cloud SQL operation history and this project's permissions.`,
          [],
          error.handle,
        );
      }
      if (error instanceof GcpApiError && error.status === 403) {
        throw new InvalidOperationError(
          `Google Cloud refused the Cloud SQL ${action} for your Google account. ${error.message}`,
        );
      }
      throw new InvalidOperationError(`Cloud SQL ${action} failed. Check Cloud SQL operation history and this project's permissions.`);
    }
    return { logs: [`Completed ${action} for Cloud SQL instance "${input.nativeName}".`] };
  }

  private bucketIamUrl(bucket: string) {
    return `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/iam`;
  }

  private readBucketPolicy(grant: TemporaryBucketGrant) {
    return this.tokenProvider.requestJson<StorageIamPolicy>(grant.projectId,
      `${this.bucketIamUrl(grant.bucket)}?optionsRequestedPolicyVersion=3`);
  }

  async inspectBucketTransferGrant(grant: TemporaryBucketGrant) {
    const { projectId, bucket, role, member } = grant;
    const [metadata, project] = await Promise.all([
      this.tokenProvider.requestJson<{
        projectNumber?: string;
        iamConfiguration?: { uniformBucketLevelAccess?: { enabled?: boolean } };
      }>(projectId,
        `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}?fields=projectNumber,iamConfiguration`),
      this.tokenProvider.requestJson<{ projectNumber?: string }>(projectId,
        `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`),
    ]);
    if (!project.projectNumber || !metadata.projectNumber ||
        String(metadata.projectNumber) !== String(project.projectNumber)) {
      throw new InvalidOperationError('Choose a Cloud Storage bucket in the database Cloud Project.');
    }
    const uniformBucketLevelAccess = metadata.iamConfiguration?.uniformBucketLevelAccess?.enabled === true;
    if (!uniformBucketLevelAccess) return { uniformBucketLevelAccess, hasUnconditionalGrant: false };
    const policy = await this.readBucketPolicy(grant);
    return {
      uniformBucketLevelAccess,
      hasUnconditionalGrant: policy.bindings?.some(binding =>
        binding.role === role && !binding.condition && binding.members.includes(member)) ?? false,
    };
  }

  ensureOwnedBucketTransferGrant(grant: TemporaryBucketGrant, title: string, expression: string) {
    return this.updateOwnedBucketTransferGrant(grant, title, expression, true);
  }

  removeOwnedBucketTransferGrant(grant: TemporaryBucketGrant, title: string, expression: string) {
    return this.updateOwnedBucketTransferGrant(grant, title, expression, false);
  }

  private async updateOwnedBucketTransferGrant(grant: TemporaryBucketGrant, title: string, expression: string, add: boolean) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let policy: StorageIamPolicy;
      try {
        policy = await this.readBucketPolicy(grant);
      } catch (error) {
        if (!add && error instanceof GcpApiError && error.status === 404) return;
        throw error;
      }
      const bindings = policy.bindings ?? [];
      const owned = bindings.find(binding => binding.role === grant.role &&
        binding.condition?.title === title && binding.condition.expression === expression &&
        binding.members.includes(grant.member));
      if (Boolean(owned) === add) return;
      if (!policy.etag) throw new InvalidOperationError('Cloud Storage did not provide an IAM policy etag for the bucket.');
      if (add) {
        bindings.push({ role: grant.role, members: [grant.member], condition: { title, expression } });
      } else if (owned) {
        owned.members = owned.members.filter(member => member !== grant.member);
        if (!owned.members.length) bindings.splice(bindings.indexOf(owned), 1);
      }
      try {
        await this.tokenProvider.requestJson<StorageIamPolicy>(grant.projectId, this.bucketIamUrl(grant.bucket), {
          method: 'PUT',
          body: JSON.stringify({ ...policy, version: 3, bindings }),
        });
        return;
      } catch (error) {
        if (!(error instanceof GcpApiError)) throw error;
        if (!add && error.status === 404) return;
        if (![409, 412].includes(error.status) || attempt === 2) throw error;
      }
    }
  }

  async runJob(input: RunJobExecutionInput): Promise<RunJobExecutionResult> {
    const encodedProject = encodeURIComponent(input.projectId);
    const encodedRegion = encodeURIComponent(input.region);
    const encodedName = encodeURIComponent(input.nativeName);

    const body =
      input.args.length > 0
        ? { overrides: { containerOverrides: [{ args: input.args }] } }
        : {};

    const op = await this.tokenProvider.requestJson<LongRunningOperation<CloudRunExecutionResource>>(
      input.projectId,
      `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}:run`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );

    const completed = await pollCloudRunOperation(
      this.tokenProvider,
      input.projectId,
      op,
      this.pollIntervalMs,
      this.maxPollAttempts,
    );

    const executionName = shortResourceName(
      completed.response?.name ??
        (typeof completed.metadata?.name === 'string' ? completed.metadata.name : undefined),
    );
    const failed = (completed.response?.failedCount ?? 0) > 0;
    const exitCode = failed ? 1 : 0;

    let fetchedLogs: string[] = [];
    if (executionName) {
      const entries = await fetchCloudLogPage(
        this.tokenProvider,
        input.projectId,
        `resource.type="cloud_run_job" AND resource.labels.job_name="${input.nativeName}" AND labels."run.googleapis.com/execution_name"="${executionName}"`,
        50,
      ).then(page => page.entries).catch(() => []);
      fetchedLogs = entries.map(entry => `[${entry.severity}] ${entry.message}`);
    }

    return {
      exitCode,
      ...(executionName ? { executionName } : {}),
      logs: [
        `Executed ${input.ownership} Cloud Run Job "${input.nativeName}" (${executionName || 'completed'}) with exit code ${exitCode}.`,
        ...fetchedLogs,
      ],
    };
  }

  async listDatabaseBackups(projectId: string, instanceName: string): Promise<CloudSqlBackupSummary[]> {
    const url = new URL(`https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/backupRuns`);
    const seen = new Set<string>();
    const backups: CloudSqlBackupSummary[] = [];
    while (true) {
      const response = await this.tokenProvider.requestJson<{
        items?: CloudSqlBackupRunResource[];
        nextPageToken?: string;
      }>(projectId, url.toString());
      for (const item of response.items ?? []) {
        const id = typeof item.id === 'string' || Number.isSafeInteger(item.id) ? String(item.id) : '';
        backups.push({
          id,
          status: item.status ?? 'UNKNOWN',
          type: item.type?.trim() || 'UNKNOWN',
          ...(item.description ? { description: item.description } : {}),
          ...(item.startTime ? { startTime: item.startTime } : {}),
          ...(item.endTime ? { endTime: item.endTime } : {}),
        });
      }
      if (!response.nextPageToken) return backups;
      if (seen.has(response.nextPageToken)) {
        throw new InvalidOperationError(`Cloud SQL backup pagination cycle for ${projectId}/${instanceName}.`);
      }
      seen.add(response.nextPageToken);
      url.searchParams.set('pageToken', response.nextPageToken);
    }
  }

  async createDatabaseBackup(
    input: DatabaseBackupExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupExecutionResult> {
    const encodedProject = encodeURIComponent(input.projectId);
    const encodedInstance = encodeURIComponent(input.nativeName);
    const marker = `Soldeck on-demand backup (${input.operationId})`;

    await context.runCloudSqlStep('primary', {
      submit: () => this.submitCloudSqlMutation(
        input.projectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedInstance}/backupRuns`,
        { method: 'POST', body: JSON.stringify({ description: marker }) },
        'backup',
      ),
    });

    let backups: CloudSqlBackupSummary[];
    try {
      backups = await this.listDatabaseBackups(input.projectId, input.nativeName);
    } catch (error) {
      if (error instanceof InvalidOperationError) {
        throw new InvalidOperationError(
          `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. ${error.message} Inspect Cloud SQL backup history before retrying.`,
        );
      }
      throw new OperationDeferredError(
        `Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName} completed, but backup history could not be read yet; will retry verification.`,
        { state: 'postprocessing' },
      );
    }

    const matches = backups.filter(backup => backup.description === marker);
    if (matches.length > 1) {
      throw new OperationSubmissionUnknownError(
        `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. Multiple backup runs matched the marker. Inspect Cloud SQL backup history before retrying.`,
      );
    }
    const match = matches[0];
    if (!match) {
      throw new OperationDeferredError(
        `Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName} completed, waiting for the verified backup run to become visible.`,
        { state: 'postprocessing' },
      );
    }
    if (!/^[1-9][0-9]*$/.test(match.id)) {
      throw new InvalidOperationError(
        `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. The matching backup run ID is invalid. Inspect Cloud SQL backup history before retrying.`,
      );
    }
    if (match.status === 'PENDING' || match.status === 'RUNNING' || match.status === 'ENQUEUED') {
      throw new OperationDeferredError(
        `Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName} is still finalizing (${match.status}); will retry verification.`,
        { state: 'postprocessing' },
      );
    }
    if (match.status !== 'SUCCESSFUL') {
      throw new InvalidOperationError(
        `Could not verify Cloud SQL backup "${marker}" on ${input.projectId}/${input.nativeName}. The matching backup run has status ${match.status}. Inspect Cloud SQL backup history before retrying.`,
      );
    }

    return {
      externalBackupId: match.id,
      sizeBytes: 0,
      logs: [
        `Requested Cloud SQL backup for ${input.ownership} Database "${input.nativeName}" in ${input.projectId}/${input.region}.`,
        `Backup "${match.id}" completed.`,
      ],
    };
  }

  /**
   * Deletes one on-demand backup run: GET backupRuns/{id} immediately before DELETE (refusing anything
   * not ON_DEMAND), then DELETE and wait for the Cloud SQL operation. A backup run that is already gone
   * (404 on the read or on the DELETE) finishes as success with `alreadyDeleted`.
   */
  async deleteDatabaseBackup(
    input: DatabaseBackupDeleteExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseBackupDeleteExecutionResult> {
    if (!/^[1-9][0-9]*$/.test(input.externalBackupId)) {
      throw new InvalidOperationError('Select a valid Cloud SQL backup ID.');
    }
    const backupRunUrl = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/instances/${encodeURIComponent(input.nativeName)}/backupRuns/${encodeURIComponent(input.externalBackupId)}`;
    try {
      await context.runCloudSqlStep('primary', {
        prepare: async () => {
          let run: CloudSqlBackupRunResource & { instance?: string };
          try {
            run = await this.tokenProvider.requestJson<CloudSqlBackupRunResource & { instance?: string }>(input.projectId, backupRunUrl);
          } catch (error) {
            if (error instanceof GcpApiError && error.status === 404) throw new DatabaseBackupNotFoundError(input.externalBackupId);
            throw error;
          }
          if (String(run.id ?? '') !== input.externalBackupId ||
              (run.instance !== undefined && run.instance !== input.nativeName)) {
            throw new InvalidOperationError(
              `Cloud SQL returned a different backup run for ${input.externalBackupId} on ${input.projectId}/${input.nativeName}. Refresh the backup list.`,
            );
          }
          assertDeletableBackupType(input.externalBackupId, run.type);
        },
        submit: async () => {
          try {
            return await this.submitCloudSqlMutation(input.projectId, backupRunUrl, { method: 'DELETE' }, 'backup delete');
          } catch (error) {
            if (error instanceof CloudSqlSubmissionRejectedError && error.code === '404') {
              throw new DatabaseBackupNotFoundError(input.externalBackupId);
            }
            throw error;
          }
        },
      });
    } catch (error) {
      if (error instanceof DatabaseBackupNotFoundError) {
        return { alreadyDeleted: true, logs: [backupAlreadyDeletedLog(input)] };
      }
      throw error;
    }
    return {
      alreadyDeleted: false,
      logs: [
        `Deleted on-demand Cloud SQL backup ${input.externalBackupId} of ${input.ownership} Database "${input.nativeName}" in ${input.projectId}.`,
      ],
    };
  }

  async restoreDatabaseBackup(
    input: DatabaseRestoreExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseRestoreExecutionResult> {
    const encodedProject = encodeURIComponent(input.projectId);
    const encodedInstance = encodeURIComponent(input.targetNativeName);

    const completed = await context.runCloudSqlStep('primary', {
      prepare: async () => {
        const backups = await this.listDatabaseBackups(input.sourceProjectId, input.sourceNativeName);
        const matches = backups.filter(backup => backup.id === input.externalBackupId);
        if (!/^[1-9][0-9]*$/.test(input.externalBackupId) || matches.length !== 1 || matches[0].status !== 'SUCCESSFUL') {
          throw new InvalidOperationError(
            `Cloud SQL backup ${input.externalBackupId} is unavailable or unsuccessful on ${input.sourceProjectId}/${input.sourceNativeName}. Refresh the source backup list before retrying.`,
          );
        }
      },
      submit: () => this.submitCloudSqlMutation(
        input.projectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedInstance}/restoreBackup`,
        {
          method: 'POST',
          body: JSON.stringify({
            restoreBackupContext: {
              backupRunId: input.externalBackupId,
              project: input.sourceProjectId,
              instanceId: input.sourceNativeName,
            },
          }),
        },
        'restore',
      ),
    });

    return {
      restoredAt: completed.endTime ?? new Date().toISOString(),
      logs: [
        `Restoring Database "${input.targetNativeName}" in Environment "${input.targetEnvironmentName}" from backup "${input.externalBackupId}".`,
        `Database "${input.targetNativeName}" restore completed successfully.`,
      ],
    };
  }

  async cloneDatabase(
    input: DatabaseCloneExecutionInput,
    context: DurableDatabaseExecutionContext,
  ): Promise<DatabaseCloneExecutionResult> {
    const encodedSourceProject = encodeURIComponent(input.sourceProjectId);
    const encodedSourceInstance = encodeURIComponent(input.sourceNativeName);

    const destinationInstanceName = parseDatabaseInstanceName(input.targetNativeName);
    if (input.targetProjectId === input.sourceProjectId && destinationInstanceName === input.sourceNativeName) {
      throw new InvalidOperationError('Cannot clone a Database onto itself.');
    }
    if (input.targetRegion !== input.sourceRegion) {
      throw new InvalidOperationError(
        `Cross-region Cloud SQL cloning (${input.sourceRegion} → ${input.targetRegion}) is not supported by this workflow. Choose a target Environment in ${input.sourceRegion}.`,
      );
    }

    const expectedNetworkName = environmentNetworkName(input.organizationId, input.targetEnvironmentId);
    const expectedNetworkRef = `projects/${input.targetProjectId}/global/networks/${expectedNetworkName}`;
    const sameProjectSameEnvManaged =
      input.sourceOwnership === 'managed' &&
      input.sourceProjectId === input.targetProjectId &&
      input.sourceEnvironmentId !== null &&
      input.sourceEnvironmentId === input.targetEnvironmentId;

    const sourceUrl = 'https://sqladmin.googleapis.com/v1/projects/' + encodedSourceProject +
      '/instances/' + encodedSourceInstance;
    let cloneContext: Record<string, string> = { destinationInstanceName };

    const completed = await context.runCloudSqlStep('primary', {
      prepare: async () => {
        await this.verifyTargetNetworkReady(input.targetProjectId, expectedNetworkName);

        const sourceInstance = sameProjectSameEnvManaged || input.pointInTime
          ? await this.tokenProvider.requestJson<CloudSqlInstanceResource>(input.sourceProjectId, sourceUrl)
          : undefined;
        if (input.pointInTime) {
          const window = await readCloudSqlRecoveryWindow(
            this.tokenProvider, input.sourceProjectId, sourceUrl, sourceInstance?.settings?.backupConfiguration,
          );
          assertDatabaseRecoveryWindow(input.pointInTime, window);
        }

        let destinationContext: Record<string, string>;
        if (sameProjectSameEnvManaged) {
          const resolveProjectNumber = this.createProjectNumberResolver(input.targetProjectId);
          const sourceMatches = await this.matchesProjectNetwork(
            sourceInstance?.settings?.ipConfiguration?.privateNetwork,
            input.targetProjectId,
            expectedNetworkName,
            resolveProjectNumber,
          );
          if (!sourceMatches) {
            throw new InvalidOperationError(TARGET_NETWORK_NOT_READY_MESSAGE);
          }
          destinationContext = { destinationInstanceName };
        } else {
          destinationContext = {
            destinationInstanceName,
            ...(input.targetProjectId !== input.sourceProjectId
              ? { destinationProject: input.targetProjectId }
              : {}),
            destinationNetwork: expectedNetworkRef,
          };
        }
        cloneContext = { ...destinationContext, ...(input.pointInTime ? { pointInTime: input.pointInTime } : {}) };
      },
      submit: () => this.submitCloudSqlMutation(
        input.sourceProjectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodedSourceProject}/instances/${encodedSourceInstance}/clone`,
        {
          method: 'POST',
          body: JSON.stringify({ cloneContext }),
        },
        'clone',
      ),
    });

    const clonedAt = completed.endTime ?? new Date().toISOString();
    const baseResult = {
      ...(input.pointInTime ? { pointInTime: input.pointInTime } : {}),
      sourceOwnership: input.sourceOwnership,
      sourceDatabaseId: input.sourceDatabaseId,
      sourceDatabaseName: input.sourceNativeName,
      targetProjectId: input.targetProjectId,
      targetInstanceName: destinationInstanceName,
      created: true as const,
      clonedAt,
    };

    const logs = [
      `Cloning ${input.sourceOwnership} Database "${input.sourceNativeName}" (${input.sourceProjectId}/${input.sourceRegion}) into "${destinationInstanceName}" (${input.targetProjectId}/${input.targetRegion}).`,
    ];

    await context.recordProgress(
      { ...baseResult, ownershipLabelCleanup: 'pending', warnings: [] },
      [`Cloud SQL created clone "${destinationInstanceName}" in ${input.targetProjectId}/${input.targetRegion}; checking inherited ownership labels.`],
    );

    const destination = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(input.targetProjectId)}/instances/${encodeURIComponent(destinationInstanceName)}`;
    const cleanupWarning = (message: string): DatabaseCloneExecutionResult => ({
      ...baseResult,
      ownershipLabelCleanup: 'failed',
      warnings: [{ code: 'CLONE_OWNERSHIP_LABEL_CLEANUP_FAILED', message }],
      logs: [
        ...logs,
        `Cloud SQL created clone "${destinationInstanceName}" in Environment "${input.targetEnvironmentName}".`,
        `Warning: ${message}`,
      ],
    });

    // The same PATCH removes inherited ownership labels and sets the clone's storage growth limit.
    // On a resumed run prepare does not run again: labels count as inherited, the limit is read back below.
    let labelsInherited = true;
    let growthLimit: number | undefined;
    let keptLimit: number | undefined;
    try {
      await context.runCloudSqlStep('clone_label_cleanup', {
        prepare: async () => {
          let cloned: CloudSqlInstanceResource;
          try {
            cloned = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(
              input.targetProjectId,
              destination,
            );
          } catch {
            throw new CloneLabelCleanupWarning(
              `Cloud SQL created clone "${destinationInstanceName}", but Soldeck could not read its labels to verify inherited ownership removal, nor set its storage growth limit. Inspect labels and the storage growth limit in Cloud SQL.`,
            );
          }
          labelsInherited = isSoldeckManaged(cloned.settings?.userLabels ?? {});
          growthLimit = cloneGrowthLimit(cloned, input.storageGrowthLimitGb);
          keptLimit = cloned.settings?.storageAutoResize === true ? Number(cloned.settings.storageAutoResizeLimit ?? 0) : undefined;
          if (!labelsInherited && growthLimit === undefined) {
            throw new CloneLabelCleanupNotNeeded();
          }
        },
        submit: () => this.submitCloudSqlMutation(
          input.targetProjectId,
          destination,
          {
            method: 'PATCH',
            body: JSON.stringify({
              settings: {
                ...(labelsInherited ? {
                  userLabels: {
                    [SOLDECK_MANAGED_BY_LABEL]: null,
                    [SOLDECK_ENV_LABEL]: null,
                    'soldeck-org': null,
                    // A clone must not claim the source's install either.
                    'soldeck-install': null,
                  },
                } : {}),
                // int64 in the Cloud SQL Admin API, sent as a string.
                ...(growthLimit === undefined ? {} : { storageAutoResizeLimit: String(growthLimit) }),
              },
            }),
          },
          'clone label cleanup',
        ),
      });
    } catch (error) {
      if (error instanceof CloneLabelCleanupNotNeeded) {
        return {
          ...baseResult,
          ownershipLabelCleanup: 'not_needed',
          warnings: [],
          ...(keptLimit === undefined ? {} : { storageGrowthLimitGb: keptLimit }),
          logs: [
            ...logs,
            ...(keptLimit === undefined ? [] : [`Storage growth limit of the clone: ${describeGrowthLimit(keptLimit)}.`]),
            `Database clone "${destinationInstanceName}" into Environment "${input.targetEnvironmentName}" completed successfully.`,
          ],
        };
      }
      if (error instanceof OperationDeferredError || error instanceof OperationSubmissionUnknownError) {
        throw error;
      }
      if (error instanceof CloneLabelCleanupWarning) {
        return cleanupWarning(error.message);
      }
      if (
        error instanceof CloudSqlTerminalOperationError ||
        error instanceof CloudSqlSubmissionRejectedError ||
        error instanceof InvalidOperationError
      ) {
        return cleanupWarning(
          `Cloud SQL created clone "${destinationInstanceName}", but removing inherited Soldeck ownership labels failed. Remove the managed-by, soldeck-org, soldeck-env, and soldeck-install labels in Cloud SQL if needed.`
          + (growthLimit === undefined ? '' : ` Its storage growth limit was not set to ${describeGrowthLimit(growthLimit)} either; set it in Cloud SQL.`),
        );
      }
      // Unexpected errors (e.g., durable handle-persistence failure or lease loss) must propagate
      // so the operation stays running and retains its reservation rather than reporting success.
      throw error;
    }

    // Verify labels were actually cleared after the cleanup PATCH reached DONE.
    let appliedLimit: number | undefined;
    try {
      const verified = await this.tokenProvider.requestJson<CloudSqlInstanceResource>(
        input.targetProjectId,
        destination,
      );
      if (isSoldeckManaged(verified.settings?.userLabels ?? {})) {
        return cleanupWarning(
          `Cloud SQL created clone "${destinationInstanceName}", but Soldeck ownership labels remain present after cleanup. Remove them manually in Cloud SQL.`,
        );
      }
      appliedLimit = verified.settings?.storageAutoResize === true ? Number(verified.settings.storageAutoResizeLimit ?? 0) : undefined;
    } catch {
      return cleanupWarning(
        `Cloud SQL created clone "${destinationInstanceName}" and label cleanup completed, but Soldeck could not re-read the clone to verify labels. Inspect labels in Cloud SQL.`,
      );
    }

    return {
      ...baseResult,
      ownershipLabelCleanup: labelsInherited ? 'succeeded' : 'not_needed',
      warnings: [],
      ...(appliedLimit === undefined ? {} : { storageGrowthLimitGb: appliedLimit }),
      logs: [
        ...logs,
        ...(appliedLimit === undefined ? [] : [`Storage growth limit of the clone: ${describeGrowthLimit(appliedLimit)}.`]),
        `Database clone "${destinationInstanceName}" into Environment "${input.targetEnvironmentName}" completed successfully${labelsInherited ? ' (inherited ownership labels removed)' : ''}.`,
      ],
    };
  }

  async addExternalSecretVersion(
    input: ExternalSecretRotateInput,
  ): Promise<ExternalSecretRotateResult> {
    return this.addSecretVersion(input.projectId, input.nativeName, input.secretValue);
  }

  async writeVersion(target: SecretValueTarget, value: string): Promise<{ version: string }> {
    return this.addSecretVersion(target.projectId, target.name, value);
  }

  private async addSecretVersion(
    projectId: string,
    secretName: string,
    secretValue: string,
  ): Promise<{ version: string }> {
    const encodedProject = encodeURIComponent(projectId);
    const encodedSecret = encodeURIComponent(secretName);
    const encodedPayload = Buffer.from(secretValue, 'utf8').toString('base64');

    const response = await this.tokenProvider.requestJson<{ name?: string }>(
      projectId,
      `https://secretmanager.googleapis.com/v1/projects/${encodedProject}/secrets/${encodedSecret}:addVersion`,
      {
        method: 'POST',
        body: JSON.stringify({
          payload: {
            data: encodedPayload,
          },
        }),
      },
      [secretValue],
    );

    const version = shortResourceName(response.name);
    if (!version) {
      throw new GcpApiError(
        `Secret Manager did not return a version identifier for "${secretName}".`,
        500,
        'secretmanager.googleapis.com',
      );
    }
    return { version };
  }
}

/** From the bundled price table (docs/adr/0011); undefined for what is charged only by use or has no list price. */
function estimateMonthlyUsd(resource: ScannedGcpResource): number | undefined {
  return estimateScannedCost(resource).monthlyUsd;
}

/** The item's note, followed by why it has no amount when it has a fixed charge Soldeck cannot price. */
function withCostNote(resource: ScannedGcpResource, notes?: string): { notes?: string } {
  const reason = estimateScannedCost(resource).unpricedReason;
  const text = [notes, reason].filter(Boolean).join(' ');
  return text ? { notes: text } : {};
}

export class GcpCloudAuditAdapter implements CloudAuditPort {
  private readonly tokenProvider: GcpUserTokenProvider;
  private readonly cleanupOptions: Pick<GcpOpsAdapterOptions, 'pollIntervalMs' | 'maxPollAttempts' | 'stateBucket'>;
  private readonly stateBucketFor?: GcpOpsAdapterOptions['stateBucketFor'];

  constructor(options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
    this.stateBucketFor = options.stateBucketFor;
    const resolvedStateBucket = options.stateBucket?.trim() || undefined;
    this.cleanupOptions = {
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.maxPollAttempts !== undefined ? { maxPollAttempts: options.maxPollAttempts } : {}),
      ...(resolvedStateBucket ? { stateBucket: resolvedStateBucket } : {}),
    };
  }

  async auditCloudTarget(context: Readonly<CloudAuditContext>): Promise<CloudAuditItem[]> {
    const scanned = await scanCompleteProjectResources(
      this.tokenProvider,
      context.projectId,
      context.defaultRegion,
      context.signal,
    );

    const managedIndex = new Map(
      context.managedResources.map(resource => [`${resource.resourceType}:${resource.name}`, resource]),
    );
    const seenManagedKeys = new Set<string>();

    const items: CloudAuditItem[] = [];

    for (const resource of scanned) {
      const managed = isSoldeckManaged(resource.labels);
      const billable = resource.resourceType !== 'secret' && resource.status !== 'suspended';

      if (managed) {
        const key = `${resource.resourceType}:${resource.nativeName}`;
        seenManagedKeys.add(key);
        const tracked = managedIndex.get(key);
        const envId = resource.labels[SOLDECK_ENV_LABEL] ?? tracked?.environmentId ?? null;
        const isOrphan = !tracked;
        const isFailed = tracked?.status === 'failed';

        items.push({
          resourceType: resource.resourceType,
          nativeName: resource.nativeName,
          region: resource.region,
          ownership: 'managed',
          billable,
          driftOrOrphan: isOrphan || isFailed,
          estimatedMonthlyUsd: estimateMonthlyUsd(resource),
          environmentId: envId,
          ...withCostNote(resource, isOrphan
            ? 'Labeled managed-by=soldeck in GCP but not tracked as an active Managed Resource in Soldeck (potential orphan).'
            : isFailed
              ? 'Managed Resource is in failed state and may have partial drift.'
              : undefined),
        });
      } else {
        items.push({
          resourceType: resource.resourceType,
          nativeName: resource.nativeName,
          region: resource.region,
          ownership: 'external',
          billable,
          driftOrOrphan: false,
          estimatedMonthlyUsd: estimateMonthlyUsd(resource),
          environmentId: null,
          ...withCostNote(resource),
        });
      }
    }

    for (const tracked of context.managedResources) {
      const key = `${tracked.resourceType}:${tracked.name}`;
      if (!seenManagedKeys.has(key) && tracked.status !== 'destroyed') {
        items.push({
          resourceType: tracked.resourceType,
          nativeName: tracked.name,
          region: context.defaultRegion,
          ownership: 'managed',
          billable: false,
          driftOrOrphan: true,
          estimatedMonthlyUsd: 0,
          environmentId: tracked.environmentId,
          notes: 'Tracked as a Managed Resource in Soldeck but not found in live GCP scan (drift).',
        });
      }
    }

    return items;
  }

  async auditEnvironmentPostTeardown(
    context: Readonly<PostTeardownAuditContext>,
  ): Promise<CloudAuditItem[]> {
    const scanned = await scanCompleteProjectResources(this.tokenProvider, context.projectId, context.region, context.signal);
    const destroyedKeys = new Set(
      context.destroyedResources.map(resource => `${resource.resourceType}:${resource.name}`),
    );

    const remaining: CloudAuditItem[] = [];
    for (const resource of scanned) {
      if (!isSoldeckManaged(resource.labels)) {
        continue;
      }
      const matchesEnvLabel = resource.labels[SOLDECK_ENV_LABEL] === context.environmentId;
      const matchesDestroyedManaged =
        destroyedKeys.has(`${resource.resourceType}:${resource.nativeName}`);

      if (!matchesEnvLabel && !matchesDestroyedManaged) {
        continue;
      }

      remaining.push({
        resourceType: resource.resourceType,
        nativeName: resource.nativeName,
        region: resource.region,
        ownership: 'managed',
        billable: resource.resourceType !== 'secret' && resource.status !== 'suspended',
        driftOrOrphan: true,
        estimatedMonthlyUsd: estimateMonthlyUsd(resource),
        environmentId: context.environmentId,
        ...withCostNote(resource, `Resource still exists in GCP after Environment "${context.environmentName}" teardown.`),
      });
    }

    return remaining;
  }

  async cleanupEnvironmentArtifacts(
    context: Parameters<CloudAuditPort['cleanupEnvironmentArtifacts']>[0],
  ): ReturnType<CloudAuditPort['cleanupEnvironmentArtifacts']> {
    const { cleanupGcpEnvironmentArtifacts } = await import('./teardown-artifact-cleanup');
    // The Environment's objects are removed from its own project's recorded state bucket. The bucket itself is never deleted.
    const stateBucket = this.cleanupOptions.stateBucket ?? (context.stateObjects && this.stateBucketFor
      ? await this.stateBucketFor(context).catch(() => null) ?? undefined
      : undefined);
    return cleanupGcpEnvironmentArtifacts(this.tokenProvider, context, {
      ...this.cleanupOptions, ...(stateBucket ? { stateBucket } : {}),
    });
  }
}
