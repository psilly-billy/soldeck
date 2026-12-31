import { LoadBalancerError } from '../../../packages/core/src/load-balancer-domains';
import { serviceLoadBalancer } from '../../../packages/db/src/load-balancer-domains';
import { clearServiceCache } from '../../../packages/db/src/service-cache-clear';
import type { CdnCacheClearResponse, CdnCachePort } from '../../../packages/core/src/service-cdn';
import { GcpLoadBalancerAdapter } from '@soldeck/gcp/gcp-load-balancer';
import { FakeLoadBalancerAdapter } from '@soldeck/gcp/fakes/gcp-load-balancer';
import type { LoadBalancerPort, ServiceLoadBalancerResponse } from '../../../packages/core/src/load-balancer-domains';
import type { ActorContext } from '../../../packages/core/src/actor';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

const provider: LoadBalancerPort & CdnCachePort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeLoadBalancerAdapter()
  : new GcpLoadBalancerAdapter();

type Params = { origin: string; id: string };

/** The load balancer domains of one service, read for the signed-in account. */
export async function readServiceLoadBalancer(actor: ActorContext, serviceId: string): Promise<ServiceLoadBalancerResponse> {
  const { pool } = await getRuntime();
  return serviceLoadBalancer(pool, actor, provider, serviceId);
}

/**
 * `GET /api/services/{origin}/{id}/load-balancer`: the address and certificates of the domains a
 * service has on its environment's load balancer. Only a service Soldeck created has them, so any
 * other origin answers as a service that does not exist.
 */
export function createLoadBalancerHandlers(read: typeof readServiceLoadBalancer = readServiceLoadBalancer) {
  return {
    GET(request: Request, { params }: { params: Promise<Params> }) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { origin, id } = await params;
        if (origin !== 'managed') throw new LoadBalancerError('not_found', 'Service not found.');
        return jsonNoStore(await read(actor, id));
      }, {
        failure: 'The load balancer could not be read.',
        errors: error => error instanceof LoadBalancerError
          ? jsonNoStore({ error: error.message, code: error.code }, { status: error.status })
          : null,
      });
    },
  };
}

/** Clears what Google has cached for one service's domains, for the signed-in account. */
export async function clearCachedCopies(actor: ActorContext, serviceId: string): Promise<CdnCacheClearResponse> {
  const { pool } = await getRuntime();
  return clearServiceCache(pool, actor, provider, serviceId);
}

/**
 * `POST /api/services/{origin}/{id}/cache-clear`: asks Google to drop every cached copy of the
 * domains of a service with caching on. No body. Only a service Soldeck created has caching, so any
 * other origin answers as a service that does not exist. Google's refusal of the permission
 * (`compute.urlMaps.invalidateCache`) answers 403 `gcp_permission_denied`.
 */
export function createCacheClearHandlers(clear: typeof clearCachedCopies = clearCachedCopies) {
  return {
    POST(request: Request, { params }: { params: Promise<Params> }) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { origin, id } = await params;
        if (origin !== 'managed') throw new LoadBalancerError('not_found', 'Service not found.');
        return jsonNoStore(await clear(actor, id));
      }, {
        failure: 'The cache could not be cleared. Try again.',
        errors: error => error instanceof LoadBalancerError
          ? jsonNoStore({ error: error.message, code: error.code === 'forbidden' ? 'gcp_permission_denied' : error.code }, { status: error.status })
          : null,
      });
    },
  };
}
