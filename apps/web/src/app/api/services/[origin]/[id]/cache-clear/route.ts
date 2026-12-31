import { apiRoute } from '../../../../../../api-route';
import { createCacheClearHandlers } from '../../../../../../load-balancer-api';

export const dynamic = 'force-dynamic';
const handlers = createCacheClearHandlers();
export const POST = apiRoute(handlers.POST);
