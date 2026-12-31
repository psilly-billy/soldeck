// The load balancer reader for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import {
  CERTIFICATE_DETAIL,
  type CdnCachePort, type LoadBalancerObservation, type LoadBalancerPort, type LoadBalancerTarget,
} from '@soldeck/core';

/** How long after it is first read a fake domain's certificate becomes active. */
export const FAKE_CERTIFICATE_ACTIVE_MS = 60_000;

/**
 * Every environment gets a fixed documentation address (192.0.2.0/24, never routable), and each
 * domain waits for its DNS, then becomes active a minute after it is first read.
 */
export class FakeLoadBalancerAdapter implements LoadBalancerPort, CdnCachePort {
  private readonly firstRead = new Map<string, number>();
  /** Every cache clear asked for, in order: the project and the domains. */
  readonly cacheClears: { projectId: string; environmentId: string; hosts: string[] }[] = [];

  /** Accepted at once: the fake cloud caches nothing. */
  async clearCache(target: LoadBalancerTarget, hosts: readonly string[]) {
    this.cacheClears.push({ projectId: target.projectId, environmentId: target.environmentId, hosts: [...hosts] });
    return { notCleared: [] };
  }

  constructor(private readonly now: () => number = Date.now) {}

  async read(target: LoadBalancerTarget, domains: readonly string[]): Promise<LoadBalancerObservation> {
    const now = this.now();
    let sum = 0;
    for (const char of target.environmentId) sum = (sum + char.charCodeAt(0)) % 254;
    return {
      address: `192.0.2.${sum + 1}`,
      domains: domains.map(domain => {
        const key = JSON.stringify([target.organizationId, target.environmentId, domain]);
        if (!this.firstRead.has(key)) this.firstRead.set(key, now);
        const certificate = now - this.firstRead.get(key)! >= FAKE_CERTIFICATE_ACTIVE_MS ? 'active' as const : 'waiting_for_dns' as const;
        return { domain, certificate, detail: CERTIFICATE_DETAIL[certificate] };
      }),
      observedAt: new Date(now).toISOString(),
    };
  }
}
