import { LoadBalancerError } from '../../../packages/core/src/load-balancer-domains';
import { serviceLoadBalancer } from '../../../packages/db/src/load-balancer-domains';
import { GcpLoadBalancerAdapter } from '@soldeck/gcp/gcp-load-balancer';
import { FakeLoadBalancerAdapter } from '@soldeck/gcp/fakes/gcp-load-balancer';
import type { LoadBalancerPort, ServiceLoadBalancerResponse } from '../../../packages/core/src/load-balancer-domains';
import type { ActorContext } from '../../../packages/core/src/actor';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

const provider: LoadBalancerPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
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
