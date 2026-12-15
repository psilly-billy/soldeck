import { IamError, type ApiState, type IamPort, type IamServiceAccountCreateRequest,
  type ProjectIamPolicy, type ProjectServiceAccount } from '../../core/src/iam';
import { GCP_PERMISSION_DENIED_CODE } from '../../core/src/gcp-permissions';
import { explainGoogleRefusal } from './gcp-denied';
import { GcpUserTokenProvider } from './gcp-token-provider';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';
import { googleFetch, isGoogleRead, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

export type { IamPort } from '../../core/src/iam';

const resourceManager = 'https://cloudresourcemanager.googleapis.com/v1/projects';
const iamApi = 'https://iam.googleapis.com/v1/projects';
const serviceUsage = 'https://serviceusage.googleapis.com/v1/projects';

/**
 * A failed Google call as an `IamError`. A refusal for the signed-in account (401/403) is
 * `gcp_permission_denied` with Google's own reason in plain words; an organisation policy refusal
 * keeps Google's explanation too, and any other rejected change keeps Google's own words.
 */
export function providerStatus(status: number, payload?: unknown, readUrl?: string) {
  // A read that still failed after its retries (429, 5xx): name what could not be read and what to do.
  if (readUrl && isTransientAnswer(status, payload)) {
    return new IamError(status === 429 || status === 403 ? 'provider_rate_limited' : 'provider_unavailable',
      transientReadMessage(readUrl, status), status === 429 || status === 403 ? 429 : 502);
  }
  const explained = explainGoogleRefusal(status, payload);
  if (status === 401 || status === 403) {
    return new IamError(GCP_PERMISSION_DENIED_CODE,
      explained?.message ?? 'Google Cloud refused this for your Google account. It did not say which permission is missing.', 403);
  }
  if (status === 404) return new IamError('provider_not_found', 'Google Cloud resource was not found.', 404);
  if (status === 408 || status >= 500) return new IamError('provider_unavailable', 'Google Cloud IAM did not return a definitive result.', 502);
  return new IamError('provider_rejected', explained?.message ?? rejectedMessage(payload), status);
}

/** Google's own words for a change it did not accept (for example a role that cannot go to `allUsers`). */
function rejectedMessage(payload: unknown) {
  const said = (payload as { error?: { message?: unknown } } | undefined)?.error?.message;
  const text = typeof said === 'string' ? said.trim().replace(/\s+/g, ' ').slice(0, 500) : '';
  return text
    ? `Google Cloud did not accept this change. Google said: ${/[.!?]$/.test(text) ? text : `${text}.`}`
    : 'Google Cloud did not accept this change.';
}

export class GcpIamAdapter implements IamPort {
  constructor(
    private readonly tokens: Pick<GcpUserTokenProvider, 'getAccessToken'> = new GcpUserTokenProvider(),
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
    private readonly readRetry: Omit<TransientReadOptions, 'signal'> = {},
  ) {}

  /**
   * Each try has its own 10 s timeout; reads are tried again after 429 or 5xx (transient-read.ts). A
   * policy write that carries its etag is tried again only after 429/503; other writes are sent once.
   */
  private async request<T>(projectId: string, url: string, signal?: AbortSignal, body?: unknown,
    etagWrite = false): Promise<T> {
    const token = await this.tokens.getAccessToken(projectId, signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000));
    const method = body === undefined ? 'GET' : 'POST';
    const response = await googleFetch(this.fetcher, url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    }, { ...this.readRetry, timeoutMs: 10_000 });
    if (etagWrite && [409, 412].includes(response.status)) {
      throw new IamError('etag_conflict', 'Project IAM policy changed. Refresh and retry.', 409);
    }
    if (!response.ok) {
      throw providerStatus(response.status, await readGoogleError(response), isGoogleRead(method, url) ? url : undefined);
    }
    try {
      return await readGoogleJson<T>(response);
    } catch (error) {
      // A page that is not JSON (a proxy's), or a body cut off: for a change, the outcome is unknown.
      throw new IamError('provider_unavailable', error instanceof GoogleInvalidAnswerError ? error.message
        : 'Google Cloud IAM did not return a definitive result.', 502);
    }
  }

  async readApiStates(projectId: string, services: readonly string[], signal?: AbortSignal) {
    if (!services.length) return {};
    const states: Record<string, ApiState> = Object.fromEntries(services.map(service => [service, 'unknown']));
    const { projectNumber } = await this.request<{ projectNumber?: string }>(
      projectId, `${resourceManager}/${encodeURIComponent(projectId)}`, signal);
    if (!projectNumber || !/^\d+$/.test(projectNumber)) {
      throw new IamError('provider_unavailable', 'Google Cloud did not return a project number.', 502);
    }
    const names = [...new Set(services)];
    for (let offset = 0; offset < names.length; offset += 30) {
      const params = new URLSearchParams();
      for (const service of names.slice(offset, offset + 30)) {
        params.append('names', `projects/${projectNumber}/services/${service}`);
      }
      const { services: results = [] } = await this.request<{ services?: { name: string; state: string }[] }>(
        projectId, `${serviceUsage}/${projectNumber}/services:batchGet?${params}`, signal);
      for (const result of results) {
        const name = result.name.split('/').at(-1)!;
        if (!Object.hasOwn(states, name)) continue;
        if (result.state === 'ENABLED') states[name] = 'enabled';
        if (result.state === 'DISABLED') states[name] = 'disabled';
      }
    }
    return states;
  }

  async getProjectPolicy(projectId: string, signal?: AbortSignal) {
    const policy = await this.request<ProjectIamPolicy>(projectId,
      `${resourceManager}/${encodeURIComponent(projectId)}:getIamPolicy`, signal, { options: { requestedPolicyVersion: 3 } });
    return { ...policy, bindings: policy.bindings ?? [] };
  }

  async setProjectPolicy(projectId: string, policy: ProjectIamPolicy, signal?: AbortSignal) {
    const updated = await this.request<ProjectIamPolicy>(projectId,
      `${resourceManager}/${encodeURIComponent(projectId)}:setIamPolicy`, signal,
      { policy }, true);
    return { ...updated, bindings: updated.bindings ?? [] };
  }

  private accountsUrl(projectId: string) {
    return `${iamApi}/${encodeURIComponent(projectId)}/serviceAccounts`;
  }

  async listServiceAccounts(projectId: string, signal?: AbortSignal) {
    const accounts: ProjectServiceAccount[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({ pageSize: '100' });
      if (token) params.set('pageToken', token);
      const response = await this.request<{ accounts?: ProjectServiceAccount[]; nextPageToken?: string }>(
        projectId, `${this.accountsUrl(projectId)}?${params}`, signal);
      accounts.push(...(response.accounts ?? []));
      token = response.nextPageToken;
      if (!token) return accounts;
      if (seen.has(token)) break;
      seen.add(token);
    }
    throw new IamError('provider_pagination_incomplete', 'Google Cloud service account listing exceeded its pagination bounds.', 502);
  }

  getServiceAccount(projectId: string, email: string, signal?: AbortSignal) {
    return this.request<ProjectServiceAccount>(projectId, `${this.accountsUrl(projectId)}/${encodeURIComponent(email)}`, signal);
  }

  createServiceAccount(projectId: string, { accountId, displayName }: Pick<IamServiceAccountCreateRequest, 'accountId' | 'displayName'>,
    signal?: AbortSignal) {
    return this.request<ProjectServiceAccount>(projectId, this.accountsUrl(projectId), signal,
      { accountId, serviceAccount: { displayName } });
  }

  async setServiceAccountState(projectId: string, uniqueId: string, action: 'disable' | 'enable', signal?: AbortSignal) {
    await this.request(projectId, `${this.accountsUrl(projectId)}/${encodeURIComponent(uniqueId)}:${action}`, signal, {});
  }
}
