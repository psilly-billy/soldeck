import { setTimeout as delay } from 'node:timers/promises';
import { GCP_SERVICE_NAME_PATTERN, ProjectApiError, type ProjectApiService, type ServiceUsagePort } from '../../../packages/core/src/apis';
import { GcpCredentialsError, GcpUserTokenProvider } from './gcp-ops-adapter';
import { explainGoogleRefusal } from './gcp-denied';
import { googleFetch, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

const serviceUsage = 'https://serviceusage.googleapis.com/v1';
const resourceManager = 'https://cloudresourcemanager.googleapis.com/v1/projects';
const operationPattern = /^operations\/[A-Za-z0-9._-]+$/;
type Action = 'list' | 'enable' | 'disable';

interface GoogleStatus {
  code?: number;
  status?: string;
  details?: Array<{ reason?: string; metadata?: { service?: string }; violations?: Array<{ subject?: string }> }>;
}
interface Operation { name?: string; done?: boolean; error?: GoogleStatus }
interface ServicePage {
  services?: Array<{ name?: string; state?: string; config?: { title?: string } }>;
  nextPageToken?: string;
}

function providerError(projectId: string, action: Action, serviceName?: string, status = 0, error?: GoogleStatus) {
  const details = { projectId, serviceName };
  if (error?.details?.some(item => item.reason === 'SERVICE_DISABLED' && item.metadata?.service === 'serviceusage.googleapis.com')) {
    return new ProjectApiError('service_usage_disabled', 409, 'Enable the Service Usage API in Google Cloud.', {
      ...details, serviceName: 'serviceusage.googleapis.com',
      gcloudCommand: `gcloud services enable serviceusage.googleapis.com --project=${projectId}`,
    });
  }
  if (action === 'disable' && (error?.status === 'FAILED_PRECONDITION' || error?.code === 9)) {
    const dependentServices = [...new Set((error?.details ?? []).flatMap(item =>
      (item.violations ?? []).flatMap(violation =>
        (violation.subject ?? '').split(/[,/\s]+/).filter(name => name !== serviceName && GCP_SERVICE_NAME_PATTERN.test(name)),
      ),
    ))];
    return new ProjectApiError('failed_precondition', 409, 'Google Cloud rejected the disable request because a precondition was not met.', {
      ...details, dependentServices,
    });
  }
  if (status === 403 || error?.code === 7 || error?.status === 'PERMISSION_DENIED') {
    const explained = explainGoogleRefusal(403, { error });
    return new ProjectApiError('permission_denied', 403, explained?.message ?? 'Google Cloud refused this for your Google account.', {
      ...details, requiredPermission: `serviceusage.services.${action}`,
      recommendedRole: action === 'list' ? 'roles/serviceusage.serviceUsageViewer' : 'roles/serviceusage.serviceUsageAdmin',
      ...(serviceName && { gcloudCommand: `gcloud services ${action} ${serviceName} --project=${projectId}` }),
    });
  }
  return new ProjectApiError('provider_error', 502, 'Google Cloud did not return a usable Service Usage response.', details);
}

function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export class GcpServiceUsageAdapter implements ServiceUsagePort {
  constructor(
    private readonly tokens: Pick<GcpUserTokenProvider, 'getAccessToken'> = new GcpUserTokenProvider(),
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
    private readonly readRetry: Omit<TransientReadOptions, 'signal'> = {},
  ) {}

  /** Within `signal` (the deadline of the whole call): a GET is tried again after 429 or 5xx (transient-read.ts), a change is sent once. */
  private request(url: string, token: string, signal: AbortSignal, body?: object) {
    signal.throwIfAborted();
    return googleFetch(this.fetcher, url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store', signal,
    }, this.readRetry);
  }

  private async responseError(response: Response, projectId: string, action: Action, serviceName?: string, readUrl?: string) {
    const body = await response.json().catch(() => undefined);
    // A read still failing after its retries: name what could not be read and what to do.
    if (readUrl && isTransientAnswer(response.status, body)) {
      return new ProjectApiError('provider_error', 503, transientReadMessage(readUrl, response.status), { projectId, serviceName });
    }
    return providerError(projectId, action, serviceName, response.status, body?.error);
  }

  private async resolve(projectId: string, action: Action, signal: AbortSignal, serviceName?: string) {
    try {
      const token = await this.tokens.getAccessToken(projectId, signal);
      const projectUrl = `${resourceManager}/${encodeURIComponent(projectId)}`;
      const response = await this.request(projectUrl, token, signal);
      if (!response.ok) throw await this.responseError(response, projectId, action, serviceName, projectUrl);
      const { projectNumber } = await response.json();
      if (typeof projectNumber !== 'string' || !/^\d+$/.test(projectNumber) || projectNumber.trim() !== projectNumber) {
        throw providerError(projectId, action, serviceName);
      }
      return { base: `${serviceUsage}/projects/${projectNumber}/services`, token };
    } catch (error) {
      if (error instanceof ProjectApiError) throw error;
      if (error instanceof GcpCredentialsError && (error.status === 401 || error.status === 403)) {
        throw new ProjectApiError('permission_denied', error.status, error.message, { projectId, serviceName });
      }
      throw providerError(projectId, action, serviceName);
    }
  }

  async listEnabledServices(projectId: string, signal?: AbortSignal) {
    const budget = deadline(15_000, signal);
    const services = new Map<string, ProjectApiService>();
    const seen = new Set<string>();
    let pageToken: string | undefined;
    try {
      const { base, token } = await this.resolve(projectId, 'list', budget);
      for (let page = 0; page < 10; page++) {
        const query = new URLSearchParams({ filter: 'state:ENABLED', pageSize: '200' });
        if (pageToken) query.set('pageToken', pageToken);
        const pageUrl = `${base}?${query}`;
        const response = await this.request(pageUrl, token, budget);
        if (!response.ok) throw await this.responseError(response, projectId, 'list', undefined, pageUrl);
        const result: ServicePage = await response.json();
        if (budget.aborted) break;
        for (const service of result.services ?? []) {
          const serviceName = service.name?.split('/').at(-1);
          if (service.state === 'ENABLED' && serviceName && GCP_SERVICE_NAME_PATTERN.test(serviceName)) {
            services.set(serviceName, { serviceName, title: service.config?.title || serviceName, state: 'ENABLED' });
          }
        }
        pageToken = result.nextPageToken;
        if (!pageToken) return { services: [...services.values()], complete: true };
        if (seen.has(pageToken)) break;
        seen.add(pageToken);
      }
    } catch (error) {
      // Nothing read at all is an error, never an empty list; a later page that failed leaves the list marked incomplete.
      if (!seen.size) throw error instanceof ProjectApiError ? error : providerError(projectId, 'list');
      if (!budget.aborted && error instanceof ProjectApiError && error.code !== 'provider_error') throw error;
    }
    return { services: [...services.values()], complete: false };
  }

  private async mutate(projectId: string, serviceName: string, action: 'enable' | 'disable',
    signal?: AbortSignal): ReturnType<ServiceUsagePort['enableService']> {
    const budget = deadline(25_000, signal);
    const { base, token } = await this.resolve(projectId, action, budget, serviceName);
    if (budget.aborted) throw providerError(projectId, action, serviceName);

    let operationName: string | undefined;
    try {
      const response = await this.request(`${base}/${encodeURIComponent(serviceName)}:${action}`, token, budget,
        action === 'disable' ? { disableDependentServices: false } : {});
      if (!response.ok) {
        if (response.status >= 500 || [408, 429].includes(response.status)) return { status: 'unknown' };
        throw await this.responseError(response, projectId, action, serviceName);
      }
      let operation: Operation = await response.json();
      const name = operation.name;
      if (typeof name !== 'string' || !operationPattern.test(name) || name.trim() !== name ||
          name === 'operations/.' || name === 'operations/..') return { status: 'unknown' };
      operationName = name;
      while (!operation.done) {
        await delay(500, undefined, { signal: budget });
        const poll = await this.request(`${serviceUsage}/${operationName}`, token, budget);
        if (!poll.ok) return { status: 'unknown', operationName };
        operation = await poll.json();
        if (operation.name !== operationName) return { status: 'unknown', operationName };
      }
      if (operation.error) throw providerError(projectId, action, serviceName, 0, operation.error);
      return { status: 'succeeded' };
    } catch (error) {
      if (error instanceof ProjectApiError) throw error;
      if (budget.aborted && !signal?.aborted && operationName) return { status: 'pending', operationName };
      return { status: 'unknown', ...(operationName && { operationName }) };
    }
  }

  enableService(projectId: string, serviceName: string, signal?: AbortSignal) {
    return this.mutate(projectId, serviceName, 'enable', signal);
  }

  disableService(projectId: string, serviceName: string, signal?: AbortSignal) {
    return this.mutate(projectId, serviceName, 'disable', signal);
  }
}

export class FakeServiceUsageAdapter implements ServiceUsagePort {
  private readonly projects = new Map<string, Set<string>>();

  constructor(private readonly failure?: ProjectApiError) {}

  private services(projectId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    const services = this.projects.get(projectId) ?? new Set([
      'serviceusage.googleapis.com', 'iam.googleapis.com', 'cloudresourcemanager.googleapis.com',
      'compute.googleapis.com', 'storage.googleapis.com', 'run.googleapis.com',
    ]);
    this.projects.set(projectId, services);
    return services;
  }

  async listEnabledServices(projectId: string, signal?: AbortSignal) {
    return {
      services: [...this.services(projectId, signal)].sort().map(serviceName =>
        ({ serviceName, title: serviceName, state: 'ENABLED' as const })),
      complete: true,
    };
  }

  async enableService(projectId: string, serviceName: string, signal?: AbortSignal): ReturnType<ServiceUsagePort['enableService']> {
    this.services(projectId, signal).add(serviceName);
    return { status: 'succeeded' as const };
  }

  async disableService(projectId: string, serviceName: string, signal?: AbortSignal): ReturnType<ServiceUsagePort['disableService']> {
    this.services(projectId, signal).delete(serviceName);
    return { status: 'succeeded' as const };
  }
}
