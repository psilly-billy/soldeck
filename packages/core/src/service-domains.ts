export type ServiceDomainState = 'pending' | 'ready' | 'failed' | 'deleting' | 'unknown';

export interface ServiceDomainRecord {
  name?: string;
  type: string;
  rrdata: string;
}

export interface ServiceDomainCondition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface ServiceDomainMapping {
  domain: string;
  uid?: string;
  serviceName: string;
  generation?: number;
  observedGeneration?: number;
  state: ServiceDomainState;
  conditions: ServiceDomainCondition[];
  records: ServiceDomainRecord[];
}

export interface ServiceDomainCapability {
  supported: boolean;
  canMutate: boolean;
  reason: string | null;
  protectedEnvironmentName: string | null;
}

export interface ServiceDomainObservation {
  mappings: ServiceDomainMapping[];
  observedAt: string;
  complete: boolean;
}

export interface ServiceDomainsResponse extends ServiceDomainObservation {
  capability: ServiceDomainCapability;
  consoleUrl: string;
  loadBalancerConsoleUrl: string;
}

export interface CreateServiceDomainRequest {
  domain: string;
  confirmed: true;
  confirmationText?: string;
  /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
}

export interface DeleteServiceDomainRequest {
  expectedUid: string;
  domainConfirmation: string;
  confirmationText?: string;
  /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
}

export type ServiceDomainOrigin = 'managed' | 'external';

export interface ServiceDomainTarget {
  organizationId: string;
  projectId: string;
  region: string;
  serviceName: string;
}

export type ServiceDomainMutationResponse =
  | { outcome: 'accepted'; correlationId: string; mapping: ServiceDomainMapping }
  | { outcome: 'accepted'; correlationId: string; domain: string; uid: string };

export interface ServiceDomainsPort {
  list(target: ServiceDomainTarget): Promise<ServiceDomainObservation>;
  create(target: ServiceDomainTarget, domain: string): Promise<ServiceDomainMapping>;
  delete(target: ServiceDomainTarget, domain: string, expectedUid: string): Promise<void>;
}

export const SERVICE_DOMAIN_SUPPORTED_REGIONS = [
  'asia-east1', 'asia-northeast1', 'asia-southeast1', 'europe-north1', 'europe-west1',
  'europe-west4', 'us-central1', 'us-east1', 'us-east4', 'us-west1',
] as const;

export function isServiceDomainRegionSupported(region: string): boolean {
  return SERVICE_DOMAIN_SUPPORTED_REGIONS.some(supported => supported === region);
}

const errorStatuses = {
  invalid_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unsupported_media_type: 415,
  unsupported_region: 422,
  domain_unverified: 422,
  provider_failure: 502,
  submission_unknown: 502,
  unavailable: 503,
} as const;

export type ServiceDomainErrorCode = keyof typeof errorStatuses;

export class ServiceDomainError extends Error {
  readonly status: (typeof errorStatuses)[ServiceDomainErrorCode];

  constructor(readonly code: ServiceDomainErrorCode, message: string, readonly correlationId?: string) {
    super(message);
    this.name = 'ServiceDomainError';
    this.status = errorStatuses[code];
  }
}

export function normalizeServiceDomain(input: unknown): string {
  const domain = typeof input === 'string' ? input.trim() : '';
  const labels = domain.split('.');
  if (domain.length > 64 || labels.length < 2 || /^[0-9.]+$/.test(domain) ||
      labels.some(label => !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)) ||
      /^(?:\d+|0x[0-9a-f]+)$/i.test(labels.at(-1) ?? '')) {
    throw new ServiceDomainError('invalid_request', 'Provide a valid ASCII domain name of at most 64 characters.');
  }
  return domain.toLowerCase();
}

export function serviceDomainConsoleUrls(projectId: string) {
  const project = encodeURIComponent(projectId);
  return {
    consoleUrl: `https://console.cloud.google.com/run/domains?project=${project}`,
    loadBalancerConsoleUrl: `https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=${project}`,
  };
}
