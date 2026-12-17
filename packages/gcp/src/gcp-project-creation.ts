import {
  BILLING_LINK_PERMISSION, PROJECT_CREATE_PERMISSION, PROJECT_CREATION_LABEL, PROJECT_ID_TAKEN_MESSAGE, ProjectCreationRefused,
  type CreatedProjectLookup, type GcpBillingAccountChoice, type GcpBillingAccountList, type ProjectCreationField, type ProjectCreationOperation,
  type ProjectCreationPort, type ProjectCreationRefusalKind, type ProjectCreationRequest, TERMS_NOT_ACCEPTED_MESSAGE,
} from '@soldeck/core';
import { explainGoogleRefusal, isTermsOfServiceRefusal } from './gcp-denied';
import { GcpApiError, GcpReadUnavailableError, TERMS_OF_SERVICE_REASON } from './gcp-api-error';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-token-provider';
import { GcpCredentialsError, isSignInRequiredError } from './gcp-user-credentials';

const CRM = 'https://cloudresourcemanager.googleapis.com';
const BILLING = 'https://cloudbilling.googleapis.com';
/** Safety stop for the billing account pages (100 per page). */
const MAX_PAGES = 50;
/** Permission checks sent at the same time. */
const CHECK_CONCURRENCY = 4;

type Tokens = Pick<GcpUserTokenProvider, 'requestJson'>;

export interface GcpProjectCreationOptions extends GcpOpsAdapterOptions {
  tokens?: Tokens;
  /** Wait between two looks at Google's operation (default 1.5 s). */
  pollIntervalMs?: number;
  /** How long Soldeck waits for Google to finish creating the project (default 3 minutes). */
  pollTimeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason ?? new DOMException('Request aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** google.rpc.Status, as a long-running operation carries it in `error`. */
interface RpcStatus {
  code?: number;
  message?: string;
  details?: unknown[];
}

interface GoogleOperation {
  name?: string;
  done?: boolean;
  error?: RpcStatus;
}

/** google.rpc.Code → its name and the HTTP status Google uses for it. */
const RPC_CODES: Record<number, { status: string; http: number }> = {
  3: { status: 'INVALID_ARGUMENT', http: 400 },
  5: { status: 'NOT_FOUND', http: 404 },
  6: { status: 'ALREADY_EXISTS', http: 409 },
  7: { status: 'PERMISSION_DENIED', http: 403 },
  8: { status: 'RESOURCE_EXHAUSTED', http: 429 },
  9: { status: 'FAILED_PRECONDITION', http: 400 },
  10: { status: 'ABORTED', http: 409 },
  13: { status: 'INTERNAL', http: 500 },
  14: { status: 'UNAVAILABLE', http: 503 },
  16: { status: 'UNAUTHENTICATED', http: 401 },
};

const ID_TAKEN_TEXT = /already (exists|in use|being used|taken)|is in use|not available|is unavailable/i;
const QUOTA_TEXT = /quota|project limit|limit (has been |was )?(reached|exceeded)|exceeded .{0,40}limit|too many projects/i;
const ORG_POLICY_TEXT = /organi[sz]ation polic(y|ies)|constraints\//i;

function sentence(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed && !/[.!?]$/.test(trimmed) ? `${trimmed}.` : trimmed;
}

function googleSaid(message: string): string {
  return message.trim() ? ` Google said: ${sentence(message)}` : '';
}

/** The form field an "invalid" refusal is about, read from Google's words. */
function invalidField(message: string): ProjectCreationField | undefined {
  if (/project[_ ]?id/i.test(message)) return 'projectId';
  if (/display[_ ]?name|project name|\bname\b/i.test(message)) return 'displayName';
  if (/parent|folder|organi[sz]ation/i.test(message)) return 'parent';
  return undefined;
}

/**
 * One refusal for both ways Google says no: an HTTP error on the call, or `error` in the
 * long-running operation. `message` is Google's reason, already explained when it was a 403 or an
 * organisation policy (packages/gcp/src/gcp-denied.ts).
 */
function refusal(http: number, rpcStatus: string | undefined, message: string, explained: boolean, terms = false): ProjectCreationRefused {
  const kindOf = (): ProjectCreationRefusalKind => {
    // A brand-new Google Cloud user: Google refuses every project until the terms are accepted.
    if (terms || isTermsOfServiceRefusal(message)) return 'terms';
    if (ORG_POLICY_TEXT.test(message)) return 'org_policy';
    if ((rpcStatus ? rpcStatus === 'ALREADY_EXISTS' : http === 409) || (http === 400 && ID_TAKEN_TEXT.test(message))) return 'id_taken';
    if (http === 403 || rpcStatus === 'PERMISSION_DENIED') return 'permission';
    if (http === 429 || rpcStatus === 'RESOURCE_EXHAUSTED' || QUOTA_TEXT.test(message)) return 'quota';
    if (http === 400) return 'invalid';
    if (http >= 500) return 'unavailable';
    return 'other';
  };
  const kind = kindOf();
  switch (kind) {
    case 'terms':
      return new ProjectCreationRefused(TERMS_NOT_ACCEPTED_MESSAGE, kind, undefined, 400);
    case 'id_taken':
      return new ProjectCreationRefused(PROJECT_ID_TAKEN_MESSAGE, kind, 'projectId', 409);
    case 'quota':
      return new ProjectCreationRefused(
        `Google will not create another project for now: a project limit is reached.${googleSaid(message)}`, kind, undefined, 429);
    case 'invalid':
      return new ProjectCreationRefused(
        `Google did not accept this project.${googleSaid(message)}`, kind, invalidField(message), 400);
    case 'unavailable':
      return new ProjectCreationRefused('Google Cloud did not answer. Try again in a minute.', kind, undefined, 503);
    case 'org_policy':
    case 'permission':
      return new ProjectCreationRefused(
        explained ? message : `Google Cloud refused this for your Google account.${googleSaid(message)}`,
        kind, undefined, 403);
    default:
      return new ProjectCreationRefused(message.trim() ? sentence(message) : 'Google Cloud refused to create the project.', kind, undefined, 400);
  }
}

function refusalFromApiError(error: GcpApiError): ProjectCreationRefused {
  // GcpUserTokenProvider already explained a 403 and an organisation policy in plain words.
  return refusal(error.status, undefined, error.message, true, error.reason === TERMS_OF_SERVICE_REASON);
}

function refusalFromOperation(error: RpcStatus): ProjectCreationRefused {
  const known = RPC_CODES[error.code ?? 0];
  const http = known?.http ?? 400;
  const payload = { error: { code: http, message: error.message, status: known?.status, details: error.details } };
  // The terms are read from Google's own words and details, before the shared explanation rewords them.
  const terms = isTermsOfServiceRefusal(error.message, error.details);
  const explained = explainGoogleRefusal(http, payload);
  return refusal(http, known?.status, explained?.message ?? error.message ?? '', Boolean(explained), terms);
}

function plainReadFailure(error: unknown): string {
  if (error instanceof GcpCredentialsError) return error.message;
  if (error instanceof GcpApiError) {
    if (error.reason === TERMS_OF_SERVICE_REASON || isTermsOfServiceRefusal(error.message)) return TERMS_NOT_ACCEPTED_MESSAGE;
    // A read Google still answered 429 or 5xx after its retries already names what and what to do.
    if (error instanceof GcpReadUnavailableError) return error.message;
    return error.status >= 500 ? 'Google Cloud did not answer. Try again in a minute.' : error.message;
  }
  return 'Soldeck could not ask Google Cloud. Try again in a minute.';
}

/**
 * "Create project" as the signed-in Google account.
 *
 * Reads: `organizations|folders|billingAccounts:testIamPermissions` (read-only POSTs) and
 * `billingAccounts.list`. Changes, only when the user confirmed: Resource Manager v3
 * `projects.create` and, when a billing account was chosen, Cloud Billing
 * `projects.updateBillingInfo`. It makes no other call: no bucket, no API is turned on.
 *
 * No call names a quota project: the new project cannot be one before it exists.
 */
export class GcpProjectCreationAdapter implements ProjectCreationPort {
  private readonly tokens: Tokens;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;

  constructor(options: GcpProjectCreationOptions = {}) {
    this.tokens = options.tokens ?? new GcpUserTokenProvider(options);
    this.pollIntervalMs = options.pollIntervalMs ?? 1_500;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 3 * 60_000;
    this.sleep = options.sleep ?? abortableSleep;
    this.now = options.now ?? Date.now;
  }

  private send<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    return this.tokens.requestJson<T>(null, url, { ...init, ...(signal ? { signal } : {}) });
  }

  /**
   * A read-only call. While Google says "slow down" (429) or is briefly unavailable, the token
   * provider tries it again (transient-read.ts), so nothing retries here.
   */
  private read<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    return this.send<T>(url, init, signal);
  }

  /** Whether the account holds `permission` on the resource. Null when Google could not be asked. */
  private async holds(url: string, permission: string, signal?: AbortSignal): Promise<boolean | null> {
    try {
      const body = await this.read<{ permissions?: string[] }>(url, {
        method: 'POST', body: JSON.stringify({ permissions: [permission] }),
      }, signal);
      return Array.isArray(body.permissions) && body.permissions.includes(permission);
    } catch (error) {
      signal?.throwIfAborted();
      if (isSignInRequiredError(error)) throw error;
      // The check itself failed: nothing is disabled, Google decides when the project is created.
      return null;
    }
  }

  private async inBatches<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < items.length) await run(items[next++]!);
    };
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, items.length) }, worker));
  }

  async canCreateProjectsIn(parents: readonly string[], signal?: AbortSignal): Promise<Record<string, boolean | null>> {
    const answers: Record<string, boolean | null> = {};
    await this.inBatches([...new Set(parents)], async parent => {
      answers[parent] = /^(organizations|folders)\/[0-9]+$/.test(parent)
        ? await this.holds(`${CRM}/v3/${parent}:testIamPermissions`, PROJECT_CREATE_PERMISSION, signal)
        : null;
    });
    return answers;
  }

  async listBillingAccounts(signal?: AbortSignal): Promise<GcpBillingAccountList> {
    const accounts: GcpBillingAccountChoice[] = [];
    try {
      let pageToken = '';
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = new URL(`${BILLING}/v1/billingAccounts`);
        url.searchParams.set('pageSize', '100');
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const body = await this.read<{
          billingAccounts?: Array<{ name?: string; displayName?: string; open?: boolean }>; nextPageToken?: string;
        }>(url.toString(), {}, signal);
        for (const account of body.billingAccounts ?? []) {
          if (!account.name || !/^billingAccounts\/[0-9A-Za-z-]+$/.test(account.name)) continue;
          accounts.push({ name: account.name, displayName: account.displayName || account.name, open: account.open === true, canLink: null });
        }
        pageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : '';
        if (!pageToken) break;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (isSignInRequiredError(error)) throw error;
      return { accounts: [], note: `Soldeck could not list your billing accounts: ${plainReadFailure(error)}` };
    }
    await this.inBatches(accounts.filter(account => account.open), async account => {
      account.canLink = await this.holds(`${BILLING}/v1/${account.name}:testIamPermissions`, BILLING_LINK_PERMISSION, signal);
    });
    accounts.sort((a, b) => Number(b.open) - Number(a.open) || a.displayName.localeCompare(b.displayName) || a.name.localeCompare(b.name));
    return { accounts, note: null };
  }

  async requestProject(
    input: Pick<ProjectCreationRequest, 'projectId' | 'displayName' | 'parent'> & { marker?: string }, signal?: AbortSignal,
  ): Promise<ProjectCreationOperation> {
    let operation: GoogleOperation;
    try {
      // Not retried: one click asks Google once. The label lets Soldeck recognise the project
      // after a restart (findCreatedProject).
      operation = await this.send<GoogleOperation>(`${CRM}/v3/projects`, {
        method: 'POST',
        body: JSON.stringify({
          projectId: input.projectId, displayName: input.displayName, ...(input.parent ? { parent: input.parent } : {}),
          ...(input.marker ? { labels: { [PROJECT_CREATION_LABEL]: input.marker } } : {}),
        }),
      }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GcpApiError) throw refusalFromApiError(error);
      throw error;
    }
    if (operation.error) throw refusalFromOperation(operation.error);
    if (!operation.name || !/^operations\/[A-Za-z0-9._-]+$/.test(operation.name)) {
      if (operation.done) return { name: '', done: true };
      // Google answered 200, so it may have the project: not a refusal. The worker looks for it by its label.
      throw new ProjectCreationRefused('Google Cloud gave an answer Soldeck could not read. Check your project list in a minute.', 'unavailable', undefined, 502);
    }
    return { name: operation.name, done: operation.done === true };
  }

  async waitForProject(operation: ProjectCreationOperation, signal?: AbortSignal): Promise<void> {
    if (operation.done) return;
    const deadline = this.now() + this.pollTimeoutMs;
    let failures = 0;
    for (;;) {
      await this.sleep(this.pollIntervalMs, signal);
      let current: GoogleOperation;
      try {
        current = await this.send<GoogleOperation>(`${CRM}/v3/${operation.name}`, {}, signal);
        failures = 0;
      } catch (error) {
        signal?.throwIfAborted();
        if (isSignInRequiredError(error)) throw error;
        // A look that failed says nothing about the project: look again a few times.
        const transient = error instanceof GcpApiError && (error.status >= 500 || error.status === 429);
        if (!transient || ++failures >= 5) {
          throw new ProjectCreationRefused(
            'Soldeck could not find out whether Google finished creating the project. Check your project list in a minute.',
            'timeout', undefined, 504);
        }
        current = {};
      }
      if (current.error) throw refusalFromOperation(current.error);
      if (current.done) return;
      if (this.now() >= deadline) {
        throw new ProjectCreationRefused(
          'Google is still creating the project. Check your project list in a few minutes.', 'timeout', undefined, 504);
      }
    }
  }

  async linkBillingAccount(projectId: string, billingAccount: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.send(`${BILLING}/v1/projects/${encodeURIComponent(projectId)}/billingInfo`, {
        method: 'PUT', body: JSON.stringify({ billingAccountName: billingAccount }),
      }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (isSignInRequiredError(error)) throw error;
      const reason = error instanceof GcpApiError && error.status < 500 && error.message.trim()
        ? sentence(error.message)
        : 'Google Cloud did not answer.';
      throw new ProjectCreationRefused(reason, 'billing', 'billingAccount', error instanceof GcpApiError ? error.status : 502);
    }
  }

  /**
   * Resource Manager v3 `projects.get`. Google answers 403 (or 404) alike for a project that does
   * not exist and one the account may not see: both are `none`. Any other failure throws, because
   * it says nothing about the project.
   */
  async findCreatedProject(projectId: string, marker: string, signal?: AbortSignal): Promise<CreatedProjectLookup> {
    let project: { projectId?: string; state?: string; labels?: Record<string, string> };
    try {
      project = await this.read(`${CRM}/v3/projects/${encodeURIComponent(projectId)}`, {}, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GcpApiError && (error.status === 403 || error.status === 404)) return { found: 'none', active: false };
      throw error;
    }
    if (project.projectId !== projectId) return { found: 'none', active: false };
    return {
      found: project.labels?.[PROJECT_CREATION_LABEL] === marker ? 'ours' : 'other',
      active: !project.state || project.state === 'ACTIVE',
    };
  }

  async accountHasProject(projectId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const project = await this.read<{ projectId?: string; state?: string }>(
        `${CRM}/v3/projects/${encodeURIComponent(projectId)}`, {}, signal);
      return project.projectId === projectId && (!project.state || project.state === 'ACTIVE');
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }
}
