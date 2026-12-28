import { apiRoute } from '../../../../../../api-route';
import { createLoadBalancerHandlers } from '../../../../../../load-balancer-api';

export const dynamic = 'force-dynamic';
const handlers = createLoadBalancerHandlers();
export const GET = apiRoute(handlers.GET);
