/**
 * Reads the environment's HTTPS load balancer from Google Cloud: its address and the
 * Google-managed certificate of each domain (`LoadBalancerPort`). It only reads, as the signed-in
 * Google account. The names are the ones infra/opentofu/serverless-core/main.tf gives them.
 */
import { createHash } from 'node:crypto';
import {
  CERTIFICATE_DETAIL, certificateState, LoadBalancerError,
  type LoadBalancerDomain, type LoadBalancerObservation, type LoadBalancerPort, type LoadBalancerTarget,
} from '@soldeck/core';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-token-provider';
import { explainGoogleRefusal } from './gcp-denied';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';
import { googleFetch, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

const hex = (text: string, length: number) => createHash('sha256').update(text).digest('hex').slice(0, length);

/** `google_compute_global_address.lb`: `soldeck-<20 hex of sha256("<organization>/<environment>")>-lb`. */
export function loadBalancerAddressName({ organizationId, environmentId }: Pick<LoadBalancerTarget, 'organizationId' | 'environmentId'>): string {
  return `soldeck-${hex(`${organizationId}/${environmentId}`, 20)}-lb`;
}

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

export class GcpLoadBalancerAdapter implements LoadBalancerPort {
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

  async read(target: LoadBalancerTarget, domains: readonly string[]): Promise<LoadBalancerObservation> {
    let token: string;
    try {
      token = await this.getAccessToken(target.projectId, AbortSignal.timeout(this.requestTimeoutMs));
    } catch (error) {
      if (error instanceof GcpCredentialsError && (error.status === 429 || error.status === 503)) {
        throw new LoadBalancerError('unavailable', 'Google Cloud authentication is temporarily unavailable.');
      }
      throw new LoadBalancerError('provider_failure', 'Could not authenticate to Google Cloud.');
    }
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
