/**
 * Reads the environment's HTTPS load balancer from Google Cloud: its address and the
 * Google-managed certificate of each domain (`LoadBalancerPort`), as the signed-in Google account.
 * Its one write clears what Cloud CDN cached for some domains (`CdnCachePort`), which changes no
 * setting. The names are the ones infra/opentofu/serverless-core/main.tf gives them.
 */
import { createHash } from 'node:crypto';
import {
  CDN_CLEAR_NO_LOAD_BALANCER, CDN_CLEAR_RATE_LIMITED, CERTIFICATE_DETAIL, certificateState, LoadBalancerError,
  type CdnCachePort, type CdnCacheNotCleared, type LoadBalancerDomain, type LoadBalancerObservation, type LoadBalancerPort, type LoadBalancerTarget,
} from '@soldeck/core';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-token-provider';
import { explainGoogleRefusal } from './gcp-denied';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';
import { googleFetch, isRateLimitPayload, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

const hex = (text: string, length: number) => createHash('sha256').update(text).digest('hex').slice(0, length);

/** `google_compute_global_address.lb`: `soldeck-<20 hex of sha256("<organization>/<environment>")>-lb`. */
export function loadBalancerAddressName({ organizationId, environmentId }: Pick<LoadBalancerTarget, 'organizationId' | 'environmentId'>): string {
  return `soldeck-${hex(`${organizationId}/${environmentId}`, 20)}-lb`;
}

/** `google_compute_url_map.lb`: the same name as the address. */
export const loadBalancerUrlMapName = loadBalancerAddressName;

/** `google_compute_managed_ssl_certificate.lb`: `sdc-<26 hex of sha256("<organization>/<environment>/domain/<domain>")>`. */
export function domainCertificateName({ organizationId, environmentId }: Pick<LoadBalancerTarget, 'organizationId' | 'environmentId'>, domain: string): string {
  return `sdc-${hex(`${organizationId}/${environmentId}/domain/${domain}`, 26)}`;
}

type AdapterOptions = GcpOpsAdapterOptions & {
  now?: () => number;
  getAccessToken?: (projectId: string, signal: AbortSignal) => Promise<string>;
};

interface AddressResource { address?: unknown }
interface CertificateResource { managed?: { status?: unknown; domainStatus?: Record<string, unknown> } }

export class GcpLoadBalancerAdapter implements LoadBalancerPort, CdnCachePort {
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

  /** One global Compute resource, or null when Google has none with that name. */
  private async get<T>(token: string, projectId: string, collection: 'addresses' | 'sslCertificates', name: string, fields: string): Promise<T | null> {
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/global/${collection}/`
      + `${encodeURIComponent(name)}?fields=${encodeURIComponent(fields)}`;
    let response: Response;
    try {
      response = await googleFetch(this.fetchImpl, url, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      }, { ...this.readRetry, timeoutMs: this.requestTimeoutMs });
    } catch {
      throw new LoadBalancerError('provider_failure', 'Could not reach Google Cloud to read the load balancer.');
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      const payload = await readGoogleError(response);
      if (isTransientAnswer(response.status, payload)) throw new LoadBalancerError('unavailable', transientReadMessage(url, response.status));
      // Google's own reason in plain words: the Compute Engine API is off, or the account lacks a permission.
      const explained = response.status === 401 || response.status === 403 ? explainGoogleRefusal(response.status, payload) : null;
      if (explained) throw new LoadBalancerError('forbidden', explained.message);
      throw new LoadBalancerError('provider_failure', 'Google Cloud did not give the load balancer.');
    }
    try {
      return await readGoogleJson<T>(response);
    } catch (error) {
      throw new LoadBalancerError('provider_failure',
        error instanceof GoogleInvalidAnswerError ? error.message : 'Google Cloud returned invalid JSON for the load balancer.');
    }
  }

  private async token(projectId: string): Promise<string> {
    try {
      return await this.getAccessToken(projectId, AbortSignal.timeout(this.requestTimeoutMs));
    } catch (error) {
      if (error instanceof GcpCredentialsError && (error.status === 429 || error.status === 503)) {
        throw new LoadBalancerError('unavailable', 'Google Cloud authentication is temporarily unavailable.');
      }
      throw new LoadBalancerError('provider_failure', 'Could not authenticate to Google Cloud.');
    }
  }

  /**
   * One invalidation of every path (`/*`) per host on the environment's URL map
   * (https://cloud.google.com/compute/docs/reference/rest/v1/urlMaps/invalidateCache). Google takes
   * one host per request, and leaving the host out would clear every domain of the environment. Sent
   * once each: a second invalidation does no harm but counts against Google's limit per minute.
   * Each host is answered on its own, so a refusal for one never hides that the others were cleared;
   * only when none was cleared does it fail, with Google's reason for the first.
   */
  async clearCache(target: LoadBalancerTarget, hosts: readonly string[]): Promise<{ notCleared: CdnCacheNotCleared[] }> {
    const token = await this.token(target.projectId);
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(target.projectId)}/global/urlMaps/`
      + `${encodeURIComponent(loadBalancerUrlMapName(target))}/invalidateCache`;
    const answers = await Promise.allSettled(hosts.map(host => this.clearHost(token, url, host)));
    const refused = hosts.flatMap((host, index) => {
      const answer = answers[index]!;
      if (answer.status === 'fulfilled') return [];
      const error = answer.reason instanceof LoadBalancerError ? answer.reason
        : new LoadBalancerError('provider_failure', 'Google Cloud did not clear the cache.');
      return [{ host, error }];
    });
    if (refused.length && refused.length === hosts.length) throw refused[0]!.error;
    return { notCleared: refused.map(({ host, error }) => ({ host, code: error.code, message: error.message })) };
  }

  private async clearHost(token: string, url: string, host: string): Promise<void> {
    let response: Response;
    try {
      response = await googleFetch(this.fetchImpl, url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ host, path: '/*' }),
      }, { timeoutMs: this.requestTimeoutMs });
    } catch {
      throw new LoadBalancerError('provider_failure', 'Could not reach Google Cloud to clear the cache.');
    }
    if (response.ok) return;
    const payload = await readGoogleError(response);
    if (response.status === 404) throw new LoadBalancerError('conflict', CDN_CLEAR_NO_LOAD_BALANCER);
    if (response.status === 429 || isRateLimitPayload(payload)) throw new LoadBalancerError('rate_limited', CDN_CLEAR_RATE_LIMITED);
    const explained = response.status === 401 || response.status === 403 ? explainGoogleRefusal(response.status, payload) : null;
    if (explained) throw new LoadBalancerError('forbidden', explained.message);
    if (isTransientAnswer(response.status, payload)) throw new LoadBalancerError('unavailable', 'Google Cloud is briefly unavailable. Try again in a minute.');
    throw new LoadBalancerError('provider_failure', 'Google Cloud did not clear the cache.');
  }

  async read(target: LoadBalancerTarget, domains: readonly string[]): Promise<LoadBalancerObservation> {
    const token = await this.token(target.projectId);
    const [address, ...certificates] = await Promise.all([
      this.get<AddressResource>(token, target.projectId, 'addresses', loadBalancerAddressName(target), 'address'),
      ...domains.map(domain => this.get<CertificateResource>(token, target.projectId, 'sslCertificates',
        domainCertificateName(target, domain), 'managed(status,domainStatus)')),
    ]);
    const ip = typeof address?.address === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address.address) ? address.address : null;
    return {
      address: ip,
      domains: domains.map((domain, index): LoadBalancerDomain => {
        const certificate = certificates[index];
        if (!certificate) return { domain, certificate: 'missing', detail: CERTIFICATE_DETAIL.missing };
        return { domain, ...certificateState(certificate.managed?.status, certificate.managed?.domainStatus?.[domain]) };
      }),
      observedAt: new Date(this.now()).toISOString(),
    };
  }
}
