/**
 * The domains an environment's HTTPS load balancer serves for a service (`ServiceSpec.domains`), as
 * Google Cloud has them now: the load balancer's address and how far each domain's certificate is.
 *
 * Read-only. The domains themselves are settings of the service, changed by the usual previewed and
 * approved change (infra/opentofu/serverless-core/main.tf creates the load balancer). This is what
 * the service page shows afterwards, so the person knows which DNS record to create and whether
 * HTTPS works yet. Cloud Run's own domain mappings are a different thing (service-domains.ts).
 */

/**
 * - `active`: the certificate is issued; HTTPS works for the domain.
 * - `waiting_for_dns`: Google does not see the domain pointing at the load balancer yet.
 * - `provisioning`: Google is issuing the certificate.
 * - `failed`: Google cannot issue it for a reason the person has to fix (`detail` says which).
 * - `missing`: Google has no certificate for the domain (the change that adds it has not finished, or it was deleted outside Soldeck).
 * - `unknown`: Google answered with a status Soldeck does not know.
 */
export type DomainCertificateState = 'active' | 'waiting_for_dns' | 'provisioning' | 'failed' | 'missing' | 'unknown';

export interface LoadBalancerDomain {
  domain: string;
  certificate: DomainCertificateState;
  /** One plain sentence on what to do or wait for, or null when there is nothing to say. */
  detail: string | null;
}

export interface LoadBalancerTarget {
  organizationId: string;
  environmentId: string;
  projectId: string;
}

export interface LoadBalancerObservation {
  /** The load balancer's public IPv4 address, or null when Google has none (not created yet). */
  address: string | null;
  domains: LoadBalancerDomain[];
  observedAt: string;
}

export interface LoadBalancerPort {
  /** The address of the environment's load balancer and the certificate of each of `domains`. */
  read(target: LoadBalancerTarget, domains: readonly string[]): Promise<LoadBalancerObservation>;
}

/** What `GET /api/services/managed/{id}/load-balancer` answers. */
export interface ServiceLoadBalancerResponse extends LoadBalancerObservation {
  /** Domains saved on the service that no finished change has created yet: nothing to read for them. */
  waitingForChange: string[];
  /** The Cloud DNS zone Soldeck keeps the domains' records in, or null: the person creates them. */
  dnsZone: string | null;
  /**
   * The service answers only on its domains, as the last finished change set it: its run.app
   * address refuses requests from the internet. False when no finished change set it.
   */
  domainsOnly: boolean;
  consoleUrl: string;
}

const errorStatuses = { not_found: 404, forbidden: 403, conflict: 409, rate_limited: 429, provider_failure: 502, unavailable: 503 } as const;
export type LoadBalancerErrorCode = keyof typeof errorStatuses;

export class LoadBalancerError extends Error {
  readonly status: (typeof errorStatuses)[LoadBalancerErrorCode];

  constructor(readonly code: LoadBalancerErrorCode, message: string) {
    super(message);
    this.name = 'LoadBalancerError';
    this.status = errorStatuses[code];
  }
}

export function loadBalancerConsoleUrl(projectId: string): string {
  return `https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=${encodeURIComponent(projectId)}`;
}

/** What each certificate state means for the person, when Google gave no more specific reason. */
export const CERTIFICATE_DETAIL: Record<DomainCertificateState, string | null> = {
  active: null,
  waiting_for_dns: 'Google does not see this domain pointing at the load balancer yet. Create the DNS record below, or wait: '
    + 'a new record can take up to an hour to be seen, and the certificate up to another hour after that.',
  provisioning: 'Google is issuing the certificate. This can take up to an hour after the DNS record is in place.',
  failed: 'Google could not issue the certificate. Check the DNS record below.',
  missing: 'Google has no certificate for this domain. Save the service again to create it.',
  unknown: 'Google gave a certificate status Soldeck does not know. Check the load balancer in the Google Cloud console.',
};

/**
 * Google's status of a managed certificate and of its one domain, as a state and a sentence.
 * `certificateStatus`: `managed.status`; `domainStatus`: `managed.domainStatus[domain]`
 * (https://cloud.google.com/load-balancing/docs/ssl-certificates/troubleshooting).
 */
export function certificateState(certificateStatus: unknown, domainStatus: unknown): Pick<LoadBalancerDomain, 'certificate' | 'detail'> {
  const state = (certificate: DomainCertificateState, detail: string | null = CERTIFICATE_DETAIL[certificate]) => ({ certificate, detail });
  if (certificateStatus === 'ACTIVE' || domainStatus === 'ACTIVE') return state('active');
  switch (domainStatus) {
    case 'FAILED_NOT_VISIBLE': return state('waiting_for_dns');
    case 'FAILED_CAA_CHECKING':
    case 'FAILED_CAA_FORBIDDEN':
      return state('failed', "The domain's CAA records do not let Google issue a certificate for it. "
        + 'Add a CAA record that allows pki.goog, or remove the CAA records, where the domain\'s DNS is hosted.');
    case 'FAILED_RATE_LIMITED':
      return state('failed', 'Too many certificates were asked for this domain in a short time. Google tries again by itself; this can take a few days.');
    case 'PROVISIONING': return state('provisioning');
  }
  switch (certificateStatus) {
    case 'PROVISIONING': return state('provisioning');
    case 'PROVISIONING_FAILED': return state('waiting_for_dns');
    case 'PROVISIONING_FAILED_PERMANENTLY':
      return state('failed', 'Google gave up issuing the certificate. Check the DNS record below, then remove the domain and add it again.');
    case 'RENEWAL_FAILED':
      return state('failed', 'Google could not renew the certificate. Check that the DNS record below still points at the load balancer.');
  }
  return state('unknown');
}
