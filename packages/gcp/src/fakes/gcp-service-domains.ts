// The service domains adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import {
  normalizeServiceDomain,
  ServiceDomainError,
  type ServiceDomainMapping,
  type ServiceDomainObservation,
  type ServiceDomainsPort,
  type ServiceDomainTarget,
} from '@soldeck/core';
import { collectionUrl } from '../gcp-service-domains';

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
