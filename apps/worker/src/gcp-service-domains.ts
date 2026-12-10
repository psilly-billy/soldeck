import {
  isServiceDomainRegionSupported,
  normalizeServiceDomain,
  ServiceDomainError,
  type ServiceDomainCondition,
  type ServiceDomainMapping,
  type ServiceDomainObservation,
  type ServiceDomainRecord,
  type ServiceDomainsPort,
  type ServiceDomainState,
  type ServiceDomainTarget,
} from '@soldeck/core';
import { GcpCredentialsError, GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-ops-adapter';
import { googleFetch, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

interface DomainMappingResource {
  metadata?: { name?: string; uid?: string; generation?: string | number; deletionTimestamp?: string };
  spec?: { routeName?: string };
  status?: {
    observedGeneration?: string | number;
    conditions?: ServiceDomainCondition[];
    resourceRecords?: ServiceDomainRecord[];
  };
}

interface DomainMappingPage {
  metadata?: { continue?: string };
  items?: DomainMappingResource[];
  unreachable?: string[];
}

function generationNumber(value: string | number | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(String(value))) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

const terminalReason = /^(?:domainnotverified|domainverificationfailed|verificationfailed|certificatenotauthorized|certificatenotprovisionable|certificatefailed|certificateprovisioningfailed|certificategenerationfailed|invaliddomain|routenotfound|domainmappingfailed|permissiondenied)$/i;

function mappingState(
  resource: DomainMappingResource, conditions: ServiceDomainCondition[],
  generation: number | undefined, observedGeneration: number | undefined,
): ServiceDomainState {
  if (resource.metadata?.deletionTimestamp) return 'deleting';
  if (!conditions.length) return 'unknown';
  if (resource.metadata?.generation !== undefined && (generation === undefined || generation !== observedGeneration)) {
    return 'pending';
  }
  if (conditions.some(condition => condition.type === 'Ready' && condition.status === 'True')) return 'ready';
  if (conditions.some(condition => condition.status === 'False' && terminalReason.test(condition.reason ?? ''))) {
    return 'failed';
  }
  return 'pending';
}

function toMapping(resource: DomainMappingResource, serviceName: string): ServiceDomainMapping {
  const domain = resource.metadata?.name;
  if (!domain) throw new ServiceDomainError('provider_failure', 'Cloud Run returned a mapping without a domain name.');
  const generation = generationNumber(resource.metadata?.generation);
  const observedGeneration = generationNumber(resource.status?.observedGeneration);
  const conditions = resource.status?.conditions ?? [];
  return {
    domain, serviceName, generation, observedGeneration, uid: resource.metadata?.uid,
    state: mappingState(resource, conditions, generation, observedGeneration),
    conditions,
    records: resource.status?.resourceRecords ?? [],
  };
}

function collectionUrl(target: ServiceDomainTarget): string {
  if (!isServiceDomainRegionSupported(target.region)) {
    throw new ServiceDomainError('unsupported_region', 'Cloud Run domain mappings are unavailable in this region.');
  }
  return `https://${target.region}-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/${encodeURIComponent(target.projectId)}/domainmappings`;
}

function providerError(status: number, body: unknown, submitting: boolean): ServiceDomainError {
  const payload = body as { error?: { status?: string; message?: string; details?: { reason?: string }[] }; message?: string } | null;
  const message = payload?.error?.message ?? payload?.message ?? '';
  const errorStatus = payload?.error?.status ?? '';
  const unverified = Array.isArray(payload?.error?.details) && payload.error.details.some(
    detail => /^(?:DOMAIN_NOT_VERIFIED|DOMAIN_VERIFICATION_REQUIRED|DOMAIN_OWNERSHIP_NOT_VERIFIED)$/.test(detail?.reason ?? ''),
  );
  if (
    status === 501 ||
    errorStatus === 'UNIMPLEMENTED' ||
    (status === 404 && /(?:domain\s*mapping.*(?:not supported|unavailable|unimplemented)|unsupported region|not supported in this region)/i.test(message))
  ) {
    return new ServiceDomainError('unsupported_region', 'Cloud Run domain mappings are unavailable in this region.');
  }
  if (status === 404) return new ServiceDomainError('not_found', 'Cloud Run could not find the requested resource.');
  if (status === 409) return new ServiceDomainError('conflict', 'Cloud Run reported a conflicting domain mapping.');
  if ([400, 403, 412, 422].includes(status) &&
      (unverified || /(?:domain(?: ownership)? (?:is )?not verified|(?:must|need to) verify (?:your )?(?:ownership of|the domain))/i.test(message))) {
    return new ServiceDomainError('domain_unverified', 'Verify ownership of this domain with Google before mapping it.');
  }
  if (submitting && (status === 408 || status >= 500)) return submissionUnknown();
  if (status === 429 || status === 503) return new ServiceDomainError('unavailable', 'Cloud Run is temporarily unavailable.');
  return new ServiceDomainError('provider_failure', 'Cloud Run rejected the domain mapping request.');
}

function submissionUnknown(): ServiceDomainError {
  return new ServiceDomainError('submission_unknown', 'Cloud Run may have received the request. Refresh the domain mappings before trying again.');
}

type AdapterOptions = GcpOpsAdapterOptions & {
  now?: () => number;
  getAccessToken?: (projectId: string, signal: AbortSignal) => Promise<string>;
};

export class GcpServiceDomainsAdapter implements ServiceDomainsPort {
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly getAccessToken: NonNullable<AdapterOptions['getAccessToken']>;
  private readonly requestTimeoutMs: number;
  private readonly readRetry: Omit<TransientReadOptions, 'signal'>;

  constructor(options: AdapterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.readRetry = options.readRetry ?? {};
    const tokens = new GcpUserTokenProvider(options);
    this.getAccessToken = options.getAccessToken ?? ((projectId, signal) => tokens.getAccessToken(projectId, signal));
  }

  private async request<T>(
    target: ServiceDomainTarget, url: string, method: 'GET' | 'POST' | 'DELETE', body?: object,
  ): Promise<T> {
    let token: string;
    try {
      token = await this.getAccessToken(target.projectId, AbortSignal.timeout(this.requestTimeoutMs));
    } catch (error) {
      if (error instanceof GcpCredentialsError && (error.status === 429 || error.status === 503)) {
        throw new ServiceDomainError('unavailable', 'Google Cloud authentication is temporarily unavailable.');
      }
      throw new ServiceDomainError('provider_failure', 'Could not authenticate to Cloud Run.');
    }
    const headers = new Headers({ Authorization: `Bearer ${token}`, Accept: 'application/json' });
    if (body) headers.set('Content-Type', 'application/json');
    const submitting = method !== 'GET';
    let response: Response;
    try {
      // Each try has its own timeout; a GET is tried again after 429 or 5xx (transient-read.ts), a change is sent once.
      response = await googleFetch(this.fetchImpl, url, {
        method, headers, body: body && JSON.stringify(body),
      }, { ...this.readRetry, timeoutMs: this.requestTimeoutMs });
    } catch {
      throw submitting ? submissionUnknown() : new ServiceDomainError('provider_failure', 'Could not reach Cloud Run.');
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      // A read still failing after its retries: name what could not be read and what to do.
      if (!submitting && isTransientAnswer(response.status, payload)) {
        throw new ServiceDomainError('unavailable', transientReadMessage(url, response.status));
      }
      throw providerError(response.status, payload, submitting);
    }
    if (method === 'DELETE') return undefined as T;
    try {
      return await response.json() as T;
    } catch {
      throw submitting ? submissionUnknown() : new ServiceDomainError('provider_failure', 'Cloud Run returned invalid JSON.');
    }
  }

  async list(target: ServiceDomainTarget): Promise<ServiceDomainObservation> {
    const url = collectionUrl(target);
    const mappings: ServiceDomainMapping[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    let complete = true;
    do {
      try {
        const page = await this.request<DomainMappingPage>(target, token ? `${url}?continue=${encodeURIComponent(token)}` : url, 'GET');
        for (const resource of page.items ?? []) {
          if (resource.spec?.routeName === target.serviceName) mappings.push(toMapping(resource, target.serviceName));
        }
        if (page.unreachable?.length) complete = false;
        token = page.metadata?.continue;
        if (token && seen.has(token)) { complete = false; break; }
        if (token) seen.add(token);
      } catch (error) {
        if (!token) throw error;
        complete = false;
        break;
      }
    } while (token);
    return { mappings, observedAt: new Date(this.now()).toISOString(), complete };
  }

  async create(target: ServiceDomainTarget, rawDomain: string): Promise<ServiceDomainMapping> {
    const domain = normalizeServiceDomain(rawDomain);
    const resource = await this.request<DomainMappingResource>(target, collectionUrl(target), 'POST', {
      apiVersion: 'domains.cloudrun.com/v1',
      kind: 'DomainMapping',
      metadata: { namespace: target.projectId, name: domain },
      spec: { routeName: target.serviceName, certificateMode: 'AUTOMATIC' },
    });
    if (resource?.metadata?.name !== domain || resource.spec?.routeName !== target.serviceName) throw submissionUnknown();
    try {
      return toMapping(resource, target.serviceName);
    } catch {
      throw submissionUnknown();
    }
  }

  /**
   * Best-effort verified delete: GCP's Cloud Run `namespaces.domainmappings/delete`
   * REST API requires an empty request body and exposes no server-side UID or ETag
   * precondition. Soldeck serializes its own mutations via advisory locks and
   * re-verifies domain, service routeName, and expectedUid immediately before DELETE,
   * but cannot prevent a concurrent replacement by an external Console/gcloud client
   * between the pre-check GET and the DELETE call.
   */
  async delete(target: ServiceDomainTarget, rawDomain: string, expectedUid: string): Promise<void> {
    const domain = normalizeServiceDomain(rawDomain);
    const url = `${collectionUrl(target)}/${encodeURIComponent(domain)}`;
    const mapping = await this.request<DomainMappingResource>(target, url, 'GET').catch(error => {
      if (error instanceof ServiceDomainError && error.code === 'not_found') {
        throw new ServiceDomainError('conflict', 'The reviewed domain mapping no longer exists.');
      }
      throw error;
    });
    if (mapping?.metadata?.name !== domain || mapping.spec?.routeName !== target.serviceName ||
        !expectedUid || mapping.metadata.uid !== expectedUid || mapping.metadata.deletionTimestamp) {
      throw new ServiceDomainError('conflict', 'The reviewed domain mapping has changed. Refresh before removing it.');
    }
    try {
      await this.request<void>(target, url, 'DELETE');
    } catch (error) {
      if (error instanceof ServiceDomainError && error.code === 'not_found') {
        throw new ServiceDomainError('conflict', 'The reviewed domain mapping no longer exists.');
      }
      throw error;
    }
  }
}

interface FakeMapping {
  target: ServiceDomainTarget;
  domain: string;
  uid: string;
  createdAt: number;
  deletedAt?: number;
}

export const FAKE_SERVICE_DOMAIN_READY_MS = 60_000;
export const FAKE_SERVICE_DOMAIN_REMOVAL_MS = 15_000;

export class FakeServiceDomainsAdapter implements ServiceDomainsPort {
  private readonly mappings = new Map<string, FakeMapping>();
  private nextUid = 1;

  constructor(private readonly now: () => number = Date.now) {}

  private key(target: ServiceDomainTarget, domain: string) {
    return JSON.stringify([target.organizationId, target.projectId, target.region, domain]);
  }

  private prune(now: number) {
    for (const [key, mapping] of this.mappings) {
      if (mapping.deletedAt !== undefined && now >= mapping.deletedAt + FAKE_SERVICE_DOMAIN_REMOVAL_MS) {
        this.mappings.delete(key);
      }
    }
  }

  private observe(mapping: FakeMapping, now: number): ServiceDomainMapping {
    const labels = mapping.domain.split('.');
    const ready = now >= mapping.createdAt + FAKE_SERVICE_DOMAIN_READY_MS;
    const deleting = mapping.deletedAt !== undefined;
    const status = ready ? 'True' : 'Unknown';
    return {
      domain: mapping.domain, uid: mapping.uid, serviceName: mapping.target.serviceName,
      generation: 1, observedGeneration: 1, state: deleting ? 'deleting' : ready ? 'ready' : 'pending',
      conditions: [
        { type: 'Ready', status, reason: ready ? undefined : 'WaitingForDNSRecords' },
        { type: 'DomainVerified', status: 'True' },
        { type: 'CertificateProvisioned', status, reason: ready ? undefined : 'CertificatePending' },
      ],
      records: labels.length === 2
        ? [{ type: 'A', rrdata: '192.0.2.1' }, { type: 'AAAA', rrdata: '2001:db8::1' }]
        : [{ name: labels.slice(0, -2).join('.'), type: 'CNAME', rrdata: 'ghs.googlehosted.com.' }],
    };
  }

  async list(target: ServiceDomainTarget): Promise<ServiceDomainObservation> {
    collectionUrl(target);
    const now = this.now();
    this.prune(now);
    const mappings = [...this.mappings.values()].filter(({ target: other }) =>
      other.organizationId === target.organizationId && other.projectId === target.projectId &&
      other.region === target.region && other.serviceName === target.serviceName,
    );
    return { mappings: mappings.map(mapping => this.observe(mapping, now)), observedAt: new Date(now).toISOString(), complete: true };
  }

  async create(target: ServiceDomainTarget, rawDomain: string): Promise<ServiceDomainMapping> {
    collectionUrl(target);
    const domain = normalizeServiceDomain(rawDomain);
    const now = this.now();
    this.prune(now);
    const key = this.key(target, domain);
    if (this.mappings.has(key)) throw new ServiceDomainError('conflict', 'This domain is already mapped.');
    const mapping: FakeMapping = { target: { ...target }, domain, uid: `fake-domain-${this.nextUid++}`, createdAt: now };
    this.mappings.set(key, mapping);
    return this.observe(mapping, now);
  }

  async delete(target: ServiceDomainTarget, rawDomain: string, expectedUid: string): Promise<void> {
    collectionUrl(target);
    const now = this.now();
    this.prune(now);
    const mapping = this.mappings.get(this.key(target, normalizeServiceDomain(rawDomain)));
    if (!mapping || mapping.target.serviceName !== target.serviceName || mapping.uid !== expectedUid || mapping.deletedAt !== undefined) {
      throw new ServiceDomainError('conflict', 'The reviewed domain mapping has changed. Refresh before removing it.');
    }
    mapping.deletedAt = now;
  }
}
